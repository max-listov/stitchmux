import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { hasChatCredential } from '../src/chat/auth.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { CHAT_GENERATION } from '../src/chat/messageSchema.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { cmdBootstrap } from '../src/commands/bootstrap.ts';
import { chatAuthPath } from '../src/config/paths.ts';
import { discoverAntigravityOne } from '../src/external/antigravity.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { adoptAntigravityExternal } from '../src/session/adoptAntigravity.ts';
import { createNativeBootstrap } from '../src/session/create.ts';
import { isDirectSessionRunning } from '../src/session/directHost.ts';
import { readLifecycleBlock } from '../src/session/lifecycleBlocks.ts';
import { loadPendingSessions, reservePendingSession } from '../src/session/pending.ts';
import { loadSessions } from '../src/session/registry.ts';
import { PendingSessionSchema, SessionSchema } from '../src/session/schema.ts';
import {
  createAdoptHarness,
  createFakeAgyBinary,
  createSummariesDb,
  insertConversation,
  spawnDetachedExternalHolder,
  waitUntil,
  writeMachineConfigFile,
  writeTranscript,
} from './helpers/antigravityAdoptFixture.ts';
import { instance, present } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

const harness = createAdoptHarness();
afterEach(async () => {
  await harness.cleanup();
});

describe('Antigravity cold adopt, rollback, concurrency, bootstrap TOCTOU, and bidirectional chat', () => {
  test('cold adopt via DirectSessionHost + _bootstrap loads session, strips ANTIGRAVITY_*, enforces chatEnabled, handles errors & races, and delivers bidirectional stitchmux msg', async () => {
    const root = harness.tempDir('stitchmux-agy-adopt-e2e-');
    const defaultDir = join(root, 'agy-default');
    const workDir = join(root, 'agy-work');
    const ws = join(root, 'proj with spaces:and#hash');
    mkdirSync(ws, { recursive: true });
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(defaultDir, 'installation_id'), 'test-default\n');
    writeFileSync(join(workDir, 'antigravity-oauth-token'), 'test-work-token\n', {
      mode: 0o600,
    });

    const WORK_ID = '77771111-1111-4111-8111-111111111111';
    const RACE_ID = '77772222-2222-4222-8222-222222222222';
    const SUB_ID = '77773333-3333-4333-8333-333333333333';
    const dbWork = createSummariesDb(workDir);
    insertConversation(dbWork, { id: WORK_ID, workspaceDir: ws });
    insertConversation(dbWork, { id: RACE_ID, workspaceDir: ws });
    insertConversation(dbWork, {
      id: SUB_ID,
      parentId: WORK_ID,
      depth: 1,
      workspaceDir: ws,
    });
    dbWork.close();
    writeTranscript(workDir, WORK_ID, 'prior external turn');
    writeTranscript(workDir, RACE_ID, 'race turn');
    writeTranscript(workDir, SUB_ID, 'subagent turn');

    const logPath = join(root, 'acp.log');
    const agyBin = createFakeAgyBinary(root, { version: '1.5.18', logPath });
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityBin: agyBin,
      antigravityDataDir: defaultDir,
      antigravityProfiles: { work: { dataDir: workDir } },
      pluginMode: true,
      chatEnabled: false,
    });
    const configPath = writeMachineConfigFile(root, m);

    const prevConfig = process.env.STITCHMUX_CONFIG;
    const prevAgyConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
    process.env.STITCHMUX_CONFIG = configPath;
    process.env.ANTIGRAVITY_CONVERSATION_ID = '99999999-9999-4999-8999-999999999999';
    try {
      // Subagent refuses UNSUPPORTED.
      const subRes = await adoptAntigravityExternal(m, SUB_ID, undefined, {
        profile: 'work',
      });
      expect(subRes.ok).toBe(false);
      expect(subRes.code).toBe('UNSUPPORTED');

      // Cold adopt with sanitized auto-name (dir has spaces, ':', '#') and default chatEnabled: true!
      const adopted = await adoptAntigravityExternal(m, WORK_ID, undefined, {
        profile: 'work',
      });
      expect(adopted).toMatchObject({ ok: true });
      if (!adopted.session) throw new Error('expected adopted session');
      harness.trackSupervisor(m, adopted.session.name);

      expect(adopted.session.name).toBe('agy-proj-with-spaces-and-hash');
      expect(adopted.session.dir).toBe(ws);
      expect(adopted.session.agent).toBe('antigravity');
      expect(adopted.session.runtime).toBe('native');
      expect(adopted.session.chatEnabled).toBe(true);
      expect(adopted.session.nativeSession?.id).toBe(WORK_ID);
      expect(adopted.session.registrationGeneration).toBe(adopted.session.uuid);
      expect(adopted.session.profile?.name).toBe('work');

      // Explicit wantName collision fails without silent rename.
      const nameCollision = await adoptAntigravityExternal(
        m,
        RACE_ID,
        adopted.session.name,
        {
          profile: 'work',
        },
      );
      expect(nameCollision.ok).toBe(false);
      expect(nameCollision.code).toBe('PRECONDITION_FAILED');

      // Verify fake agy acp received session/load with exact WORK_ID and ZERO ANTIGRAVITY_* env!
      const events = readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) =>
          z
            .looseObject({
              event: z.string(),
              method: z.string().optional(),
              params: z.record(z.string(), z.unknown()).optional(),
              env: z.record(z.string(), z.string()).optional(),
            })
            .parse(JSON.parse(line)),
        );
      const spawnEv = events.find((e) => e.event === 'spawn');
      expect(spawnEv?.env?.STITCHMUX_SESSION).toBe(adopted.session.name);
      expect(spawnEv?.env?.STITCHMUX_ADDRESS).toBe(`host-a:${adopted.session.name}`);
      expect(spawnEv?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
      expect(
        hasChatCredential(m, adopted.session, spawnEv?.env?.STITCHMUX_CHAT_CREDENTIAL),
      ).toBe(true);
      expect(spawnEv?.env?.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
      expect(
        events.some(
          (e) =>
            e.event === 'rpc' &&
            (e.method === 'session/load' || e.method === 'session/resume') &&
            e.params?.sessionId === WORK_ID,
        ),
      ).toBe(true);

      // Bidirectional stitchmux msg: deliver an inbound message to the live adopted session!
      expect(
        await waitUntil(
          () =>
            readManagedRuntimeStatus(m, present(adopted.session, 'adopted.session'))
              .snapshot?.state === 'idle',
        ),
      ).toBe(true);
      const msgId = crypto.randomUUID();
      appendMessage(m, {
        v: CHAT_GENERATION,
        id: msgId,
        ts: new Date().toISOString(),
        from: { kind: 'cli', source: 'stitchmux', machine: 'host-a' },
        to: managedPeer('host-a', adopted.session),
        body: 'PING_ADOPTED_BIDIRECTIONAL',
        task: null,
        defer: false,
        onBehalfOf: null,
        notBefore: null,
      });
      const cursors = loadCursors(m);
      const delivered = await deliverNativeRuntimePending(
        m,
        adopted.session,
        loadLedger(m),
        cursors,
        new Set(),
        false,
      );
      expect(delivered).toBe(1);
      expect(
        await waitUntil(() => {
          const lines = readFileSync(logPath, 'utf8').trim().split('\n');
          return lines.some(
            (l) =>
              l.includes('session/prompt') && l.includes('PING_ADOPTED_BIDIRECTIONAL'),
          );
        }),
      ).toBe(true);

      // Outbound stitchmux msg from the adopted session using its granted identity env!
      const cliEntry = join(import.meta.dir, '..', 'src', 'cli.ts');
      const outbound = Bun.spawnSync(
        [process.execPath, cliEntry, 'msg', 'owner', 'OUTBOUND_FROM_ADOPTED'],
        {
          env: {
            ...process.env,
            STITCHMUX_CONFIG: configPath,
            STITCHMUX_STATE_DIR: m.stateDir,
            STITCHMUX_SESSION: spawnEv?.env?.STITCHMUX_SESSION ?? '',
            STITCHMUX_ADDRESS: spawnEv?.env?.STITCHMUX_ADDRESS ?? '',
            STITCHMUX_CHAT_CREDENTIAL: spawnEv?.env?.STITCHMUX_CHAT_CREDENTIAL ?? '',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      expect(outbound.exitCode).toBe(0);
      expect(
        loadLedger(m).some(
          (slot) =>
            slot !== null &&
            slot.body === 'OUTBOUND_FROM_ADOPTED' &&
            slot.from.kind === 'managed' &&
            slot.from.session === adopted.session?.name,
        ),
      ).toBe(true);

      // Adopted session is excluded from external discovery and re-adopt refuses PRECONDITION_FAILED.
      expect(discoverAntigravityOne(m, WORK_ID, { profile: 'work' })).toBeNull();
      const reAdopt = await adoptAntigravityExternal(m, WORK_ID, 'dup-name', {
        profile: 'work',
      });
      expect(reAdopt.ok).toBe(false);
      expect(reAdopt.code).toBe('PRECONDITION_FAILED');

      // Aborted signal returns CANCELLED without mutating state.
      const aborted = new AbortController();
      aborted.abort();
      const cancelled = await adoptAntigravityExternal(m, RACE_ID, 'never-created', {
        profile: 'work',
        signal: aborted.signal,
      });
      expect(cancelled.ok).toBe(false);
      expect(cancelled.code).toBe('CANCELLED');

      // Concurrent adopt race on RACE_ID: exactly one wins, one fails PRECONDITION_FAILED!
      const [r1, r2] = await Promise.all([
        adoptAntigravityExternal(m, RACE_ID, 'race-a', {
          profile: 'work',
          chatEnabled: false,
        }),
        adoptAntigravityExternal(m, RACE_ID, 'race-b', {
          profile: 'work',
          chatEnabled: false,
        }),
      ]);
      const wins = [r1, r2].filter((r) => r.ok);
      const losses = [r1, r2].filter((r) => !r.ok);
      expect(wins).toHaveLength(1);
      expect(losses).toHaveLength(1);
      expect(losses[0]?.code).toBe('PRECONDITION_FAILED');
      if (wins[0]?.session) {
        harness.trackSupervisor(m, wins[0].session.name);
        expect(wins[0].session.chatEnabled).toBe(false);
      }
    } finally {
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
      if (prevAgyConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgyConv;
    }
  });

  test('session/load failure rolls back pending and registry state atomically', async () => {
    const root = harness.tempDir('stitchmux-agy-rollback-');
    const dataDir = join(root, 'agy-data');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'installation_id'), 'test-id\n');

    const FAIL_ID = '88881111-1111-4111-8111-111111111111';
    const db = createSummariesDb(dataDir);
    insertConversation(db, { id: FAIL_ID, workspaceDir: ws });
    db.close();
    writeTranscript(dataDir, FAIL_ID);

    const failLogPath = join(root, 'acp-fail.log');
    const agyBin = createFakeAgyBinary(root, {
      version: '1.5.18',
      failLoad: true,
      logPath: failLogPath,
    });
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityBin: agyBin,
      antigravityDataDir: dataDir,
      pluginMode: true,
    });
    const configPath = writeMachineConfigFile(root, m);
    const prevConfig = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = configPath;
    try {
      const res = await adoptAntigravityExternal(m, FAIL_ID, 'should-rollback');
      expect(res.ok).toBe(false);
      expect(res.code).toBe('CREATE_FAILED');
      expect(loadSessions(m)).toEqual([]);
      expect(loadPendingSessions(m)).toEqual([]);
      expect(await isDirectSessionRunning(m, 'should-rollback')).toBe(false);
      const failEvents = readFileSync(failLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) =>
          z
            .looseObject({
              event: z.string(),
              env: z.record(z.string(), z.string()).optional(),
            })
            .parse(JSON.parse(line)),
        );
      const issuedCred = failEvents.find((e) => e.event === 'spawn')?.env
        ?.STITCHMUX_CHAT_CREDENTIAL;
      expect(issuedCred).toBeTruthy();
      const ghostSession = SessionSchema.parse({
        name: 'should-rollback',
        dir: ws,
        uuid: FAIL_ID,
        agent: 'antigravity',
      });
      expect(hasChatCredential(m, ghostSession, issuedCred)).toBe(false);
      expect(existsSync(chatAuthPath(m, 'should-rollback'))).toBe(false);
    } finally {
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
    }
  });

  test('cmdBootstrap TOCTOU blocks adoption before session/load when a live writer appears, and createNativeBootstrap preserves AbortError cleanly', async () => {
    const root = harness.tempDir('stitchmux-agy-bootstrap-toctou-');
    const dataDir = join(root, 'agy-data');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(dataDir, 'conversations'), { recursive: true });
    mkdirSync(join(dataDir, 'presence'), { recursive: true });
    writeFileSync(join(dataDir, 'installation_id'), 'test-id\n');

    const TOCTOU_ID = '12121111-1111-4111-8111-111111111111';
    const db = createSummariesDb(dataDir);
    insertConversation(db, { id: TOCTOU_ID, workspaceDir: ws });
    db.close();
    writeTranscript(dataDir, TOCTOU_ID);

    const logPath = join(root, 'toctou-acp.log');
    const agyBin = createFakeAgyBinary(root, { version: '1.5.18', logPath });
    const convDb = join(dataDir, 'conversations', `${TOCTOU_ID}.db`);
    writeFileSync(convDb, 'db');
    const readyFile = join(root, 'toctou-ready');
    await spawnDetachedExternalHolder(harness, agyBin, readyFile, [convDb]);

    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityBin: agyBin,
      antigravityDataDir: dataDir,
      pluginMode: true,
    });
    const configPath = writeMachineConfigFile(root, m);
    const generation = crypto.randomUUID();
    const pending = PendingSessionSchema.parse({
      generation,
      marker: `stitchmux_${generation}`,
      operation: { kind: 'adopt', sourceThreadId: TOCTOU_ID },
      session: {
        name: 'toctou-blocked',
        dir: ws,
        registeredAt: new Date().toISOString(),
        agent: 'antigravity',
        runtime: 'native',
        flags: [],
      },
      createdAt: new Date().toISOString(),
      status: 'pending',
    });
    await reservePendingSession(m, pending);

    const prevConfig = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = configPath;
    try {
      const code = await cmdBootstrap(generation);
      expect(code).toBe(1);
      expect(loadSessions(m)).toEqual([]);
      expect(loadPendingSessions(m)).toEqual([]);
      const blk = readLifecycleBlock(m, 'toctou-blocked');
      expect(blk?.generation).toBe(generation);
      expect(blk?.error).toContain('active writer');
      // Fake ACP binary must NEVER have been spawned for session/load!
      expect(existsSync(logPath)).toBe(false);

      // createNativeBootstrap aborted in-flight after reservePendingSession rolls back once and throws AbortError unwrapped.
      const ac = new AbortController();
      queueMicrotask(() => ac.abort());
      let caught: unknown;
      try {
        await createNativeBootstrap(
          m,
          {
            name: 'abort-check',
            dir: ws,
            agent: 'antigravity',
            runtime: 'native',
            flags: [],
            router: false,
          },
          { kind: 'adopt', sourceThreadId: TOCTOU_ID },
          { preflighted: true, signal: ac.signal },
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(instance(caught, Error).name).toBe('AbortError');
      expect(instance(caught, Error).message).not.toContain('could not start');
      expect(loadPendingSessions(m)).toEqual([]);
      expect(loadSessions(m)).toEqual([]);
    } finally {
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
    }
  });
});
