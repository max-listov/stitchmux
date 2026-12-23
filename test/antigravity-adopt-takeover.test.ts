import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverAntigravityOneAsync } from '../src/external/antigravity.ts';
import {
  adoptAntigravityExternal,
  takeoverAntigravityExternal,
  takeoverAntigravityExternalWithDeps,
} from '../src/session/adoptAntigravity.ts';
import { SessionSchema } from '../src/session/schema.ts';
import type { ExternalSession } from '../src/types.ts';
import {
  createAdoptHarness,
  createFakeAgyBinary,
  createSummariesDb,
  insertConversation,
  makeTakeoverExternal,
  spawnDetachedExternalHolder,
  writeMachineConfigFile,
  writeTranscript,
} from './helpers/antigravityAdoptFixture.ts';
import { offTheWire } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

const harness = createAdoptHarness();
afterEach(async () => {
  await harness.cleanup();
});

describe('Antigravity takeover preflight, isolation, errors, timeout, and drain race', () => {
  test('takeover runs preflight BEFORE SIGTERM, rejects PID/startTime mismatch and self, and succeeds on isolated child process', async () => {
    const root = harness.tempDir('stitchmux-agy-takeover-');
    const dataDir = join(root, 'agy-data');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(dataDir, 'conversations'), { recursive: true });
    mkdirSync(join(dataDir, 'presence'), { recursive: true });
    writeFileSync(join(dataDir, 'installation_id'), 'test-id\n');

    const TAKEOVER_ID = '99991111-1111-4111-8111-111111111111';
    const db = createSummariesDb(dataDir);
    insertConversation(db, { id: TAKEOVER_ID, workspaceDir: ws });
    db.close();
    writeTranscript(dataDir, TAKEOVER_ID);

    const logPath = join(root, 'takeover-acp.log');
    const agyBin = createFakeAgyBinary(root, { version: '1.5.18', logPath });
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityBin: agyBin,
      antigravityDataDir: dataDir,
      pluginMode: true,
    });

    // 1. Deterministic preflight-before-SIGTERM, startTime mismatch, and self refusal.
    const makeExt = (overrides: Partial<ExternalSession> = {}): ExternalSession =>
      makeTakeoverExternal(TAKEOVER_ID, dataDir, ws, overrides);

    let signals = 0;
    const baseDeps = {
      discoverOne: async () => makeExt(),
      inspectWriters: async () => ({
        evidence: 'none-observed' as const,
        runtime: null,
        holders: [],
      }),
      signalPid: () => {
        signals++;
      },
      snapshot: async () => [],
      sleep: async () => {},
      now: Date.now,
      bootstrap: async () =>
        SessionSchema.parse({
          name: 'unused',
          dir: ws,
          uuid: TAKEOVER_ID,
          agent: 'antigravity',
        }),
    };

    // Preflight fails (invalid name with ':') BEFORE SIGTERM!
    const badName = await takeoverAntigravityExternalWithDeps(
      m,
      TAKEOVER_ID,
      4242,
      'bad:name',
      {},
      baseDeps,
    );
    expect(badName.ok).toBe(false);
    expect(badName.code).toBe('INVALID_INPUT');
    expect(signals).toBe(0);

    // StartTime mismatch (PID reuse) fails BEFORE SIGTERM!
    const badStart = await takeoverAntigravityExternalWithDeps(
      m,
      TAKEOVER_ID,
      4242,
      'ok-name',
      { confirmWriterStartTime: 'Fri Dec 4 09:00:00 2026', requireStartTimeMatch: true },
      baseDeps,
    );
    expect(badStart.ok).toBe(false);
    expect(badStart.code).toBe('PRECONDITION_FAILED');
    expect(signals).toBe(0);

    // Self writer refuses BEFORE SIGTERM!
    const selfRefusal = await takeoverAntigravityExternalWithDeps(
      m,
      TAKEOVER_ID,
      4242,
      'ok-name',
      {},
      {
        ...baseDeps,
        discoverOne: async () =>
          makeExt({
            writerRuntime: {
              kind: 'self',
              pid: 4242,
              startTime: 'Fri Dec 4 10:00:00 2026',
              processGroup: 4242,
              reason: 'ancestor',
            },
            capabilities: {
              inspect: true,
              attemptAdopt: false,
              fork: false,
              terminateAndAdopt: false,
              releaseAtSource: true,
              reasons: ['self'],
            },
          }),
      },
    );
    expect(selfRefusal.ok).toBe(false);
    expect(selfRefusal.code).toBe('PRECONDITION_FAILED');
    expect(signals).toBe(0);

    // 2. Live takeover on an isolated child process holding real .db + .lock!
    const convDb = join(dataDir, 'conversations', `${TAKEOVER_ID}.db`);
    const lockFile = join(dataDir, 'presence', `${TAKEOVER_ID}.lock`);
    writeFileSync(convDb, 'db');
    writeFileSync(lockFile, 'lock');
    const readyFile = join(root, 'holder-ready');
    const holder = await spawnDetachedExternalHolder(harness, agyBin, readyFile, [
      convDb,
      lockFile,
    ]);

    const configPath = writeMachineConfigFile(root, m);
    const prevConfig = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = configPath;
    try {
      // Cold adopt refuses while holder is alive.
      const coldBlocked = await adoptAntigravityExternal(m, TAKEOVER_ID, 'taken-over');
      expect(coldBlocked.ok).toBe(false);
      expect(coldBlocked.code).toBe('PRECONDITION_FAILED');
      expect(coldBlocked.writers?.[0]?.pid).toBe(holder.pid);

      const observed = await discoverAntigravityOneAsync(m, TAKEOVER_ID);
      expect(observed?.writerRuntime?.pid).toBe(holder.pid);
      expect(observed?.writerRuntime?.startTime).toBeTruthy();

      // Real takeover terminates holder, verifies none-observed, and adopts cleanly!
      const taken = await takeoverAntigravityExternal(
        m,
        TAKEOVER_ID,
        holder.pid,
        'taken-over',
        {
          confirmWriterStartTime: observed?.writerRuntime?.startTime ?? undefined,
          requireStartTimeMatch: true,
        },
      );
      expect(taken).toMatchObject({ ok: true });
      expect(taken.terminatedPid).toBe(holder.pid);
      expect(taken.session?.name).toBe('taken-over');
      expect(taken.session?.nativeSession?.id).toBe(TAKEOVER_ID);
      if (taken.session) harness.trackSupervisor(m, taken.session.name);
    } finally {
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
    }
  });

  test('takeover validates schema fields and handles non-abort errors, PID mismatch, managed refusal, writer change, SIGTERM timeout, and drain race', async () => {
    const root = harness.tempDir('stitchmux-agy-takeover-unit-');
    const dataDir = join(root, 'agy-data');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'installation_id'), 'test-id\n');

    const ID = 'ffff1111-1111-4111-8111-111111111111';
    const agyBin = createFakeAgyBinary(root, {
      logPath: join(root, 'unit-takeover.log'),
    });
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityBin: agyBin,
      antigravityDataDir: dataDir,
      pluginMode: true,
    });

    const makeExt = (overrides: Partial<ExternalSession> = {}): ExternalSession =>
      makeTakeoverExternal(ID, dataDir, ws, overrides);

    let signals = 0;
    let bootstrapCalls = 0;
    const baseDeps = {
      discoverOne: async () => makeExt(),
      inspectWriters: async () => ({
        evidence: 'none-observed' as const,
        runtime: null,
        holders: [],
      }),
      signalPid: () => {
        signals++;
      },
      snapshot: async () => [],
      sleep: async () => {},
      now: Date.now,
      bootstrap: async () => {
        bootstrapCalls++;
        return SessionSchema.parse({
          name: 'unused',
          dir: ws,
          uuid: ID,
          agent: 'antigravity',
        });
      },
    };

    // 1. Invalid `sandbox` schema fails INVALID_INPUT BEFORE SIGTERM!
    const badSandbox = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      4242,
      'ok-name',
      { sandbox: offTheWire('bogus-sandbox') },
      baseDeps,
    );
    expect(badSandbox.ok).toBe(false);
    expect(badSandbox.code).toBe('INVALID_INPUT');
    expect(signals).toBe(0);

    // 2. Invalid `resourceLimits` schema fails INVALID_INPUT BEFORE SIGTERM!
    const badLimits = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      4242,
      'ok-name',
      { resourceLimits: { memoryMaxMb: 1 } },
      baseDeps,
    );
    expect(badLimits.ok).toBe(false);
    expect(badLimits.code).toBe('INVALID_INPUT');
    expect(signals).toBe(0);

    // 3. Non-abort error from discoverOne returns structured AdoptAntigravityResult instead of rejecting raw!
    const discoverErr = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      4242,
      'ok-name',
      {},
      {
        ...baseDeps,
        discoverOne: async () => {
          throw new Error('simulated discovery crash');
        },
      },
    );
    expect(discoverErr.ok).toBe(false);
    expect(discoverErr.code).toBe('CREATE_FAILED');
    expect(discoverErr.error).toContain('simulated discovery crash');
    expect(signals).toBe(0);

    // 4. Unrelated confirmWriterPid mismatch -> PRECONDITION_FAILED, signals === 0!
    const pidMismatch = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      9999,
      'ok-name',
      {},
      baseDeps,
    );
    expect(pidMismatch.ok).toBe(false);
    expect(pidMismatch.code).toBe('PRECONDITION_FAILED');
    expect(signals).toBe(0);

    // 5. Managed supervisor writer refusal -> PRECONDITION_FAILED, signals === 0!
    const managedRefusal = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      4242,
      'ok-name',
      {},
      {
        ...baseDeps,
        discoverOne: async () =>
          makeExt({
            writerRuntime: {
              kind: 'managed',
              pid: 4242,
              startTime: 'Fri Dec 4 10:00:00 2026',
              processGroup: 4242,
              reason: 'stitchmux supervisor',
            },
            capabilities: {
              inspect: true,
              attemptAdopt: false,
              fork: false,
              terminateAndAdopt: false,
              releaseAtSource: true,
              reasons: ['managed'],
            },
          }),
      },
    );
    expect(managedRefusal.ok).toBe(false);
    expect(managedRefusal.code).toBe('PRECONDITION_FAILED');
    expect(signals).toBe(0);

    // 6. Writer identity changes on fresh recheck -> sameWriter === false, signals === 0!
    let discoverCount = 0;
    const writerChanged = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      4242,
      'ok-name',
      {},
      {
        ...baseDeps,
        discoverOne: async () => {
          discoverCount++;
          return discoverCount === 1
            ? makeExt()
            : makeExt({
                writerRuntime: {
                  kind: 'dedicated-cli',
                  pid: 4242,
                  startTime: 'Fri Dec 4 10:00:09 2026',
                  processGroup: 4242,
                  reason: 'PID reused',
                },
              });
        },
      },
    );
    expect(writerChanged.ok).toBe(false);
    expect(writerChanged.code).toBe('PRECONDITION_FAILED');
    expect(signals).toBe(0);

    // 7. Writer survives SIGTERM timeout -> TIMEOUT, bootstrap NOT called!
    let clock = 1_000;
    const survived = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      4242,
      'ok-name',
      {},
      {
        ...baseDeps,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        snapshot: async () => [
          {
            pid: 4242,
            ppid: 1,
            processGroup: 4242,
            startTime: 'Fri Dec 4 10:00:00 2026',
            command: `agy --conversation=${ID}`,
          },
        ],
      },
    );
    expect(survived.ok).toBe(false);
    expect(survived.code).toBe('TIMEOUT');
    expect(survived.terminatedPid).toBe(4242);
    expect(signals).toBe(1);
    expect(bootstrapCalls).toBe(0);

    // 8. Another writer appears during post-SIGTERM drain -> PRECONDITION_FAILED, bootstrap NOT called!
    const drainRace = await takeoverAntigravityExternalWithDeps(
      m,
      ID,
      4242,
      'ok-name',
      {},
      {
        ...baseDeps,
        inspectWriters: async () => ({
          evidence: 'observed',
          runtime: {
            kind: 'dedicated-cli',
            pid: 5151,
            startTime: 'Fri Dec 4 10:01:00 2026',
            processGroup: 5151,
            reason: 'new writer',
          },
          holders: [
            {
              pid: 5151,
              command: `agy --conversation=${ID}`,
              startTime: 'Fri Dec 4 10:01:00 2026',
              processGroup: 5151,
            },
          ],
        }),
      },
    );
    expect(drainRace.ok).toBe(false);
    expect(drainRace.code).toBe('PRECONDITION_FAILED');
    expect(drainRace.terminatedPid).toBe(4242);
    expect(drainRace.writers?.[0]?.pid).toBe(5151);
    expect(signals).toBe(2);
    expect(bootstrapCalls).toBe(0);
  });
});
