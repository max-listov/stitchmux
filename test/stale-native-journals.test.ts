import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { loadCatalog } from '../src/agent/claude/native/discovery.ts';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import {
  prepareMessageOperation,
  readMessageJournal,
} from '../src/chat/messageOperationStore.ts';
import { readContextJournal, withContextJournal } from '../src/context/store.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { observeOnce } from '../src/events/observe.ts';
import { MonitoringPublisher } from '../src/monitoring/publish.ts';
import { readEnvOverlay, writeEnvOverlay } from '../src/runtime/envOverlay.ts';
import { readMcpOverlay, writeMcpOverlay } from '../src/runtime/mcpOverlay.ts';
import {
  readSelection,
  readSelectionSafe,
  seedNativeSelection,
} from '../src/runtime/selection.ts';
import { ManagedRuntimeStatusWriter, managedRuntimeRoot } from '../src/runtime/status.ts';
import {
  privateRuntimeDirectory,
  readPrivateJsonGeneration,
  removePrivateJsonIf,
} from '../src/runtime/store.ts';
import { removeRegisteredSession } from '../src/session/lifecycle.ts';
import { promotePendingSession, reservePendingSession } from '../src/session/pending.ts';
import {
  clearRemovedRegistrationState,
  clearStaleRegistrationState,
} from '../src/session/registrationState.ts';
import { appendSession, writeSessionsUnlocked } from '../src/session/registry.ts';
import { PendingSessionSchema } from '../src/session/schema.ts';
import { reconcileSleepRecord } from '../src/session/sleep/reconcile.ts';
import { type SleepRecord, SleepRecordSchema } from '../src/session/sleep/schema.ts';
import { readSleep, writeSleep } from '../src/session/sleep/store.ts';
import {
  readWakeOperations,
  WAKE_OPERATIONS_FILE,
  writeWakeOperations,
} from '../src/session/sleep/wakeStore.ts';
import { readSteeringJournal, writeSteeringJournal } from '../src/steering/store.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { atomicWrite } from '../src/util/atomic.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { present, standIn } from './helpers/present.ts';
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

function nativeCodexSession(
  root: string,
  name: string,
  uuid: string,
  registrationGeneration: string,
): Session {
  return makeSession({
    name,
    dir: root,
    uuid,
    agent: 'codex',
    runtime: 'app-server',
    chatEnabled: true,
    registrationGeneration,
  });
}

function nativeClaudeSession(
  root: string,
  name: string,
  uuid: string,
  registrationGeneration: string,
): Session {
  return makeSession({
    name,
    dir: root,
    uuid,
    agent: 'claude',
    runtime: 'native',
    chatEnabled: true,
    registrationGeneration,
    nativeSession: { runtime: 'claude', id: uuid, version: 'claude-agent-sdk' },
  });
}

async function seedAllNativeJournals(m: MachineConfig, s: Session): Promise<string[]> {
  if (s.agent === 'codex') {
    await seedNativeSelection(m, s, {
      runtime: 'codex',
      model: { provider: 'openai', model: 'gpt-5.4' },
      mode: 'default',
    });
  } else {
    await seedNativeSelection(m, s, {
      runtime: 'claude',
      model: { provider: 'claude', model: 'default' },
    });
  }
  await withContextJournal(m, s, async (_journal, persist) => {
    await persist();
  });
  prepareMessageOperation(
    m,
    s,
    cliPrincipal(m.rcPrefix),
    crypto.randomUUID(),
    'a'.repeat(64),
  );
  writeSteeringJournal(m, s, {
    registration: present(s.registrationGeneration, 's.registrationGeneration'),
    threadId: s.uuid,
    operations: [],
  });
  await writeMcpOverlay(m, s, [{ name: 'demo', command: 'echo', args: ['ok'], env: [] }]);
  await writeEnvOverlay(m, s, [{ name: 'SESSION_DEMO_TOKEN', value: 'demo-secret' }]);
  const runtimeRoot = managedRuntimeRoot(m, s);
  return [
    join(runtimeRoot, 'selection.json'),
    join(runtimeRoot, 'context.json'),
    join(runtimeRoot, 'message-receipts.json'),
    join(runtimeRoot, 'steering.json'),
    join(runtimeRoot, 'mcp-overlay.json'),
    join(runtimeRoot, 'env-overlay.json'),
  ];
}

async function publishControlSnapshot(m: MachineConfig, publisher: ControlPublisher) {
  const monitoring = new MonitoringPublisher();
  try {
    monitoring.begin(m);
    await observeOnce(
      m,
      new Map(),
      Date.now(),
      (mc, s, startedAt, pane, seen, inputs) => {
        monitoring.sample(mc, s, startedAt, pane, seen, undefined, undefined, inputs);
      },
    );
    const source = await monitoring.publish(m);
    publisher.publish(m, source);
    return publisher.read();
  } finally {
    monitoring.stop();
  }
}

describe('stale native journals across rm and registration reuse', () => {
  test('removeRegisteredSession clears all six native journals and promotePendingSession clears leftover stale journals', async () => {
    const root = mkRoot('stitchmux-native-rm-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });
    const sharedUuid = crypto.randomUUID();
    const gen1 = crypto.randomUUID();
    const first = nativeCodexSession(root, 'agent-native', sharedUuid, gen1);
    await appendSession(m, first);

    const files = await seedAllNativeJournals(m, first);
    for (const file of files) expect(existsSync(file)).toBe(true);

    // 1. removeRegisteredSession wipes all six registration-scoped native journals.
    const removed = await removeRegisteredSession(m, first.name);
    expect(removed).not.toBeNull();
    for (const file of files) expect(existsSync(file)).toBe(false);

    // 2. Re-seed stale journals from gen1 (simulating rm under an older binary), then adopt/promote gen2.
    await seedAllNativeJournals(m, first);
    for (const file of files) expect(existsSync(file)).toBe(true);

    const gen2 = crypto.randomUUID();
    const pending = PendingSessionSchema.parse({
      generation: gen2,
      marker: `stitchmux_${gen2}`,
      operation: { kind: 'adopt', sourceThreadId: sharedUuid },
      session: {
        name: 'agent-native',
        dir: root,
        agent: 'codex',
        runtime: 'app-server',
        chatEnabled: true,
        flags: [],
        promptModules: [],
      },
      createdAt: new Date().toISOString(),
      status: 'pending',
    });
    await reservePendingSession(m, pending);
    const second = await promotePendingSession(m, gen2, sharedUuid);

    for (const file of files) expect(existsSync(file)).toBe(false);
    expect(readSelection(m, second)).toBeNull();
    expect(readContextJournal(m, second).registration).toBe(gen2);
    expect(readMessageJournal(m, second)).toBeNull();
    expect(readSteeringJournal(m, second).registration).toBe(gen2);
    expect(readMcpOverlay(m, second)).toBeNull();
    expect(readEnvOverlay(m, second)).toBeNull();
  });

  test('ControlPublisher, seedNativeSelection, reconcileSleepRecord, and acceptControlMessage survive pre-existing stale native journals', async () => {
    const root = mkRoot('stitchmux-native-live-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });
    const sharedUuid = crypto.randomUUID();
    const currentGen = crypto.randomUUID();
    const prior = nativeClaudeSession(
      root,
      'agent-reused',
      sharedUuid,
      crypto.randomUUID(),
    );
    const current = nativeClaudeSession(root, 'agent-reused', sharedUuid, currentGen);
    const sibling = nativeClaudeSession(
      root,
      'agent-sibling',
      crypto.randomUUID(),
      crypto.randomUUID(),
    );
    await writeSessionsUnlocked(m, [current, sibling]);
    const files = await seedAllNativeJournals(m, prior);
    for (const file of files) expect(existsSync(file)).toBe(true);

    // 1. ControlPublisher does not crash on stale selection.json and still publishes sibling rows.
    const publisher = new ControlPublisher(m);
    cleanups.push(() => publisher.close());
    const published = await publishControlSnapshot(m, publisher);
    expect(published.sessions.map((row) => row.identity.session).sort()).toEqual([
      'agent-reused',
      'agent-sibling',
    ]);
    expect(
      published.sessions.find((row) => row.identity.session === 'agent-reused')
        ?.selection,
    ).toBeNull();

    // 2. seedNativeSelection replaces stale selection.json without throwing IDENTITY_MISMATCH, and
    //    catalog + live status allow full control-plane message admission.
    await seedNativeSelection(m, current, {
      runtime: 'claude',
      model: { provider: 'claude', model: 'default' },
    });
    expect(readSelection(m, current)?.revision).toBe(0);
    // Negative control: a stale owner snapshot (prior generation) must NOT overwrite current's selection.
    await expect(
      seedNativeSelection(m, prior, {
        runtime: 'claude',
        model: { provider: 'claude', model: 'sonnet' },
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
    expect(readSelection(m, current)?.options.model.model).toBe('default');
    const projection = new ClaudeNativeProjection();
    await loadCatalog({
      m,
      session: current,
      sdkSession: standIn({
        supportedModels: async () => [
          {
            value: 'default',
            displayName: 'Default',
            description: 'Default',
            supportsEffort: false,
            supportedEffortLevels: [],
          },
        ],
      }),
      projection,
      report: async (error: unknown) => {
        throw error;
      },
    });
    projection.connected = true;
    await new ManagedRuntimeStatusWriter(m, current).write({
      ...projection.snapshot(
        {
          machine: m.rcPrefix,
          session: current.name,
          threadId: current.nativeSession?.id ?? current.uuid,
          generation: current.registrationGeneration ?? current.uuid,
          pid: process.pid,
          providerPid: process.pid,
          version: 'claude-agent-sdk',
        },
        [],
        false,
      ),
      registrationGeneration: current.registrationGeneration,
      nativeSession: current.nativeSession,
    });

    // 3. acceptControlMessage clears remaining stale journals (context, message-receipts, steering,
    //    mcp-overlay, env-overlay) AND stale sleep.json/wake-operations.json before reading them, and admits cleanly.
    const now = new Date().toISOString();
    const priorTarget = managedPeer(m.rcPrefix, prior);
    const staleSleep: SleepRecord = SleepRecordSchema.parse({
      target: priorTarget,
      registrationGeneration: prior.registrationGeneration,
      operationId: crypto.randomUUID(),
      proof: {
        target: priorTarget,
        registrationGeneration: prior.registrationGeneration,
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
      phase: 'sleeping',
      updatedAt: now,
    });
    await writeSleep(m, prior, staleSleep);
    writeWakeOperations(m, prior, [
      {
        operationId: crypto.randomUUID(),
        sleepOperationId: staleSleep.operationId,
        mcpOverlayDigest: null,
        result: null,
      },
    ]);
    const sleepPath = join(managedRuntimeRoot(m, current), 'sleep.json');
    const wakePath = join(managedRuntimeRoot(m, current), WAKE_OPERATIONS_FILE);
    expect(existsSync(sleepPath)).toBe(true);
    expect(existsSync(wakePath)).toBe(true);

    const messageId = crypto.randomUUID();
    const accepted = await acceptControlMessage(
      m,
      cliPrincipal(m.rcPrefix),
      {
        target: managedPeer(m.rcPrefix, current),
        registrationGeneration: current.registrationGeneration,
        messageId,
        body: 'hello after reregistration',
        defer: false,
        notBefore: null,
        task: null,
        images: [],
        notification: 'conversation',
        communicationAuthorization,
      },
      new AbortController().signal,
    );
    expect(accepted.accepted).toBe(true);
    expect(existsSync(sleepPath)).toBe(false);
    expect(existsSync(wakePath)).toBe(false);
    expect(readSleep(m, current)).toBeNull();
    expect(readWakeOperations(m, current)).toEqual([]);
    expect(readContextJournal(m, current).registration).toBe(currentGen);
    expect(readMessageJournal(m, current)?.registrationGeneration).toBe(currentGen);
    expect(readSteeringJournal(m, current).registration).toBe(currentGen);
    expect(readMcpOverlay(m, current)).toBeNull();
    expect(readEnvOverlay(m, current)).toBeNull();

    // 4. reconcileSleepRecord also cleans pre-existing stale native journals under admission lock.
    clearRemovedRegistrationState(m, current);
    const reseeded = await seedAllNativeJournals(m, prior);
    for (const file of reseeded) expect(existsSync(file)).toBe(true);
    expect(await reconcileSleepRecord(m, current)).toBeNull();
    for (const file of reseeded) expect(existsSync(file)).toBe(false);
  });

  test('corrupt native journals are never deleted by stale cleanup and still fail closed on strict reads', async () => {
    const root = mkRoot('stitchmux-native-corrupt-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });
    const s = nativeCodexSession(
      root,
      'agent-corrupt',
      crypto.randomUUID(),
      crypto.randomUUID(),
    );
    await writeSessionsUnlocked(m, [s]);

    const runtimeRoot = managedRuntimeRoot(m, s);
    privateRuntimeDirectory(runtimeRoot);
    const corruptFiles = [
      'selection.json',
      'context.json',
      'message-receipts.json',
      'steering.json',
      'mcp-overlay.json',
      'env-overlay.json',
    ].map((name) => {
      const file = join(runtimeRoot, name);
      writeFileSync(file, '{broken-json', { mode: 0o600 });
      return file;
    });

    const cleared = clearStaleRegistrationState(m, s);
    expect(cleared.removedNativeJournals).toEqual([]);
    expect(await reconcileSleepRecord(m, s)).toBeNull();
    for (const file of corruptFiles) expect(existsSync(file)).toBe(true);

    expect(() => readSelection(m, s)).toThrow(/selection is unavailable/i);
    await expect(
      seedNativeSelection(m, s, {
        runtime: 'codex',
        model: { provider: 'openai', model: 'gpt-5.4' },
        mode: 'default',
      }),
    ).rejects.toMatchObject({ code: 'SELECTION_UNAVAILABLE' });
    expect(existsSync(join(runtimeRoot, 'selection.json'))).toBe(true);
    expect(readSelectionSafe(m, s)).toBeNull();
    expect(() => readContextJournal(m, s)).toThrow(/context state is unavailable/i);
    expect(() => readMessageJournal(m, s)).toThrow();
    expect(() => readSteeringJournal(m, s)).toThrow();
    expect(() => readMcpOverlay(m, s)).toThrow('Private journal is unreadable');
    expect(() => readEnvOverlay(m, s)).toThrow('Private journal is unreadable');

    // ControlPublisher isolates corrupt selection.json without crashing publication.
    const publisher = new ControlPublisher(m);
    cleanups.push(() => publisher.close());
    const published = await publishControlSnapshot(m, publisher);
    expect(published.sessions).toHaveLength(1);
    expect(published.sessions[0]?.selection).toBeNull();

    // Negative control: same registrationGeneration with a mismatched runtime is an invariant break,
    // NOT a prior registration, so stale cleanup leaves it intact and strict readSelection refuses.
    const sameGen = crypto.randomUUID();
    const sameGenUuid = crypto.randomUUID();
    const codexSameGen = nativeCodexSession(root, 'agent-mismatch', sameGenUuid, sameGen);
    const claudeSameGen = nativeClaudeSession(
      root,
      'agent-mismatch',
      sameGenUuid,
      sameGen,
    );
    await writeSessionsUnlocked(m, [s, codexSameGen]);
    await seedNativeSelection(m, codexSameGen, {
      runtime: 'codex',
      model: { provider: 'openai', model: 'gpt-5.4' },
      mode: 'default',
    });
    await writeSessionsUnlocked(m, [s, claudeSameGen]);
    const mismatchSelectionPath = join(
      managedRuntimeRoot(m, claudeSameGen),
      'selection.json',
    );
    expect(clearStaleRegistrationState(m, claudeSameGen).removedNativeJournals).toEqual(
      [],
    );
    expect(await reconcileSleepRecord(m, claudeSameGen)).toBeNull();
    expect(existsSync(mismatchSelectionPath)).toBe(true);
    expect(() => readSelection(m, claudeSameGen)).toThrow(/another registration/i);
  });

  test('readPrivateJsonGeneration caches settled files by statStamp and invalidates on rewrite, corruption, or removal', async () => {
    const root = mkRoot('stitchmux-gen-cache-');
    privateRuntimeDirectory(root);
    const file = join(root, 'journal.json');
    const gen1 = crypto.randomUUID();
    const gen2 = crypto.randomUUID();
    let parseCalls = 0;
    const CountingSchema = z
      .object({ registrationGeneration: z.uuid() })
      .strict()
      .superRefine(() => {
        parseCalls += 1;
      });

    await atomicWrite(file, JSON.stringify({ registrationGeneration: gen1 }), 0o600);
    // Wait past RACY_WINDOW_MS (50ms) so ctime is settled and eligible for caching.
    await Bun.sleep(65);

    expect(
      readPrivateJsonGeneration(
        file,
        CountingSchema,
        4096,
        (row) => row.registrationGeneration,
      ),
    ).toEqual({ status: 'value', generation: gen1 });
    expect(parseCalls).toBe(1);

    // Repeated sweeps on the unchanged settled file hit the statStamp cache without re-parsing.
    for (let i = 0; i < 10; i++) {
      expect(
        readPrivateJsonGeneration(
          file,
          CountingSchema,
          4096,
          (row) => row.registrationGeneration,
        ),
      ).toEqual({ status: 'value', generation: gen1 });
    }
    expect(parseCalls).toBe(1);

    // Atomic replacement changes inode/stamp -> immediately re-parsed with new generation.
    await atomicWrite(file, JSON.stringify({ registrationGeneration: gen2 }), 0o600);
    expect(
      readPrivateJsonGeneration(
        file,
        CountingSchema,
        4096,
        (row) => row.registrationGeneration,
      ),
    ).toEqual({ status: 'value', generation: gen2 });
    expect(parseCalls).toBe(2);

    // Corruption -> invalid; removal -> missing.
    await atomicWrite(file, '{corrupt', 0o600);
    expect(
      readPrivateJsonGeneration(
        file,
        CountingSchema,
        4096,
        (row) => row.registrationGeneration,
      ),
    ).toEqual({ status: 'invalid' });
    rmSync(file, { force: true });
    expect(
      readPrivateJsonGeneration(
        file,
        CountingSchema,
        4096,
        (row) => row.registrationGeneration,
      ),
    ).toEqual({ status: 'missing' });
  });

  test('removePrivateJsonIf refuses to unlink a file replaced concurrently between inspection and unlink', async () => {
    const root = mkRoot('stitchmux-safe-unlink-');
    privateRuntimeDirectory(root);
    const file = join(root, 'selection.json');
    const staleGen = crypto.randomUUID();
    const freshGen = crypto.randomUUID();
    const SimpleSchema = z.object({ registrationGeneration: z.uuid() }).strict();

    await atomicWrite(file, JSON.stringify({ registrationGeneration: staleGen }), 0o600);

    // Simulate a concurrent writer atomically replacing the file after inspection but before unlink.
    const raced = removePrivateJsonIf(file, SimpleSchema, 4096, (row) => {
      if (row.registrationGeneration === staleGen) {
        const tmp = join(root, '.tmp-race');
        writeFileSync(tmp, JSON.stringify({ registrationGeneration: freshGen }), {
          mode: 0o600,
        });
        renameSync(tmp, file);
        return true;
      }
      return false;
    });
    expect(raced).toEqual({ removed: false, value: null });
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      registrationGeneration: freshGen,
    });

    // Positive control: without a concurrent replacement, the stale file is unlinked.
    const removed = removePrivateJsonIf(
      file,
      SimpleSchema,
      4096,
      (row) => row.registrationGeneration === freshGen,
    );
    expect(removed).toEqual({
      removed: true,
      value: { registrationGeneration: freshGen },
    });
    expect(existsSync(file)).toBe(false);
  });
});
