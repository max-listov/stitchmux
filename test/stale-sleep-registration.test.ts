import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEnvelope } from '../src/chat/compose.ts';
import { deliverPending } from '../src/chat/deliver.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import { appendMessage } from '../src/chat/ledger.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { cancelDelegation } from '../src/delegation/cancel.ts';
import { delegationStopped } from '../src/delegation/stopRecord.ts';
import { observeOnce } from '../src/events/observe.ts';
import { MonitoringPublisher } from '../src/monitoring/publish.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { healOnce } from '../src/session/heal.ts';
import { promotePendingSession, reservePendingSession } from '../src/session/pending.ts';
import { writePendingRows } from '../src/session/pendingStore.ts';
import { promotedPending, recoverPromotionsUnlocked } from '../src/session/promotion.ts';
import {
  appendSession,
  backfillRegistrationGenerations,
  ensureRegistrationGeneration,
  updateSessionUuid,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import { renameRegisteredSession } from '../src/session/rename.ts';
import { PendingSessionSchema } from '../src/session/schema.ts';
import { runAutoSleepPass, sleepIdleSessions } from '../src/session/sleep/autoSleep.ts';
import { reconcileSleepRecord } from '../src/session/sleep/reconcile.ts';
import { type SleepRecord, SleepRecordSchema } from '../src/session/sleep/schema.ts';
import {
  clearStaleSleepState,
  inspectSleepRecord,
  readSleep,
  readSleepSafe,
  writeSleep,
} from '../src/session/sleep/store.ts';
import { wakeSession, wakeSessionByName } from '../src/session/sleep/wake.ts';
import {
  inspectWakeOperations,
  readWakeOperations,
  WAKE_OPERATIONS_FILE,
  writeWakeOperations,
} from '../src/session/sleep/wakeStore.ts';
import { startSession } from '../src/session/start.ts';
import { writeLifecycle } from '../src/session/status.ts';
import { tmuxArgv } from '../src/tmux/argv.ts';
import { capturePane, hasTmuxSession } from '../src/tmux/tmux.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { log } from '../src/util/log.ts';
import { present } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      /* best-effort cleanup */
    }
  }
});

function mkRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeSleepRecord(
  m: MachineConfig,
  s: Session,
  phase: SleepRecord['phase'] = 'sleeping',
  generation = s.registrationGeneration ?? crypto.randomUUID(),
): SleepRecord {
  const now = new Date().toISOString();
  const target = managedPeer(m.rcPrefix, s);
  return SleepRecordSchema.parse({
    target,
    registrationGeneration: generation,
    operationId: crypto.randomUUID(),
    proof: {
      target,
      registrationGeneration: generation,
      revision: 'a'.repeat(64),
      generation: null,
      observedAt: now,
      eligible: true,
      reason: null,
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      processes: [],
    },
    phase,
    updatedAt: now,
  });
}

async function seedStaleSleepAndWake(
  m: MachineConfig,
  session: Session,
  priorGeneration = crypto.randomUUID(),
): Promise<{
  readonly sleepPath: string;
  readonly wakePath: string;
  readonly priorGeneration: string;
}> {
  const priorSession: Session = { ...session, registrationGeneration: priorGeneration };
  const record = makeSleepRecord(m, priorSession, 'sleeping', priorGeneration);
  await writeSleep(m, priorSession, record);
  writeWakeOperations(m, priorSession, [
    {
      operationId: crypto.randomUUID(),
      sleepOperationId: record.operationId,
      mcpOverlayDigest: null,
      result: null,
    },
  ]);
  const root = managedRuntimeRoot(m, session);
  return {
    sleepPath: join(root, 'sleep.json'),
    wakePath: join(root, WAKE_OPERATIONS_FILE),
    priorGeneration,
  };
}

function writeFakeClaude(binDir: string): string {
  mkdirSync(binDir, { recursive: true });
  const fakeClaude = join(binDir, 'claude');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env bun
process.on('SIGTERM', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
setInterval(() => process.stdout.write('\\x1b[0m'), 500);
process.stdout.write('\\n❯ \\n? for shortcuts\\n');
setInterval(() => {}, 1000);
`,
  );
  chmodSync(fakeClaude, 0o755);
  return fakeClaude;
}

async function waitForPane(
  m: MachineConfig,
  name: string,
  needle: string,
): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const out = await capturePane(m, name, 40);
    if (out.includes(needle)) return true;
    await Bun.sleep(100);
  }
  return false;
}

function withEnv(configPath: string, stateDir: string): void {
  const prevConfig = process.env.STITCHMUX_CONFIG;
  const prevState = process.env.STITCHMUX_STATE_DIR;
  process.env.STITCHMUX_CONFIG = configPath;
  process.env.STITCHMUX_STATE_DIR = stateDir;
  cleanups.push(() => {
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    if (prevState === undefined) delete process.env.STITCHMUX_STATE_DIR;
    else process.env.STITCHMUX_STATE_DIR = prevState;
  });
}

function startTmuxSocket(prefix: string, root: string) {
  const tmuxBin = Bun.which('tmux');
  if (!tmuxBin) throw new Error('tmux is required');
  const socket = `${prefix}${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  cleanups.push(() => {
    Bun.spawnSync(
      tmuxArgv(
        makeMachine({ stateDir: join(root, 'state'), tmuxBin, tmuxSocket: socket }),
        'kill-server',
      ),
      { stdout: 'ignore', stderr: 'ignore' },
    );
  });
  return { tmuxBin, socket };
}

describe('stale sleep state of a replaced registration', () => {
  test('daemon passes remove stale sleep state once with <=1 warning while preserving corrupt, active, and archived guards', async () => {
    const root = mkRoot('stitchmux-stale-daemon-');
    const { tmuxBin, socket } = startTmuxSocket('stitchmux-stale-d-', root);
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      tmuxBin,
      tmuxSocket: socket,
      claudeBin: writeFakeClaude(join(root, 'bin')),
    });
    const configPath = join(root, 'machine.json');
    writeFileSync(configPath, `${JSON.stringify(m)}\n`);
    withEnv(configPath, m.stateDir);

    const liveSession = makeSession({
      name: 'agent-stale-live',
      agent: 'claude',
      dir: root,
      chatEnabled: true,
      registrationGeneration: crypto.randomUUID(),
    });
    const archivedSession = makeSession({
      name: 'agent-stale-archived',
      agent: 'claude',
      dir: root,
      archived: true,
      registrationGeneration: crypto.randomUUID(),
    });
    const corruptSession = makeSession({
      name: 'agent-corrupt-sleep',
      agent: 'claude',
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [liveSession, archivedSession, corruptSession]);

    await startSession(m, liveSession.name, liveSession.dir);
    await startSession(m, corruptSession.name, corruptSession.dir);
    expect(await waitForPane(m, liveSession.name, '? for shortcuts')).toBe(true);
    expect(await waitForPane(m, corruptSession.name, '? for shortcuts')).toBe(true);

    const liveStale = await seedStaleSleepAndWake(m, liveSession);
    // Seed a CORRUPT sleep.json for the archived session so any archived read would emit a warning
    // (proving showsAsSleeping, ControlPublisher, and deliverPending truly skip archived sessions).
    const archivedRoot = managedRuntimeRoot(m, archivedSession);
    privateRuntimeDirectory(archivedRoot);
    writeFileSync(join(archivedRoot, 'sleep.json'), '{corrupt-archived', { mode: 0o600 });
    const corruptRoot = managedRuntimeRoot(m, corruptSession);
    privateRuntimeDirectory(corruptRoot);
    const corruptPath = join(corruptRoot, 'sleep.json');
    const corruptWakePath = join(corruptRoot, WAKE_OPERATIONS_FILE);
    writeFileSync(corruptPath, '{not-valid-json', { mode: 0o600 });
    writeFileSync(corruptWakePath, '{not-valid-wake', { mode: 0o600 });

    // Non-empty ledger so `deliverPending` actually traverses sessions rather than returning early.
    appendMessage(
      m,
      buildEnvelope(
        cliPrincipal(m.rcPrefix),
        managedPeer(m.rcPrefix, archivedSession),
        'hi',
        {
          defer: true,
          notBefore: null,
          task: null,
        },
      ),
    );

    const warnSpy = spyOn(log, 'warn');
    cleanups.push(() => warnSpy.mockRestore());

    const monitoring = new MonitoringPublisher();
    const publisher = new ControlPublisher(m);
    cleanups.push(() => {
      publisher.close();
      monitoring.stop();
    });
    const previous = new Map();
    const runDaemonReadPass = async () => {
      monitoring.begin(m);
      await observeOnce(
        m,
        previous,
        Date.now(),
        (mc, s, startedAt, pane, seen, inputs) => {
          monitoring.sample(mc, s, startedAt, pane, seen, undefined, undefined, inputs);
        },
      );
      const snapshot = await monitoring.publish(m);
      publisher.publish(m, snapshot);
      await deliverPending(m);
    };

    // Simulate observation/delivery firing before the first healOnce (daemon startup race).
    await runDaemonReadPass();
    expect(existsSync(liveStale.sleepPath)).toBe(true);
    expect(
      warnSpy.mock.calls.filter(([fields]) => fields.name === liveSession.name),
    ).toHaveLength(0);
    expect(
      warnSpy.mock.calls.filter(([fields]) => fields.name === archivedSession.name),
    ).toHaveLength(0);

    // First healOnce removes stale sleep.json + wake-operations.json once.
    await healOnce();
    expect(existsSync(liveStale.sleepPath)).toBe(false);
    expect(existsSync(liveStale.wakePath)).toBe(false);
    expect(readSleep(m, liveSession)).toBeNull();
    expect(readWakeOperations(m, liveSession)).toEqual([]);

    // Repeated daemon passes + healOnce emit zero additional warnings for live or archived sessions.
    await runDaemonReadPass();
    await healOnce();
    await runDaemonReadPass();
    expect(readSleepSafe(m, liveSession)).toBeNull();

    const liveWarns = warnSpy.mock.calls.filter(
      ([fields]) => fields.name === liveSession.name,
    );
    expect(liveWarns).toHaveLength(1);
    expect(liveWarns[0]?.[0]?.msg).toBe(
      'removed stale sleep state of a prior registration',
    );
    expect(
      warnSpy.mock.calls.filter(([fields]) => fields.name === archivedSession.name),
    ).toHaveLength(0);

    // Negative control: corrupt sleep.json and wake-operations.json are never deleted and strict
    // reads still refuse fail-closed.
    expect(existsSync(corruptPath)).toBe(true);
    expect(existsSync(corruptWakePath)).toBe(true);
    expect(() => readSleep(m, corruptSession)).toThrow('Private journal is unreadable');
    expect(() => readWakeOperations(m, corruptSession)).toThrow(
      'Private journal is unreadable',
    );
    await expect(wakeSessionByName(m, corruptSession.name)).rejects.toThrow(
      'Private journal is unreadable',
    );
  }, 40_000);

  test('same-generation threadId mismatch is fail-closed (not deleted as prior registration) and cancelDelegation clears stale sleep.json', async () => {
    const root = mkRoot('stitchmux-stale-invariants-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });
    const gen = crypto.randomUUID();
    const s = makeSession({
      name: 'agent-invariant',
      agent: 'claude',
      dir: root,
      uuid: crypto.randomUUID(),
      registrationGeneration: gen,
    });
    await writeSessionsUnlocked(m, [s]);

    // Write a sleep.json carrying the SAME registrationGeneration but a different threadId.
    const wrongThreadSession: Session = { ...s, uuid: crypto.randomUUID() };
    const mismatchRecord = makeSleepRecord(m, wrongThreadSession, 'sleeping', gen);
    await writeSleep(m, s, mismatchRecord);
    const sleepPath = join(managedRuntimeRoot(m, s), 'sleep.json');

    expect(clearStaleSleepState(m, s)).toEqual({
      removedSleep: false,
      removedWake: false,
      staleGeneration: null,
    });
    expect(await reconcileSleepRecord(m, s)).toBeNull();
    expect(existsSync(sleepPath)).toBe(true);
    expect(() => readSleep(m, s)).toThrow('Sleep registration changed');

    // cancelDelegation clears stale sleep.json from a prior registration instead of refusing IDENTITY_MISMATCH.
    const parentGen = crypto.randomUUID();
    const parent = makeSession({
      name: 'agent-parent',
      agent: 'claude',
      dir: root,
      uuid: crypto.randomUUID(),
      registrationGeneration: parentGen,
    });
    const childGen = crypto.randomUUID();
    const childUuid = crypto.randomUUID();
    const child = makeSession({
      name: 'agent-child',
      agent: 'claude',
      runtime: 'native',
      dir: root,
      uuid: childUuid,
      registrationGeneration: childGen,
      nativeSession: { runtime: 'claude', id: childUuid, version: 'claude-agent-sdk' },
      delegation: {
        requestId: crypto.randomUUID(),
        parent: {
          target: managedPeer(m.rcPrefix, parent),
          registrationGeneration: parentGen,
        },
        policy: {
          access: 'read-only',
          workspace: root,
          readScope: 'host',
          network: false,
        },
        policyDigest: 'b'.repeat(64),
      },
    });
    await writeSessionsUnlocked(m, [s, parent, child]);
    const staleChild = await seedStaleSleepAndWake(m, child);
    expect(existsSync(staleChild.sleepPath)).toBe(true);

    await expect(
      cancelDelegation(
        m,
        {
          parent: {
            target: managedPeer(m.rcPrefix, parent),
            registrationGeneration: parentGen,
          },
          target: managedPeer(m.rcPrefix, child),
          registrationGeneration: childGen,
          operationId: crypto.randomUUID(),
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'DELEGATION_REFUSED' });
    expect(delegationStopped(m, child)).toBe(true);
    expect(existsSync(staleChild.sleepPath)).toBe(false);
    expect(existsSync(staleChild.wakePath)).toBe(false);
  });

  test('reconcileSleepRecord with a stale Session snapshot never deletes a newer registration sleep record', async () => {
    const root = mkRoot('stitchmux-stale-snap-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });
    const sharedUuid = crypto.randomUUID();
    const oldSnapshot = makeSession({
      name: 'agent-raced',
      agent: 'claude',
      dir: root,
      uuid: sharedUuid,
      registrationGeneration: crypto.randomUUID(),
    });
    const legacySnapshot = makeSession({
      name: 'agent-raced',
      agent: 'claude',
      dir: root,
      uuid: sharedUuid,
    });
    const currentSession = makeSession({
      name: 'agent-raced',
      agent: 'claude',
      dir: root,
      uuid: sharedUuid,
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [currentSession]);
    const currentSleep = makeSleepRecord(m, currentSession, 'sleeping');
    await writeSleep(m, currentSession, currentSleep);

    expect(await reconcileSleepRecord(m, oldSnapshot)).toBeNull();
    expect(await reconcileSleepRecord(m, legacySnapshot)).toBeNull();
    expect(readSleep(m, currentSession)?.operationId).toBe(currentSleep.operationId);
  });

  test('strict wake paths clear stale sleep/wake state once and return awake/NOT_SLEEPING rather than IDENTITY_MISMATCH', async () => {
    const root = mkRoot('stitchmux-stale-wake-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });
    const s = makeSession({
      name: 'agent-wake',
      agent: 'claude',
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [s]);

    // 1. wakeSessionByName with stale sleep.json + wake-operations.json -> clears once and reports awake.
    const first = await seedStaleSleepAndWake(m, s);
    expect(await wakeSessionByName(m, s.name)).toEqual({ woke: false, session: s });
    expect(existsSync(first.sleepPath)).toBe(false);
    expect(existsSync(first.wakePath)).toBe(false);

    // 2. control-plane wakeSession with stale sleep.json -> clears once and refuses NOT_SLEEPING.
    const second = await seedStaleSleepAndWake(m, s);
    await expect(
      wakeSession(
        m,
        {
          target: managedPeer(m.rcPrefix, s),
          registrationGeneration: present(
            s.registrationGeneration,
            's.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'NOT_SLEEPING' });
    expect(existsSync(second.sleepPath)).toBe(false);
    expect(existsSync(second.wakePath)).toBe(false);

    // 3. Current awake sleep.json + orphaned stale wake-operations.json -> reconcile removes only stale wake.
    const awakeRecord = makeSleepRecord(m, s, 'awake');
    await writeSleep(m, s, awakeRecord);
    const priorSession: Session = { ...s, registrationGeneration: crypto.randomUUID() };
    writeWakeOperations(m, priorSession, [
      {
        operationId: crypto.randomUUID(),
        sleepOperationId: crypto.randomUUID(),
        mcpOverlayDigest: null,
        result: null,
      },
    ]);
    const wakePath = join(managedRuntimeRoot(m, s), WAKE_OPERATIONS_FILE);
    expect(existsSync(wakePath)).toBe(true);
    const reconciled = await reconcileSleepRecord(m, s);
    expect(reconciled?.operationId).toBe(awakeRecord.operationId);
    expect(existsSync(wakePath)).toBe(false);
    expect(readWakeOperations(m, s)).toEqual([]);
  });

  test('registration replacement and identity re-pin paths clear stale sleep state', async () => {
    const root = mkRoot('stitchmux-stale-paths-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });

    // 1. updateSessionUuid (followFork back onto a prior uuid that still has old sleep.json + wake-operations.json)
    const oldUuid = crypto.randomUUID();
    const newUuid = crypto.randomUUID();
    const rePinned = makeSession({
      name: 'agent-fork',
      agent: 'claude',
      dir: root,
      uuid: newUuid,
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [rePinned]);
    // Current uuid also has an awake record that would be orphaned when uuid changes.
    await writeSleep(m, rePinned, makeSleepRecord(m, rePinned, 'awake'));
    const oldUuidRoot = managedRuntimeRoot(m, { name: rePinned.name, uuid: oldUuid });
    const oldUuidTarget: Session = { ...rePinned, uuid: oldUuid };
    const staleUnderOldUuid = await seedStaleSleepAndWake(m, oldUuidTarget);
    expect(existsSync(staleUnderOldUuid.sleepPath)).toBe(true);
    expect(existsSync(staleUnderOldUuid.wakePath)).toBe(true);

    expect(await updateSessionUuid(m, rePinned.name, oldUuid)).toBe(true);
    expect(existsSync(join(oldUuidRoot, 'sleep.json'))).toBe(false);
    expect(existsSync(join(oldUuidRoot, WAKE_OPERATIONS_FILE))).toBe(false);
    expect(existsSync(join(managedRuntimeRoot(m, rePinned), 'sleep.json'))).toBe(false);

    // 2. appendSession (re-register / adopt same name + uuid with a fresh registrationGeneration)
    const adopted = makeSession({
      name: 'agent-adopt',
      agent: 'claude',
      dir: root,
      uuid: crypto.randomUUID(),
      registrationGeneration: crypto.randomUUID(),
    });
    const staleAdopt = await seedStaleSleepAndWake(m, adopted);
    await appendSession(m, adopted);
    expect(existsSync(staleAdopt.sleepPath)).toBe(false);
    expect(existsSync(staleAdopt.wakePath)).toBe(false);

    // 3. promotePendingSession (native adopt/create onto a key with stale sleep state)
    const promotedGen = crypto.randomUUID();
    const promotedUuid = crypto.randomUUID();
    const pending = PendingSessionSchema.parse({
      generation: promotedGen,
      marker: `stitchmux_${promotedGen}`,
      operation: { kind: 'adopt', sourceThreadId: promotedUuid },
      session: {
        name: 'agent-promote',
        dir: root,
        agent: 'codex',
        flags: [],
        promptModules: [],
      },
      createdAt: new Date().toISOString(),
      status: 'pending',
    });
    await reservePendingSession(m, pending);
    const stalePromote = await seedStaleSleepAndWake(
      m,
      makeSession({
        name: 'agent-promote',
        agent: 'codex',
        dir: root,
        uuid: promotedUuid,
        registrationGeneration: promotedGen,
      }),
    );
    const ready = await promotePendingSession(m, promotedGen, promotedUuid);
    expect(ready.registrationGeneration).toBe(promotedGen);
    expect(existsSync(stalePromote.sleepPath)).toBe(false);
    expect(existsSync(stalePromote.wakePath)).toBe(false);

    // 4. recoverPromotionsUnlocked (crash after writing ready row, before cleaning promoted journal)
    const recoveredGen = crypto.randomUUID();
    const recoveredUuid = crypto.randomUUID();
    const recoveredSession = makeSession({
      name: 'agent-recover',
      agent: 'codex',
      dir: root,
      uuid: recoveredUuid,
      registrationGeneration: recoveredGen,
    });
    await appendSession(m, recoveredSession);
    const staleRecovered = await seedStaleSleepAndWake(m, recoveredSession);
    const promotedRow = promotedPending(
      PendingSessionSchema.parse({
        generation: recoveredGen,
        marker: `stitchmux_${recoveredGen}`,
        operation: { kind: 'create' },
        session: {
          name: 'agent-recover',
          dir: root,
          agent: 'codex',
          flags: [],
          promptModules: [],
        },
        createdAt: new Date().toISOString(),
        status: 'pending',
      }),
      recoveredUuid,
    );
    await writePendingRows(m, [promotedRow]);
    await recoverPromotionsUnlocked(m);
    expect(existsSync(staleRecovered.sleepPath)).toBe(false);
    expect(existsSync(staleRecovered.wakePath)).toBe(false);

    // 5. ensureRegistrationGeneration & backfillRegistrationGenerations
    const legacyOne = makeSession({
      name: 'agent-legacy-1',
      agent: 'claude',
      dir: root,
      uuid: crypto.randomUUID(),
    });
    const legacyTwo = makeSession({
      name: 'agent-legacy-2',
      agent: 'claude',
      dir: root,
      uuid: crypto.randomUUID(),
    });
    await appendSession(m, legacyOne);
    await appendSession(m, legacyTwo);
    const staleLegacyOne = await seedStaleSleepAndWake(m, legacyOne);
    const staleLegacyTwo = await seedStaleSleepAndWake(m, legacyTwo);
    const ensured = await ensureRegistrationGeneration(m, legacyOne.name);
    expect(ensured?.registrationGeneration).toBeDefined();
    expect(existsSync(staleLegacyOne.sleepPath)).toBe(false);
    expect(existsSync(staleLegacyOne.wakePath)).toBe(false);
    expect(await backfillRegistrationGenerations(m)).toBe(1);
    expect(existsSync(staleLegacyTwo.sleepPath)).toBe(false);
    expect(existsSync(staleLegacyTwo.wakePath)).toBe(false);

    // 6. renameRegisteredSession: rm A (uuid U) -> adopt U as B -> rename B -> A:
    //    B's own files always win over leftover files from removed A (including non-journal files
    //    and corrupt files), nothing remains orphaned in oldRoot, leftover-only files from A are
    //    removed, and an existing admission.lock in target stays intact.
    const sharedRenameUuid = crypto.randomUUID();
    const sleepingSession = makeSession({
      name: 'agent-rename-src',
      agent: 'claude',
      dir: root,
      uuid: sharedRenameUuid,
      registrationGeneration: crypto.randomUUID(),
    });
    await appendSession(m, sleepingSession);
    const oldRenameRoot = managedRuntimeRoot(m, sleepingSession);
    const ownSleep = makeSleepRecord(m, sleepingSession, 'sleeping');
    await writeSleep(m, sleepingSession, ownSleep);
    writeFileSync(join(oldRenameRoot, 'status.json'), JSON.stringify({ owner: 'B' }), {
      mode: 0o600,
    });
    writeFileSync(join(oldRenameRoot, 'models.json'), JSON.stringify({ owner: 'B' }), {
      mode: 0o600,
    });

    const targetStub: Session = { ...sleepingSession, name: 'agent-rename-dst' };
    const newRenameRoot = managedRuntimeRoot(m, targetStub);
    await seedStaleSleepAndWake(m, targetStub);
    // Simulate a corrupt sleep.json + non-journal leftovers (status, models, delegation) from
    // removed registration A plus an existing admission.lock under newRenameRoot.
    writeFileSync(join(newRenameRoot, 'sleep.json'), '{corrupt-from-removed-A', {
      mode: 0o600,
    });
    writeFileSync(
      join(newRenameRoot, 'status.json'),
      JSON.stringify({ owner: 'removed-A' }),
      {
        mode: 0o600,
      },
    );
    writeFileSync(
      join(newRenameRoot, 'models.json'),
      JSON.stringify({ owner: 'removed-A' }),
      {
        mode: 0o600,
      },
    );
    writeFileSync(
      join(newRenameRoot, 'delegation.json'),
      JSON.stringify({ stopped: true }),
      {
        mode: 0o600,
      },
    );
    writeFileSync(join(newRenameRoot, 'admission.lock'), '', { mode: 0o600 });

    const renamed = await renameRegisteredSession(
      m,
      sleepingSession.name,
      'agent-rename-dst',
    );
    expect(existsSync(oldRenameRoot)).toBe(false);
    expect(readSleep(m, renamed.renamed)?.operationId).toBe(ownSleep.operationId);
    expect(readSleep(m, renamed.renamed)?.phase).toBe('sleeping');
    expect(readWakeOperations(m, renamed.renamed)).toEqual([]);
    expect(JSON.parse(readFileSync(join(newRenameRoot, 'status.json'), 'utf8'))).toEqual({
      owner: 'B',
    });
    expect(JSON.parse(readFileSync(join(newRenameRoot, 'models.json'), 'utf8'))).toEqual({
      owner: 'B',
    });
    expect(existsSync(join(newRenameRoot, 'delegation.json'))).toBe(false);
    expect(existsSync(join(newRenameRoot, 'admission.lock'))).toBe(true);

    // 7. renameRegisteredSession when oldRoot does not exist still wipes dead leftovers in newRoot.
    const cleanSrc = makeSession({
      name: 'agent-clean-src',
      agent: 'claude',
      dir: root,
      uuid: crypto.randomUUID(),
      registrationGeneration: crypto.randomUUID(),
    });
    await appendSession(m, cleanSrc);
    const cleanDstRoot = managedRuntimeRoot(m, { ...cleanSrc, name: 'agent-clean-dst' });
    privateRuntimeDirectory(cleanDstRoot);
    writeFileSync(join(cleanDstRoot, 'sleep.json'), '{corrupt-old-dst', { mode: 0o600 });
    writeFileSync(
      join(cleanDstRoot, 'delegation.json'),
      JSON.stringify({ stopped: true }),
      {
        mode: 0o600,
      },
    );
    const renamedClean = await renameRegisteredSession(
      m,
      cleanSrc.name,
      'agent-clean-dst',
    );
    expect(existsSync(cleanDstRoot)).toBe(false);
    expect(readSleep(m, renamedClean.renamed)).toBeNull();

    // 8. A session without registrationGeneration reports `mismatch` (not `stale`) on existing
    //    records: strict reads refuse IDENTITY_MISMATCH and stale cleanup leaves files intact.
    const legacyMissingGen = makeSession({
      name: 'agent-no-gen',
      agent: 'claude',
      dir: root,
      uuid: crypto.randomUUID(),
    });
    const seededNoGen = await seedStaleSleepAndWake(m, legacyMissingGen);
    expect(inspectSleepRecord(m, legacyMissingGen).kind).toBe('mismatch');
    expect(inspectWakeOperations(m, legacyMissingGen).kind).toBe('mismatch');
    expect(() => readSleep(m, legacyMissingGen)).toThrow('Sleep registration changed');
    expect(() => readWakeOperations(m, legacyMissingGen)).toThrow(
      'Wake registration changed',
    );
    expect(clearStaleSleepState(m, legacyMissingGen)).toEqual({
      removedSleep: false,
      removedWake: false,
      staleGeneration: null,
    });
    expect(existsSync(seededNoGen.sleepPath)).toBe(true);
    expect(existsSync(seededNoGen.wakePath)).toBe(true);
  });

  test('auto-sleep puts an idle session to sleep even when a prior registration sleep.json sits on disk (without healOnce)', async () => {
    const root = mkRoot('stitchmux-stale-autosleep-');
    const { tmuxBin, socket } = startTmuxSocket('stitchmux-stale-as-', root);
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      tmuxBin,
      tmuxSocket: socket,
      claudeBin: writeFakeClaude(join(root, 'bin')),
      idleSleep: {
        enabled: true,
        idleAfterMinutes: 10,
        minAwakePerProfile: 0,
        checkIntervalSeconds: 60,
      },
    });
    const configPath = join(root, 'machine.json');
    writeFileSync(configPath, `${JSON.stringify(m)}\n`);
    withEnv(configPath, m.stateDir);

    const session = makeSession({
      name: 'agent-autosleep',
      agent: 'claude',
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [session]);
    await startSession(m, session.name, session.dir);
    expect(await waitForPane(m, session.name, '? for shortcuts')).toBe(true);
    writeLifecycle(session.name, {
      state: 'idle',
      ts: Date.now() - 20 * 60_000,
      event: 'Stop',
    });

    const stale = await seedStaleSleepAndWake(m, session);
    const futureNow = Date.now() + 30 * 60_000;

    const warnSpy = spyOn(log, 'warn');
    cleanups.push(() => warnSpy.mockRestore());

    // Dry run reports would-sleep without mutating disk and without warning spam.
    const preview = await sleepIdleSessions(m, {
      idleAfterMs: 10 * 60_000,
      dryRun: true,
      now: futureNow,
    });
    expect(preview).toEqual([
      {
        target: managedPeer(m.rcPrefix, session),
        outcome: 'would-sleep',
        code: null,
        reason: null,
      },
    ]);
    expect(existsSync(stale.sleepPath)).toBe(true);
    expect(
      warnSpy.mock.calls.filter(([fields]) => fields.name === session.name),
    ).toHaveLength(0);

    // Real auto-sleep pass without a preceding healOnce cleans the stale state and sleeps the session.
    const pass = await runAutoSleepPass(m, { now: futureNow });
    expect(pass.slept).toEqual([session.name]);
    expect(await hasTmuxSession(m, session.name)).toBe(false);
    const currentSleep = readSleep(m, session);
    expect(currentSleep?.phase).toBe('sleeping');
    expect(currentSleep?.registrationGeneration).toBe(session.registrationGeneration);
    expect(readWakeOperations(m, session)).toEqual([]);

    const sessionWarns = warnSpy.mock.calls.filter(
      ([fields]) => fields.name === session.name,
    );
    expect(sessionWarns).toHaveLength(1);
    expect(sessionWarns[0]?.[0]?.msg).toBe(
      'removed stale sleep state of a prior registration',
    );
  }, 40_000);
});
