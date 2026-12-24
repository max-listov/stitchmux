import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import {
  extractPlanFromExecutorDelta,
  extractPlanFromUpdateSteps,
  restoreAntigravityPlanFromTranscript,
} from '../src/agent/antigravity/plan.ts';
import {
  antigravitySummariesDbPath,
  querySubagentsFromDb,
} from '../src/agent/antigravity/subagentDb.ts';
import { discoverAntigravitySubagents } from '../src/agent/antigravity/subagentDiscovery.ts';
import {
  antigravityChildTranscriptPath,
  extractSubagentInvocationsFromTranscript,
  resolveAntigravitySubagentTranscript,
} from '../src/agent/antigravity/subagents.ts';
import { encodeDir } from '../src/agent/claude/resume.ts';
import { subagentFile } from '../src/agent/claude/subagent.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ContentProducer } from '../src/content/producer.ts';
import { readTranscriptWindow } from '../src/context/transcriptWindow.ts';
import { readControlNative, subscribeControlNative } from '../src/control/nativeFeed.ts';
import { ControlTranscriptReadSchema } from '../src/control/schema/native.ts';
import { controlNativeStreamFrame } from '../src/control/schema/nativeStreamContract.ts';
import {
  controlNativeStreamFrameBytes,
  STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
} from '../src/control/schema/nativeStreamWire.ts';
import { readControlTranscript } from '../src/control/transcript.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import {
  ManagedRuntimeStatusWriter,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { makeMachine, makeSession } from './helpers.ts';

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_A = '22222222-2222-4222-8222-222222222222';
const CHILD_B = '33333333-3333-4333-8333-333333333333';
const GRANDCHILD = '44444444-4444-4444-8444-444444444444';
const UNRELATED = '99999999-9999-4999-8999-999999999999';

function createSummariesTable(db: Database): void {
  db.exec(`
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
}

test('plan extraction normalizes update_steps statuses, accepts ACP plan updates, and restores on resume', async () => {
  // 1. Unit checks: done -> completed; pending/in_progress/skipped/failed preserved
  const plan = extractPlanFromUpdateSteps(
    {
      steps: JSON.stringify([
        { title: 'Read contract', status: 'done' },
        { title: 'Implement parser', status: 'in_progress' },
        { title: 'Optional cleanup', status: 'skipped' },
        { title: 'Broken probe', status: 'failed' },
        { title: 'Final verify', status: 'pending' },
      ]),
    },
    '2026-11-28T02:00:00.000Z',
  );
  expect(plan).toEqual({
    steps: [
      { title: 'Read contract', status: 'completed' },
      { title: 'Implement parser', status: 'in_progress' },
      { title: 'Optional cleanup', status: 'skipped' },
      { title: 'Broken probe', status: 'failed' },
      { title: 'Final verify', status: 'pending' },
    ],
    updatedAt: '2026-11-28T02:00:00.000Z',
  });

  // 2. Native ExecutorPlanDelta (from stitchkit/agent-executor/acp plan / plan_update / plan_removed)
  expect(
    extractPlanFromExecutorDelta({
      type: 'plan',
      turnId: 'turn-1',
      itemId: 'plan',
      raw: { source: 'acp', type: 'plan' },
      action: 'set',
      entries: [{ content: 'ACP step 1', status: 'completed' }],
    }),
  ).toEqual({
    kind: 'set',
    plan: { steps: [{ title: 'ACP step 1', status: 'completed' }] },
  });
  expect(
    extractPlanFromExecutorDelta({
      type: 'plan',
      turnId: 'turn-1',
      itemId: 'plan',
      raw: { source: 'acp', type: 'plan_removed' },
      action: 'remove',
    }),
  ).toEqual({ kind: 'remove' });

  // 3. End-to-end owner test: update_steps live + survive restart/resume via transcript.jsonl
  const f = antigravityFixture();
  const original = readFileSync(f.binPath, 'utf8');
  const patched = original.replace(
    `    if (text.includes('HOLD_FOR_CANCEL')) {`,
    `    if (text.includes('RUN_PLAN')) {
      const steps = [
        { title: 'Step one', status: 'done' },
        { title: 'Step two', status: 'in_progress' },
        { title: 'Step three', status: 'skipped' },
      ];
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'plan-call-1',
            name: 'update_steps',
            title: 'update_steps',
            rawInput: { steps },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'plan-call-1',
            status: 'completed',
            rawOutput: { ok: true },
          },
        },
      });
      writeTranscript({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T02:05:00.000Z',
        tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify(steps) } }],
      });
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
  );
  writeFileSync(f.binPath, patched, 'utf8');
  chmodSync(f.binPath, 0o755);

  const errors: unknown[] = [];
  const owner1 = new AntigravityOwner(f.m, f.session, async (err) => {
    errors.push(err);
  });
  let admitted = f.session;
  try {
    await owner1.open();
    admitted = owner1.identity;
    await appendSession(f.m, admitted);

    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turnId,
      nativeId: turnId,
      text: 'RUN_PLAN',
      phase: 'queued',
    });
    await owner1.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (
        snap?.turn?.id === turnId &&
        snap.turn.status === 'completed' &&
        snap.state === 'idle'
      )
        break;
      await Bun.sleep(25);
    }

    const liveSnap = readControlNative(f.m, managedPeer(f.m.rcPrefix, admitted), null);
    expect(liveSnap.plan?.steps).toEqual([
      { title: 'Step one', status: 'completed' },
      { title: 'Step two', status: 'in_progress' },
      { title: 'Step three', status: 'skipped' },
    ]);
    await owner1.close();

    // Restart/resume a brand-new owner and confirm plan is restored from transcript.jsonl!
    const transcriptPath = antigravityChildTranscriptPath(f.dataDir, PARENT_ID);
    expect(restoreAntigravityPlanFromTranscript(transcriptPath)?.steps).toHaveLength(3);
    const owner2 = new AntigravityOwner(f.m, admitted, async (err) => {
      errors.push(err);
    });
    try {
      await owner2.open();
      const resumed = readControlNative(
        f.m,
        managedPeer(f.m.rcPrefix, owner2.identity),
        null,
      );
      expect(resumed.plan?.steps).toEqual([
        { title: 'Step one', status: 'completed' },
        { title: 'Step two', status: 'in_progress' },
        { title: 'Step three', status: 'skipped' },
      ]);
      expect(resumed.driverCapabilities?.subagents).toEqual({
        observe: true,
        transcript: true,
        directInput: false,
      });
    } finally {
      await owner2.close();
    }
    expect(errors).toEqual([]);
  } finally {
    await owner1.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('subscribeControlNative detects plan and subagent updates without changing content sequence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-watch-plan-'));
  const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
  const gen = crypto.randomUUID();
  const s = makeSession({
    name: 'agy-watch',
    agent: 'antigravity',
    runtime: 'native',
    registrationGeneration: gen,
    nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.18' },
  });
  await appendSession(m, s);
  const writer = new ManagedRuntimeStatusWriter(m, s);
  const baseNow = Date.now();
  const baseAt = new Date(baseNow).toISOString();
  const baseExp = new Date(baseNow + 5_000).toISOString();
  const baseSnap = {
    protocol: 1 as const,
    provider: 'antigravity' as const,
    machine: m.rcPrefix,
    session: s.name,
    threadId: s.uuid,
    generation: gen,
    registrationGeneration: gen,
    nativeSession: s.nativeSession,
    nativeSelection: null,
    permissionMode: 'default' as const,
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: '1.5.18',
    connected: true,
    state: 'idle' as const,
    reason: null,
    observedAt: baseAt,
    expiresAt: baseExp,
    turn: null,
    events: [],
    nativeSequence: 0,
    nativeItems: [],
    pendingRequests: [],
  };
  await writer.write(baseSnap);
  const producer = new ContentProducer(m, s, gen);
  producer.publish();
  await producer.writer.flush();

  const abort = new AbortController();
  const iter = subscribeControlNative(m, managedPeer(m.rcPrefix, s), null, abort.signal)[
    Symbol.asyncIterator
  ]();
  try {
    const first = await iter.next();
    expect(first.value?.plan).toBeUndefined();

    // Update ONLY plan & subagents (keeping observedAt/expiresAt identical to prove stamp detects them directly!)
    await writer.write({
      ...baseSnap,
      plan: { steps: [{ title: 'Ship order 5', status: 'in_progress' }] },
      subagents: [
        {
          conversationId: CHILD_A,
          parentSessionId: PARENT_ID,
          role: 'Worker A',
          typeName: 'self',
          agentName: 'research',
          state: 'working',
          stepCount: 4,
          nestingDepth: 1,
          directInput: false,
        },
      ],
    });
    const next = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('watchNative did not emit plan/subagents update')),
          10_000,
        ),
      ),
    ]);
    expect(next.value?.sequence).toBe(first.value?.sequence);
    expect(next.value?.plan?.steps).toEqual([
      { title: 'Ship order 5', status: 'in_progress' },
    ]);
    expect(next.value?.subagents).toHaveLength(1);
    expect(next.value?.subagents?.[0]?.directInput).toBe(false);
  } finally {
    abort.abort();
    await iter.return?.();
    await producer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WAL-safe read-only conversation_summaries.db reader sees uncheckpointed -wal rows and merges invoke_subagent metadata', () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-wal-'));
  const dataDir = join(root, 'agy-data');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = antigravitySummariesDbPath(dataDir);

  // Open a real WAL writer and disable autocheckpointing so newly inserted rows live ONLY in -wal!
  const writer = new Database(dbPath);
  try {
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    createSummariesTable(writer);
    // Checkpoint the empty schema once so the main .db file has 0 rows.
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');

    // Insert rows into active WAL WITHOUT checkpointing!
    const insert = writer.query(`
      INSERT INTO conversation_summaries (
        conversation_id, parent_conversation_id, nesting_depth, agent_name,
        status, not_fully_idle, killed, step_count, last_modified_time
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    `);
    insert.run(
      CHILD_A,
      PARENT_ID,
      1,
      'research',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      12,
      '2026-11-28T03:00:00Z',
    );
    insert.run(
      CHILD_B,
      PARENT_ID,
      1,
      'self',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      1,
      7,
      '2026-11-28T02:50:00Z',
    );
    insert.run(
      GRANDCHILD,
      CHILD_A,
      2,
      'research',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      3,
      '2026-11-28T02:55:00Z',
    );
    insert.run(
      UNRELATED,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      1,
      'research',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      99,
      '2026-11-28T03:01:00Z',
    );

    // Confirm the WAL file actually holds uncommitted-to-main-db frames!
    const walPath = `${dbPath}-wal`;
    expect(readFileSync(walPath).byteLength).toBeGreaterThan(0);

    // Our read-only WAL reader MUST see all 3 descendants (and NEVER the unrelated row!)
    const rows = querySubagentsFromDb(dbPath, PARENT_ID);
    expect(rows.map((r) => r.conversationId)).toEqual([CHILD_A, GRANDCHILD, CHILD_B]);
    expect(rows.find((r) => r.conversationId === CHILD_A)?.state).toBe('working');
    expect(rows.find((r) => r.conversationId === CHILD_B)?.state).toBe('killed');
    expect(rows.find((r) => r.conversationId === GRANDCHILD)?.state).toBe('idle');

    // Write parent transcript with invoke_subagent role/typeName and confirm discovery merges them.
    const parentTranscript = antigravityChildTranscriptPath(dataDir, PARENT_ID);
    mkdirSync(join(dataDir, 'brain', PARENT_ID, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(
      parentTranscript,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-28T02:40:00Z',
          tool_calls: [
            {
              name: 'invoke_subagent',
              args: {
                Role: '"Codebase Researcher"',
                TypeName: '"research"',
                Prompt: '"Find bugs"',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-28T02:40:02Z',
          content: `Created the following subagent:\n{"conversationId":"${CHILD_A}"}`,
        }),
      ].join('\n'),
    );

    const invoked = extractSubagentInvocationsFromTranscript(parentTranscript);
    const merged = discoverAntigravitySubagents(dataDir, PARENT_ID, invoked);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toEqual({
      conversationId: CHILD_A,
      parentSessionId: PARENT_ID,
      role: 'Codebase Researcher',
      typeName: 'research',
      agentName: 'research',
      state: 'working',
      stepCount: 12,
      nestingDepth: 1,
      directInput: false,
      context: null,
      activeStep: null,
      updatedAt: '2026-11-28T03:00:00.000Z',
    });
    expect(merged.every((item) => item.directInput === false)).toBe(true);
    expect(
      runtimeCapabilities({ agent: 'antigravity', runtime: 'native' }).subagents,
    ).toEqual({
      observe: true,
      transcript: true,
      directInput: false,
    });
  } finally {
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('transcript.read({ agent }) reads confirmed descendants, refuses unrelated UUIDs on disk, and preserves Claude hex guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-subagent-sec-'));
  const dataDir = join(root, 'agy-data');
  const stateDir = join(root, 'state');
  const projectsDir = join(root, 'claude-projects');
  const workDir = join(root, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const dbPath = antigravitySummariesDbPath(dataDir);
  const db = new Database(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    createSummariesTable(db);
    const insert = db.query(`
      INSERT INTO conversation_summaries (
        conversation_id, parent_conversation_id, nesting_depth, agent_name,
        status, not_fully_idle, killed, step_count, last_modified_time
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    `);
    insert.run(
      CHILD_A,
      PARENT_ID,
      1,
      'self',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      5,
      '2026-11-28T03:00:00Z',
    );
    insert.run(
      GRANDCHILD,
      CHILD_A,
      2,
      'self',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      2,
      '2026-11-28T03:01:00Z',
    );
    insert.run(
      UNRELATED,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      1,
      'self',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      9,
      '2026-11-28T03:02:00Z',
    );
  } finally {
    db.close();
  }

  const writeAgyTranscript = (convId: string, lines: unknown[]) => {
    const file = antigravityChildTranscriptPath(dataDir, convId);
    mkdirSync(join(dataDir, 'brain', convId, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  };

  writeAgyTranscript(CHILD_A, [
    {
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-28T03:00:00Z',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=${PARENT_ID} content=Child A task\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-28T03:00:01Z',
      content: 'Child A completed work',
    },
  ]);
  writeAgyTranscript(GRANDCHILD, [
    {
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-28T03:01:00Z',
      content: 'Grandchild report',
    },
  ]);
  // Unrelated conversation EXISTS on disk right beside parent & children!
  writeAgyTranscript(UNRELATED, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-28T03:02:00Z',
      content: 'UNRELATED_PRIVATE_CONVERSATION',
    },
  ]);

  const m = makeMachine({
    stateDir,
    projectsDir,
    antigravityDataDir: dataDir,
    rcPrefix: 'host-a',
  });
  const agySession = makeSession({
    name: 'agy-parent',
    dir: workDir,
    agent: 'antigravity',
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.18' },
  });
  await appendSession(m, agySession);
  const agyTarget = managedPeer(m.rcPrefix, agySession);

  try {
    // 1. Positive controls: confirmed child and grandchild transcripts are readable
    const childRead = await readControlTranscript(
      m,
      ControlTranscriptReadSchema.parse({ target: agyTarget, agent: CHILD_A }),
    );
    expect(childRead.source.available).toBe(true);
    expect(childRead.messages.some((msg) => msg.text?.includes('Child A task'))).toBe(
      true,
    );
    expect(childRead.messages.some((msg) => msg.text === 'Child A completed work')).toBe(
      true,
    );

    const grandchildRead = await readControlTranscript(
      m,
      ControlTranscriptReadSchema.parse({ target: agyTarget, agent: GRANDCHILD }),
    );
    expect(grandchildRead.source.available).toBe(true);
    expect(grandchildRead.messages[0]?.text).toBe('Grandchild report');

    // 2. SECURITY NEGATIVE CONTROL: unrelated UUID on disk MUST be refused by control plane and window reader!
    await expect(
      readControlTranscript(
        m,
        ControlTranscriptReadSchema.parse({ target: agyTarget, agent: UNRELATED }),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const directUnrelated = await readTranscriptWindow(m, agySession, {
      tail: 20,
      agent: UNRELATED,
    });
    expect(directUnrelated.available).toBe(false);
    expect(directUnrelated.messages).toEqual([]);
    expect(JSON.stringify(directUnrelated)).not.toContain(
      'UNRELATED_PRIVATE_CONVERSATION',
    );

    // Self-aliasing parent UUID as its own child is also refused.
    expect(resolveAntigravitySubagentTranscript(m, agySession, PARENT_ID)).toMatchObject({
      ok: false,
      reason: 'not-descendant',
    });

    // 3. Schema regex validation + Claude strict hex preservation
    expect(
      ControlTranscriptReadSchema.safeParse({ target: agyTarget, agent: CHILD_A })
        .success,
    ).toBe(true);
    expect(
      ControlTranscriptReadSchema.safeParse({ target: agyTarget, agent: 'deadbeef01' })
        .success,
    ).toBe(true);
    expect(
      ControlTranscriptReadSchema.safeParse({ target: agyTarget, agent: '../etc/passwd' })
        .success,
    ).toBe(false);
    expect(
      ControlTranscriptReadSchema.safeParse({
        target: agyTarget,
        agent: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
      }).success,
    ).toBe(false);

    // Claude native session STILL refuses UUIDs (hex-only preserved in subagent.ts)!
    const claudeId = '55555555-5555-4555-8555-555555555555';
    const claudeDir = join(projectsDir, encodeDir(workDir));
    mkdirSync(join(claudeDir, claudeId, 'subagents'), { recursive: true });
    writeFileSync(join(claudeDir, `${claudeId}.jsonl`), '');
    writeFileSync(join(claudeDir, claudeId, 'subagents', `agent-${CHILD_A}.jsonl`), '');
    const claudeSession = makeSession({
      name: 'claude-parent',
      dir: workDir,
      uuid: claudeId,
      agent: 'claude',
      runtime: 'native',
      registrationGeneration: crypto.randomUUID(),
      nativeSession: { runtime: 'claude', id: claudeId, version: '2.0.0' },
    });
    expect(subagentFile(join(claudeDir, `${claudeId}.jsonl`), CHILD_A)).toBeNull();
    const claudeUuidRead = await readTranscriptWindow(m, claudeSession, {
      tail: 20,
      agent: CHILD_A,
    });
    expect(claudeUuidRead.available).toBe(false);
    expect(claudeUuidRead.error).toContain('agent id is not one this runtime issues');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('controlNativeStreamFrame sheds oversized plan and subagents cleanly instead of throwing unrepresentable', () => {
  const now = new Date().toISOString();
  const maxPlan = {
    steps: Array.from({ length: 32 }, (_, i) => ({
      title: `Step ${i}: ${'"\\'.repeat(120)}`,
      status: 'in_progress' as const,
    })),
    updatedAt: now,
  };
  const maxSubagents = Array.from({ length: 32 }, (_, i) => ({
    conversationId: `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`,
    parentSessionId: PARENT_ID,
    role: `Worker ${i} ${'"\\'.repeat(100)}`,
    typeName: `type-${'t'.repeat(110)}`,
    agentName: `agent-${'a'.repeat(110)}`,
    state: 'working' as const,
    stepCount: i + 1,
    nestingDepth: 1,
    directInput: false as const,
  }));
  const snapshot = {
    protocol: 1 as const,
    target: {
      kind: 'managed' as const,
      source: 'stitchmux' as const,
      machine: 'host-a',
      agent: 'antigravity' as const,
      session: 'agy-large',
      threadId: PARENT_ID,
    },
    registrationGeneration: PARENT_ID,
    generation: PARENT_ID,
    nativeId: PARENT_ID,
    sequence: 1,
    reset: 'initial' as const,
    observedAt: now,
    expiresAt: now,
    status: 'live' as const,
    baseline: [],
    records: [],
    pending: [],
    omittedRecords: 0,
    omittedPending: 0,
    selection: null,
    nativeSelection: null,
    plan: maxPlan,
    subagents: maxSubagents,
  };
  // Verify the raw snapshot actually exceeds the 32 KiB wire chunk ceiling before shedding.
  expect(new TextEncoder().encode(JSON.stringify(snapshot)).byteLength).toBeGreaterThan(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );
  // Shedding keeps the frame strictly inside BOTH 32 KiB chunk and 64 KiB line ceilings!
  const frame = controlNativeStreamFrame(snapshot);
  expect(new TextEncoder().encode(frame.data).byteLength).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );
  expect(controlNativeStreamFrameBytes(frame)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  );
  const parsed = z
    .looseObject({
      subagents: z.array(z.unknown()).optional(),
      plan: z.looseObject({ steps: z.array(z.unknown()) }).optional(),
    })
    .parse(JSON.parse(frame.data));
  expect((parsed.subagents ?? []).length).toBeLessThan(32);
});

test('AntigravityOwner marks assistant items complete on turn-end and resolves live subagent role/typeName when ACP omits rawOutput', async () => {
  const f = antigravityFixture();
  const dbPath = antigravitySummariesDbPath(f.dataDir);
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  createSummariesTable(db);
  db.close();

  const original = readFileSync(f.binPath, 'utf8');
  const patched = original.replace(
    `    if (text.includes('HOLD_FOR_CANCEL')) {`,
    `    if (text.includes('RUN_SUBAGENT_LIVE')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Step 1 preface.' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sub-call-1',
            name: 'invoke_subagent',
            title: 'Run invoke_subagent',
            rawInput: { Role: 'README Inspector', TypeName: 'research', Prompt: 'Inspect README' },
          },
        },
      });
      // Mirrors live Antigravity ACP 1.5.19: completed tool_call_update omits rawOutput/content,
      // while SQLite conversation_summaries and transcript.jsonl carry the spawned conversationId.
      const { Database } = await import('bun:sqlite');
      const liveDb = new Database(join(dataDir, 'conversation_summaries.db'));
      liveDb.query(\`
        INSERT INTO conversation_summaries (
          conversation_id, parent_conversation_id, nesting_depth, agent_name,
          status, not_fully_idle, killed, step_count, last_modified_time
        ) VALUES (?1, ?2, 1, 'research', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 6, '2026-11-29T06:45:00Z')
      \`).run('${CHILD_A}', state.sessionId);
      liveDb.close();
      writeTranscript({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T06:44:49Z',
        tool_calls: [
          { name: 'update_steps', args: { steps: '[{"title":"Inspect","status":"in_progress"}]' } },
          {
            name: 'invoke_subagent',
            args: {
              Role: '"README Inspector"',
              TypeName: '"research"',
              Prompt: '"Inspect README"',
            },
          },
        ],
      });
      writeTranscript({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-29T06:44:54Z',
        content: 'OK',
      });
      writeTranscript({
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-29T06:44:55Z',
        content: 'Created the following subagent:\\n{"conversationId":"${CHILD_A}"}',
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'sub-call-1',
            status: 'completed',
          },
        },
      });
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
  );
  writeFileSync(f.binPath, patched, 'utf8');
  chmodSync(f.binPath, 0o755);

  const errors: unknown[] = [];
  const owner = new AntigravityOwner(f.m, f.session, async (err) => {
    errors.push(err);
  });
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);

    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turnId,
      nativeId: turnId,
      text: 'RUN_SUBAGENT_LIVE',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (
        snap?.turn?.id === turnId &&
        snap.turn.status === 'completed' &&
        snap.state === 'idle'
      ) {
        break;
      }
      await Bun.sleep(25);
    }

    const native = readControlNative(f.m, managedPeer(f.m.rcPrefix, admitted), null);
    const assistants = native.baseline.filter(
      (item) => item.kind === 'assistant' && item.turnId === turnId,
    );
    expect(assistants.length).toBe(2);
    for (const item of assistants) {
      expect(item.complete).toBe(true);
      expect(item.prefixKnown).toBe(true);
      expect(item.omittedBytes).toBe(0);
    }
    expect(native.subagents).toEqual([
      {
        conversationId: CHILD_A,
        parentSessionId: PARENT_ID,
        role: 'README Inspector',
        typeName: 'research',
        agentName: 'research',
        state: 'idle',
        stepCount: 6,
        nestingDepth: 1,
        directInput: false,
        context: null,
        activeStep: null,
        updatedAt: expect.any(String),
      },
    ]);

    // Late transcript flush case: child row appears in DB before transcript.jsonl catches up,
    // and an uninvoked grandchild row stays honestly null without inventing role/typeName.
    const lateDb = new Database(dbPath);
    lateDb
      .query(
        `INSERT INTO conversation_summaries (
          conversation_id, parent_conversation_id, nesting_depth, agent_name,
          status, not_fully_idle, killed, step_count, last_modified_time
        ) VALUES (?1, ?2, 1, 'self', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 2, '2026-11-29T06:46:00Z')`,
      )
      .run(CHILD_B, PARENT_ID);
    lateDb
      .query(
        `INSERT INTO conversation_summaries (
          conversation_id, parent_conversation_id, nesting_depth, agent_name,
          status, not_fully_idle, killed, step_count, last_modified_time
        ) VALUES (?1, ?2, 2, 'research', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 1, '2026-11-29T06:46:01Z')`,
      )
      .run(GRANDCHILD, CHILD_B);
    lateDb.close();

    await owner.tick();
    const beforeFlush = readControlNative(f.m, managedPeer(f.m.rcPrefix, admitted), null);
    expect(
      beforeFlush.subagents?.find((s) => s.conversationId === CHILD_B)?.role,
    ).toBeNull();

    // Now transcript.jsonl flushes CHILD_B's invocation (with out-of-order GENERIC lacking tool_call_id).
    const transcriptPath = antigravityChildTranscriptPath(f.dataDir, PARENT_ID);
    const prevTranscript = readFileSync(transcriptPath, 'utf8');
    writeFileSync(
      transcriptPath,
      `${prevTranscript}${JSON.stringify({
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T06:45:55Z',
        tool_calls: [
          { name: 'read_file', args: { Path: '"a.txt"' } },
          {
            name: 'invoke_subagent',
            args: { Role: '"Late Worker"', TypeName: '"self"' },
          },
        ],
      })}\n${JSON.stringify({
        step_index: 10,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-29T06:45:56Z',
        content: `Created the following subagent:\n{"conversationId":"${CHILD_B}"}`,
      })}\n`,
    );

    await owner.tick();
    const afterFlush = readControlNative(f.m, managedPeer(f.m.rcPrefix, admitted), null);
    expect(afterFlush.subagents?.find((s) => s.conversationId === CHILD_B)).toMatchObject(
      {
        role: 'Late Worker',
        typeName: 'self',
        agentName: 'self',
      },
    );
    expect(
      afterFlush.subagents?.find((s) => s.conversationId === GRANDCHILD),
    ).toMatchObject({
      role: null,
      typeName: null,
      agentName: 'research',
    });
    expect(errors).toEqual([]);
  } finally {
    await owner.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});
