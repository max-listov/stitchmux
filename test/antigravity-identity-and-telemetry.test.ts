import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  buildAcpUsageRecord,
  buildAntigravityDriverConfig,
} from '../src/agent/antigravity/acpMeta.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { antigravitySummariesDbPath } from '../src/agent/antigravity/subagentDb.ts';
import { discoverAntigravitySubagents } from '../src/agent/antigravity/subagentDiscovery.ts';
import { antigravityChildTranscriptPath } from '../src/agent/antigravity/subagents.ts';
import { sameAntigravityModel } from '../src/agent/antigravity/subagentTelemetry.ts';
import { hasChatCredential } from '../src/chat/auth.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { mutedChatSessions } from '../src/commands/doctorChecks.ts';
import { chatAuthPath } from '../src/config/paths.ts';
import { readControlNative } from '../src/control/nativeFeed.ts';
import { controlNativeStreamFrame } from '../src/control/schema/nativeStreamContract.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { record, standIn } from './helpers/present.ts';

test('AntigravityOwner.open grants chat identity to spawned ACP process and clears doctor.mutedChat', async () => {
  const f = antigravityFixture();
  const envLog = join(f.dir, 'acp-env.json');
  const original = readFileSync(f.binPath, 'utf8');
  const patched = original.replace(
    `appendFileSync(join(import.meta.dir, '..', 'acp-spawns.log'), process.argv.slice(2).join(' ') + '\\n');`,
    `appendFileSync(join(import.meta.dir, '..', 'acp-spawns.log'), process.argv.slice(2).join(' ') + '\\n');
appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  STITCHMUX_SESSION: process.env.STITCHMUX_SESSION ?? null,
  STITCHMUX_ADDRESS: process.env.STITCHMUX_ADDRESS ?? null,
  STITCHMUX_CHAT_CREDENTIAL: process.env.STITCHMUX_CHAT_CREDENTIAL ?? null,
  STITCHMUX_STATE_DIR: process.env.STITCHMUX_STATE_DIR ?? null,
}) + '\\n');`,
  );
  // A replace whose anchor no longer matches is silent: the fake would run unpatched.
  expect(patched).toContain(JSON.stringify(envLog));
  writeFileSync(f.binPath, patched, 'utf8');
  chmodSync(f.binPath, 0o755);

  const m = { ...f.m, chatEnabled: true };
  const owner = new AntigravityOwner(m, f.session, async () => undefined);
  try {
    await owner.open();
    await appendSession(m, owner.identity);
    const authFile = chatAuthPath(m, f.session.name);
    expect(existsSync(authFile)).toBe(true);
    expect(mutedChatSessions(m)).not.toContain(f.session.name);

    const observed = z
      .record(z.string(), z.string().nullable())
      .parse(JSON.parse(readFileSync(envLog, 'utf8').trim()));
    expect(observed.STITCHMUX_SESSION).toBe(f.session.name);
    expect(observed.STITCHMUX_ADDRESS).toBe(`${m.rcPrefix}:${f.session.name}`);
    expect(typeof observed.STITCHMUX_CHAT_CREDENTIAL).toBe('string');
    expect(observed.STITCHMUX_CHAT_CREDENTIAL?.length).toBeGreaterThan(10);
    expect(observed.STITCHMUX_STATE_DIR).toBe(m.stateDir);
    expect(
      hasChatCredential(m, f.session, observed.STITCHMUX_CHAT_CREDENTIAL ?? undefined),
    ).toBe(true);
    // Negative control: wrong or absent credential is rejected.
    expect(hasChatCredential(m, f.session, 'wrong-credential')).toBe(false);
    expect(hasChatCredential(m, f.session, undefined)).toBe(false);
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity driver config enables usageInputIncludesCachedRead: false and buildAcpUsageRecord preserves cacheWrite and thinkingTokens', () => {
  const f = antigravityFixture();
  try {
    const config = buildAntigravityDriverConfig({
      m: f.m,
      session: f.session,
      executable: f.binPath,
      dirFlags: [],
      dataDir: f.dataDir,
      extraEnv: {},
      delegated: null,
      sandboxProfile: undefined,
      resolveFile: async () => new Uint8Array(),
    });
    expect(config.usageInputIncludesCachedRead).toBe(false);

    // Explicit 0 for cacheCreationInputTokens is preserved as 0 (not collapsed to null).
    const withZeroWrite = buildAcpUsageRecord({
      type: 'usage',
      turnId: 'turn-1',
      itemId: 'usage',
      raw: { source: 'acp', type: 'usage' },
      inputTokens: 1_000_000,
      outputTokens: 5_000,
      cachedInputTokens: 990_000,
      cacheCreationInputTokens: 0,
      thinkingTokens: 1_200,
    });
    expect(withZeroWrite.body).toMatchObject({
      scope: 'run',
      inputTokens: 1_000_000,
      outputTokens: 5_000,
      cachedInputTokens: 990_000,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 1_200,
      totalTokens: 1_005_000,
    });
    expect(withZeroWrite.usage).toMatchObject({
      inputTokens: 1_000_000,
      outputTokens: 5_000,
      cachedInputTokens: 990_000,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 1_200,
      totalTokens: 1_005_000,
    });

    // Absent cacheCreationInputTokens stays null (honest unknown, never fabricated 0).
    const withoutWrite = buildAcpUsageRecord({
      type: 'usage',
      turnId: 'turn-2',
      itemId: 'usage',
      raw: { source: 'acp', type: 'usage' },
      inputTokens: 20_000,
      outputTokens: 500,
      cachedInputTokens: 18_000,
    });
    expect(withoutWrite.body.cacheCreationInputTokens).toBeNull();
    expect(withoutWrite.usage.cacheCreationInputTokens).toBeNull();
    expect(withoutWrite.body.reasoningOutputTokens).toBeNull();
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner publishes live intermediate usage during an active turn and normalizes final ACP usage', async () => {
  const f = antigravityFixture();
  const original = readFileSync(f.binPath, 'utf8');
  const seen = join(f.dir, 'live-usage-seen');
  const patched = original.replace(
    `    if (text.includes('HOLD_FOR_CANCEL')) {`,
    `    if (text.includes('LIVE_USAGE_TURN')) {
      writeTranscript({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T12:00:01Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 4_000,
        cache_read_tokens: 200_000,
        output_tokens: 300,
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 204_300,
            size: 1_048_576,
          },
        },
      });
      const ending = setInterval(() => {
        if (!existsSync(${JSON.stringify(seen)})) return;
        clearInterval(ending);
        writeTranscript({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-29T12:00:02Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 1_000,
          cache_read_tokens: 205_000,
          output_tokens: 200,
        });
        send({
          jsonrpc: '2.0',
          id,
          result: {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 5_000,
              outputTokens: 500,
              cachedReadTokens: 405_000,
              cachedWriteTokens: 1_500,
              thoughtTokens: 400,
            },
          },
        });
      }, 20);
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
  );
  expect(patched).not.toBe(original);
  writeFileSync(f.binPath, patched, 'utf8');
  chmodSync(f.binPath, 0o755);

  const owner = new AntigravityOwner(f.m, f.session, async () => undefined);
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);

    // Pre-existing transcript line before the turn starts must NOT be counted in this turn.
    const nativeId = admitted.nativeSession?.id;
    if (nativeId === undefined) throw new Error('admitted session carries no native id');
    const trDir = join(f.dataDir, 'brain', nativeId, '.system_generated', 'logs');
    mkdirSync(trDir, { recursive: true });
    writeFileSync(
      join(trDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T11:59:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 99_999,
        cache_read_tokens: 888_888,
        output_tokens: 7_777,
      })}\n`,
    );

    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turnId,
      nativeId: turnId,
      text: 'LIVE_USAGE_TURN',
      phase: 'queued',
    });

    const target = managedPeer(f.m.rcPrefix, admitted);
    await owner.tick();
    // Poll while the turn is still in progress to observe intermediate live usage.
    let midUsage: Record<string, unknown> | null = null;
    for (let i = 0; i < 400; i++) {
      await Bun.sleep(25);
      await owner.tick();
      const status = readManagedRuntimeStatus(f.m, admitted);
      const snap = readControlNative(f.m, target, null);
      const u = snap.baseline.find((r) => r.kind === 'usage');
      if (u?.text && status.snapshot?.turn?.status === 'inProgress') {
        midUsage = record(JSON.parse(u.text));
        break;
      }
    }
    expect(midUsage).not.toBeNull();
    expect(midUsage).toMatchObject({
      scope: 'run',
      inputTokens: 204_000,
      cachedInputTokens: 200_000,
      outputTokens: 300,
      cacheCreationInputTokens: null,
      reasoningOutputTokens: null,
    });

    writeFileSync(seen, '');
    // Wait for turn completion and verify authoritative normalized final ACP usage.
    let finalUsage: Record<string, unknown> | null = null;
    for (let i = 0; i < 333; i++) {
      await Bun.sleep(30);
      await owner.tick();
      const status = readManagedRuntimeStatus(f.m, admitted);
      if (status.snapshot?.turn?.status === 'completed') {
        const snap = readControlNative(f.m, target, null);
        const u = snap.baseline.find((r) => r.kind === 'usage');
        finalUsage = u?.text ? record(JSON.parse(u.text)) : null;
        break;
      }
    }
    expect(finalUsage).toMatchObject({
      scope: 'run',
      inputTokens: 410_000,
      cachedInputTokens: 405_000,
      cacheCreationInputTokens: 1_500,
      outputTokens: 500,
      reasoningOutputTokens: 400,
      totalTokens: 410_500,
    });
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity subagents publish measured context, activeStep, and updatedAt (and honest nulls when absent or idle)', async () => {
  const f = antigravityFixture();
  const dbPath = antigravitySummariesDbPath(f.dataDir);
  const childWorking = '22222222-2222-4222-8222-222222222222';
  const childIdle = '33333333-3333-4333-8333-333333333333';
  const childOtherModel = '44444444-4444-4444-8444-444444444444';
  const childNoTranscript = '55555555-5555-4555-8555-555555555555';

  const owner = new AntigravityOwner(f.m, f.session, async () => undefined);
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);
    if (!admitted.nativeSession)
      throw new Error('expected nativeSession on admitted Antigravity session');
    const parentId = admitted.nativeSession.id;

    // Complete one turn so the parent session observes ACP contextUsage (limitTokens: 100_000).
    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turnId,
      nativeId: turnId,
      text: 'hello',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      await Bun.sleep(25);
      await owner.tick();
      if (readManagedRuntimeStatus(f.m, admitted).snapshot?.turn?.status === 'completed')
        break;
    }

    const db = new Database(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL DEFAULT "",
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0
      );
    `);
    const insert = db.query(`
      INSERT INTO conversation_summaries (
        conversation_id, parent_conversation_id, nesting_depth, agent_name,
        status, not_fully_idle, killed, step_count, last_modified_time
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    `);
    insert.run(
      childWorking,
      parentId,
      1,
      'research',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      12,
      '2026-11-29 12:00:05.123000+00:00',
    );
    insert.run(
      childIdle,
      parentId,
      1,
      'self',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      20,
      '2026-11-29 12:00:04.000000+00:00',
    );
    insert.run(
      childOtherModel,
      parentId,
      1,
      'research',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      6,
      '2026-11-29 12:00:03.000000+00:00',
    );
    insert.run(
      childNoTranscript,
      parentId,
      1,
      'research',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      1,
      '2026-11-29 12:00:02.000000+00:00',
    );
    db.close();

    // Child 1 (working, same model family): measured tokens + active pending read_file tool + newer created_at.
    const trWorking = antigravityChildTranscriptPath(f.dataDir, childWorking);
    mkdirSync(join(f.dataDir, 'brain', childWorking, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(
      trWorking,
      `${[
        JSON.stringify({
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-29T12:00:09Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 2_000,
          cache_read_tokens: 40_000,
          output_tokens: 500,
          tool_calls: [
            {
              name: 'read_file',
              args: { Path: '"/src/index.ts"' },
            },
          ],
        }),
      ].join('\n')}\n`,
    );

    // Child 2 (idle, same model family): measured context preserved, activeStep MUST be null!
    const trIdle = antigravityChildTranscriptPath(f.dataDir, childIdle);
    mkdirSync(join(f.dataDir, 'brain', childIdle, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(
      trIdle,
      `${[
        JSON.stringify({
          step_index: 19,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-29T12:00:04Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1_000,
          cache_read_tokens: 15_000,
          output_tokens: 200,
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"bun test"' } }],
        }),
      ].join('\n')}\n`,
    );

    // Child 3 (working, DIFFERENT model): limitTokens unmeasured -> context MUST be null, activeStep still thinking!
    const trOther = antigravityChildTranscriptPath(f.dataDir, childOtherModel);
    mkdirSync(join(f.dataDir, 'brain', childOtherModel, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(
      trOther,
      `${[
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-29T12:00:03Z',
          model: 'claude-opus-5-5',
          input_tokens: 3_000,
          cache_read_tokens: 10_000,
          output_tokens: 100,
          tool_calls: [{ name: 'read_file', args: { Path: '"/a.ts"' } }],
        }),
        JSON.stringify({
          step_index: 5,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-29T12:00:04Z',
          content: 'file contents',
        }),
      ].join('\n')}\n`,
    );

    // Tick owner and inspect both native.read and native.stream frame.
    await owner.tick();
    const snap = readControlNative(f.m, managedPeer(f.m.rcPrefix, admitted), null);
    // The stream frame carries the same subagent fields a consumer parses off the wire.
    const wire = standIn<typeof snap>(JSON.parse(controlNativeStreamFrame(snap).data));
    expect(wire.subagents).toEqual(snap.subagents);
    expect(wire.subagents).toHaveLength(4);

    const byId = new Map((wire.subagents ?? []).map((sub) => [sub.conversationId, sub]));
    expect(byId.get(childWorking)).toMatchObject({
      state: 'working',
      context: { usedTokens: 42_500, limitTokens: 100_000 },
      activeStep: { kind: 'tool', toolName: 'read_file', summary: '/src/index.ts' },
      updatedAt: '2026-11-29T12:00:09.000Z',
    });
    expect(byId.get(childIdle)).toMatchObject({
      state: 'idle',
      context: { usedTokens: 16_200, limitTokens: 100_000 },
      activeStep: null,
      updatedAt: '2026-11-29T12:00:04.000Z',
    });
    expect(byId.get(childOtherModel)).toMatchObject({
      state: 'working',
      stepCount: 6,
      context: null,
      activeStep: { kind: 'thinking', toolName: 'read_file', summary: '/a.ts' },
      updatedAt: '2026-11-29T12:00:04.000Z',
    });
    expect(byId.get(childNoTranscript)).toMatchObject({
      state: 'working',
      context: null,
      activeStep: null,
      updatedAt: '2026-11-29T12:00:02.000Z',
    });

    // Direct helper check without parentContext: context stays null (never fabricates limitTokens).
    const withoutParentWindow = discoverAntigravitySubagents(
      f.dataDir,
      parentId,
      new Map(),
    );
    expect(
      withoutParentWindow.find((s) => s.conversationId === childWorking)?.context,
    ).toBeNull();
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity subagent telemetry advances live stepCount past stale SQLite counts and tracks activeStep across tool/thinking/responding transitions', () => {
  const f = antigravityFixture();
  try {
    const parentId = crypto.randomUUID();
    const childLive = crypto.randomUUID();
    const childFresh = crypto.randomUUID();
    const childIdle = crypto.randomUUID();

    // SQLite holds stale step_count = 6 for childLive while transcript.jsonl has progressed to step 59.
    const db = new Database(antigravitySummariesDbPath(f.dataDir));
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL DEFAULT "",
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0
      );
    `);
    const ins = db.query(`
      INSERT INTO conversation_summaries (
        conversation_id, parent_conversation_id, nesting_depth, agent_name,
        status, not_fully_idle, killed, step_count, last_modified_time
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    `);
    ins.run(
      childLive,
      parentId,
      1,
      'research',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      6,
      '2026-12-09 17:10:00+00:00',
    );
    ins.run(
      childFresh,
      parentId,
      1,
      'research',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      1,
      '2026-12-09 17:10:00+00:00',
    );
    ins.run(
      childIdle,
      parentId,
      1,
      'research',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      6,
      '2026-12-09 17:10:00+00:00',
    );
    db.close();

    const trLive = antigravityChildTranscriptPath(f.dataDir, childLive);
    const trFresh = antigravityChildTranscriptPath(f.dataDir, childFresh);
    const trIdle = antigravityChildTranscriptPath(f.dataDir, childIdle);
    for (const p of [trLive, trFresh, trIdle]) {
      mkdirSync(join(p, '..'), { recursive: true });
    }

    // 1. After completed read_file (GENERIC DONE) at step 59: stepCount advances to 60 and activeStep keeps toolName/summary.
    writeFileSync(
      trLive,
      `${[
        JSON.stringify({
          step_index: 58,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-09T17:12:00Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 10_000,
          cache_read_tokens: 170_000,
          output_tokens: 500,
          tool_calls: [{ name: 'read_file', args: { Path: '"/src/live.ts"' } }],
        }),
        JSON.stringify({
          step_index: 59,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-09T17:12:01Z',
          content: 'file contents',
        }),
      ].join('\n')}\n`,
    );

    // Negative control 1: fresh SYSTEM_MESSAGE without any tool yet -> thinking with null toolName/summary.
    writeFileSync(
      trFresh,
      `${JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-09T17:12:00Z',
        content: 'Task prompt',
      })}\n`,
    );

    // Negative control 2: idle child keeps live stepCount=144 from transcript, but activeStep MUST stay null.
    writeFileSync(
      trIdle,
      `${JSON.stringify({
        step_index: 143,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T17:15:00Z',
        content: 'Final verdict ready.',
      })}\n`,
    );

    const first = discoverAntigravitySubagents(f.dataDir, parentId, new Map());
    const live1 = first.find((s) => s.conversationId === childLive);
    expect(live1?.stepCount).toBe(60);
    expect(live1?.activeStep).toEqual({
      kind: 'thinking',
      toolName: 'read_file',
      summary: '/src/live.ts',
    });
    expect(first.find((s) => s.conversationId === childFresh)).toMatchObject({
      stepCount: 1,
      activeStep: { kind: 'thinking', toolName: null, summary: null },
    });
    expect(first.find((s) => s.conversationId === childIdle)).toMatchObject({
      state: 'idle',
      stepCount: 144,
      activeStep: null,
    });

    // 2. Next step starts a pending run_command -> stepCount=61, kind='tool'.
    writeFileSync(
      trLive,
      `${JSON.stringify({
        step_index: 60,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T17:12:05Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"bun test"' } }],
      })}\n`,
      { flag: 'a' },
    );
    const second = discoverAntigravitySubagents(f.dataDir, parentId, new Map());
    expect(second.find((s) => s.conversationId === childLive)).toMatchObject({
      stepCount: 61,
      activeStep: { kind: 'tool', toolName: 'run_command', summary: 'bun test' },
    });

    // 3. Final response text while still working -> kind='responding' with clipped summary.
    writeFileSync(
      trLive,
      `${JSON.stringify({
        step_index: 61,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-09T17:12:08Z',
        content: 'ok',
      })}\n${JSON.stringify({
        step_index: 62,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T17:12:09Z',
        content: 'All validation checks passed cleanly.',
      })}\n`,
      { flag: 'a' },
    );
    const third = discoverAntigravitySubagents(f.dataDir, parentId, new Map());
    expect(third.find((s) => s.conversationId === childLive)).toMatchObject({
      stepCount: 63,
      activeStep: {
        kind: 'responding',
        toolName: null,
        summary: 'All validation checks passed cleanly.',
      },
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a subagent borrows the parent window only for the same model with an effort suffix', async () => {
  expect(sameAntigravityModel('gemini-4-neon', 'gemini-4-neon')).toBe(true);
  expect(sameAntigravityModel('gemini-4-neon-xhigh', 'gemini-4-neon')).toBe(true);
  // A different model that merely shares the prefix is not the same window.
  expect(sameAntigravityModel('gemini-4-neon-pro', 'gemini-4-neon')).toBe(false);
  expect(sameAntigravityModel('claude-opus-5-5', 'gemini-4-neon')).toBe(false);
  // Without an observed child model nothing is borrowed.
  expect(sameAntigravityModel(null, 'gemini-4-neon')).toBe(false);
  expect(sameAntigravityModel('gemini-4-neon', null)).toBe(false);
});
