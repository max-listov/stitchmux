import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEngineTurn, ExecutorDelta } from 'stitchkit/agent-executor';
import type {
  AcpDriver,
  AcpDriverConfig,
  AcpSession,
} from 'stitchkit/agent-executor/acp';
import {
  buildAcpPendingRequest,
  buildAntigravityDriverConfig,
  extractAcpToolMeta,
} from '../src/agent/antigravity/acpMeta.ts';
import { applyAntigravityResponse } from '../src/agent/antigravity/mailboxes.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { AntigravityPromptWatchdog } from '../src/agent/antigravity/promptWatchdog.ts';
import {
  antigravitySummariesDbPath,
  querySubagentStatesById,
  subagentDbStamp,
  summariesDbPresence,
  withReadOnlySummariesDb,
} from '../src/agent/antigravity/subagentDb.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { extractToolSummary } from '../src/content/toolPayload.ts';
import { readControlNative, subscribeControlNative } from '../src/control/nativeFeed.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlRowSchema } from '../src/control/schema/core.ts';
import { ControlNativeSnapshotSchema } from '../src/control/schema/native.ts';
import {
  NativeStartupPhaseSchema,
  NativeStopStateSchema,
  NativeThreadDispositionSchema,
  NativeUsageLimitSchema,
} from '../src/control/schema/public.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { writeRuntimeInterrupt } from '../src/runtime/interrupt.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import {
  nativeResponseFingerprint,
  nativeResponseRefusal,
  readNativeReceipt,
  writeNativeCommand,
} from '../src/runtime/response.ts';
import {
  ManagedRuntimeStatusWriter,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { validateRuntimeLiveness } from '../src/runtime/statusFile.ts';
import { appendSession } from '../src/session/registry.ts';
import type { Session } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { publishLiveSnapshot } from './helpers/antigravityAdoptApiFixture.ts';
import { instance, standIn } from './helpers/present.ts';

function createConversationStepsDb(
  dataDir: string,
  sessionId: string,
  rows: ReadonlyArray<{
    idx: number;
    stepType: number;
    status: number | null;
    payload: string;
  }>,
): void {
  const dir = join(dataDir, 'conversations');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, `${sessionId}.db`);
  const db = new Database(dbPath, { create: true });
  try {
    db.run(
      'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload TEXT)',
    );
    const insert = db.query(
      'INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?1, ?2, ?3, ?4)',
    );
    for (const row of rows) {
      insert.run(row.idx, row.stepType, row.status, row.payload);
    }
  } finally {
    db.close();
  }
}

class DeltaQueue implements AsyncIterable<ExecutorDelta> {
  private items: ExecutorDelta[] = [];
  private waiters: Array<{
    resolve: (result: IteratorResult<ExecutorDelta>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private ended = false;
  private failure: unknown = null;

  push(delta: ExecutorDelta): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: delta, done: false });
    else this.items.push(delta);
  }

  finish(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.resolve({ value: undefined, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.reject(error);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<ExecutorDelta> {
    return {
      next: () => {
        if (this.items.length > 0) {
          const value = this.items.shift();
          if (value !== undefined) return Promise.resolve({ value, done: false });
        }
        if (this.failure !== null) {
          const err = this.failure;
          this.failure = null;
          return Promise.reject(err);
        }
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
    };
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

test('interaction_* questions, optionId/label matching, allow_always acceptForSession, security warning, and swarm meta', async () => {
  const interactionDelta: Extract<ExecutorDelta, { type: 'request' }> = {
    type: 'request',
    turnId: 'turn-1',
    itemId: 'interaction_42',
    callId: 'interaction_42',
    interactionId: 'req-interaction-1',
    kind: 'approval',
    toolName: 'ask_question',
    prompt: 'Select deployment target',
    input: {
      options: [
        { optionId: 'opt-staging', kind: 'allow_once', name: 'Deploy' },
        { optionId: 'opt-prod', kind: 'allow_once', name: 'Deploy' },
      ],
    },
    raw: { source: 'acp', type: 'session/request_permission' },
  };

  const pendingQuestion = buildAcpPendingRequest(interactionDelta);
  expect(pendingQuestion.kind).toBe('input');
  expect(pendingQuestion.approvalKind).toBeNull();
  expect(pendingQuestion.decisions).toEqual([]);
  expect(pendingQuestion.questions).toHaveLength(1);
  expect(pendingQuestion.questions[0]?.id).toBe('answer');
  expect(pendingQuestion.questions[0]?.question).toBe('Select deployment target');
  expect(pendingQuestion.questions[0]?.options).toEqual([
    { label: 'Deploy (opt-staging)', description: 'allow_once', value: 'opt-staging' },
    { label: 'Deploy (opt-prod)', description: 'allow_once', value: 'opt-prod' },
  ]);

  const generation = crypto.randomUUID();
  const makeInputCmd = (answers: Record<string, string[]>) => ({
    operationId: crypto.randomUUID(),
    generation,
    requestId: pendingQuestion.requestId,
    fingerprint: '0'.repeat(64),
    kind: 'input' as const,
    decision: null,
    answers,
  });

  // Positive controls: accept either optionId (`value`) or deduplicated `label`.
  expect(
    nativeResponseRefusal(
      makeInputCmd({ answer: ['opt-staging'] }),
      pendingQuestion,
      generation,
    ),
  ).toBeNull();
  expect(
    nativeResponseRefusal(
      makeInputCmd({ answer: ['Deploy (opt-prod)'] }),
      pendingQuestion,
      generation,
    ),
  ).toBeNull();
  // Negative controls: reject unknown option and multiple selections.
  expect(
    nativeResponseRefusal(
      makeInputCmd({ answer: ['unknown-opt'] }),
      pendingQuestion,
      generation,
    ),
  ).toBe('answer-is-not-available');
  expect(
    nativeResponseRefusal(
      makeInputCmd({ answer: ['opt-staging', 'opt-prod'] }),
      pendingQuestion,
      generation,
    ),
  ).toBe('answer-is-not-available');

  // Regular approval with allow_always + agy.security.warning (secret-scrubbed and clipped <= 512 chars).
  const secretSuffix = 'x'.repeat(600);
  const approvalWithAlways = buildAcpPendingRequest({
    type: 'request',
    turnId: 'turn-1',
    itemId: 'call-exec-1',
    callId: 'call-exec-1',
    interactionId: 'req-approval-1',
    kind: 'approval',
    toolName: 'run_command',
    prompt: 'Run shell script',
    input: {
      options: [
        {
          optionId: 'allow-once',
          kind: 'allow_once',
          name: 'Allow once',
          _meta: {
            'agy.security.warning': {
              title: 'Elevated command',
              message: `Runs with Bearer sk-ant-secret-token-1234567890 ${secretSuffix}`,
            },
          },
        },
        { optionId: 'allow-session', kind: 'allow_always', name: 'Allow for session' },
        { optionId: 'deny-once', kind: 'reject_once', name: 'Deny' },
      ],
    },
    raw: { source: 'acp', type: 'session/request_permission' },
  });
  expect(approvalWithAlways.kind).toBe('approval');
  expect(approvalWithAlways.approvalKind).toBe('tool');
  expect(approvalWithAlways.decisions).toEqual(['accept', 'acceptForSession', 'decline']);
  expect(approvalWithAlways.warning).toBeDefined();
  expect(approvalWithAlways.warning).toContain('Elevated command:');
  expect(approvalWithAlways.warning).not.toContain('sk-ant-secret-token-1234567890');
  expect(approvalWithAlways.warning).toContain('[REDACTED]');
  expect((approvalWithAlways.warning ?? '').length).toBeLessThanOrEqual(512);

  // Negative control: approval without allow_always omits acceptForSession.
  const approvalOnceOnly = buildAcpPendingRequest({
    type: 'request',
    turnId: 'turn-1',
    itemId: 'call-exec-2',
    callId: 'call-exec-2',
    interactionId: 'req-approval-2',
    kind: 'approval',
    toolName: 'write_file',
    prompt: 'Write file',
    input: {
      options: [
        { optionId: 'allow-once', kind: 'allow_once' },
        { optionId: 'deny-once', kind: 'reject_once' },
      ],
    },
    raw: { source: 'acp', type: 'session/request_permission' },
  });
  expect(approvalOnceOnly.decisions).toEqual(['accept', 'decline']);
  expect(approvalOnceOnly.warning).toBeUndefined();

  // Mailbox submission tests: interaction_* label -> { kind: 'input', value: { optionId } },
  // acceptForSession -> { kind: 'approve', scope: 'session' }.
  const f = antigravityFixture();
  try {
    const session: Session & { nativeSession: NonNullable<Session['nativeSession']> } = {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity',
        id: crypto.randomUUID(),
        version: '1.5.18',
      },
    };
    const content = new ContentBuffer(f.m, session, generation);
    const projection = new AntigravityProjection(f.m, session, content, generation);
    projection.ready();
    projection.startTurn('turn-1', new Date().toISOString());
    projection.applyDelta(interactionDelta);

    const replies: Array<{ interactionId: string; reply: unknown }> = [];
    const fakeAcpSession = standIn<AcpSession>({
      respond: async (interactionId: string, reply: unknown) => {
        replies.push({ interactionId, reply });
      },
    });

    const ctx = {
      m: f.m,
      session,
      generation,
      acpSession: fakeAcpSession,
      activeTurn: () => null, // verifies post-settle/external support via acpSession.respond
      projection,
      resolvedFiles: new Map<string, Uint8Array>(),
      syncConfigState: async () => undefined,
      publishNow: async () => undefined,
      report: async () => undefined,
    };

    const inputOp = crypto.randomUUID();
    await writeNativeCommand(f.m, session.name, {
      operationId: inputOp,
      generation,
      requestId: 'req-interaction-1',
      fingerprint: nativeResponseFingerprint({
        generation,
        requestId: 'req-interaction-1',
        kind: 'input',
        decision: null,
        answers: { answer: ['Deploy (opt-prod)'] },
      }),
      kind: 'input',
      decision: null,
      answers: { answer: ['Deploy (opt-prod)'] },
    });
    await applyAntigravityResponse(ctx);
    expect(readNativeReceipt(f.m, session.name)?.outcome).toBe('submitted');
    expect(replies[0]).toEqual({
      interactionId: 'req-interaction-1',
      reply: { kind: 'input', value: { optionId: 'opt-prod' } },
    });

    // Now test acceptForSession -> { kind: 'approve', scope: 'session' }.
    projection.applyDelta({
      type: 'request',
      turnId: 'turn-1',
      itemId: 'call-exec-1',
      callId: 'call-exec-1',
      interactionId: 'req-approval-1',
      kind: 'approval',
      toolName: 'run_command',
      prompt: 'Run shell script',
      input: {
        options: [
          { optionId: 'allow-once', kind: 'allow_once' },
          { optionId: 'allow-session', kind: 'allow_always' },
          { optionId: 'deny-once', kind: 'reject_once' },
        ],
      },
      raw: { source: 'acp', type: 'session/request_permission' },
    });
    const approveSessionOp = crypto.randomUUID();
    await writeNativeCommand(f.m, session.name, {
      operationId: approveSessionOp,
      generation,
      requestId: 'req-approval-1',
      fingerprint: nativeResponseFingerprint({
        generation,
        requestId: 'req-approval-1',
        kind: 'approval',
        decision: 'acceptForSession',
        answers: null,
      }),
      kind: 'approval',
      decision: 'acceptForSession',
      answers: null,
    });
    await applyAntigravityResponse(ctx);
    expect(readNativeReceipt(f.m, session.name)?.outcome).toBe('submitted');
    expect(replies[1]).toEqual({
      interactionId: 'req-approval-1',
      reply: { kind: 'approve', scope: 'session' },
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }

  // Swarm metadata extraction + tool payload summaries for swarm tools.
  const swarmMeta = extractAcpToolMeta({
    schemaVersion: 1,
    provider: 'acp',
    data: {
      title: 'post_message',
      _meta: { antigravity: { swarm: { member: 'worker-1', board: 'main' } } },
    },
  });
  expect(swarmMeta?.swarm).toEqual({ member: 'worker-1', board: 'main' });
  expect(
    extractToolSummary('post_message', { to: 'worker-1', body: 'sync schema' }),
  ).toBe('→ worker-1: sync schema');
  expect(extractToolSummary('read_board', { channel: 'updates' })).toBe('updates');
  expect(
    extractToolSummary('swarm_wait', { member: 'worker-1', timeoutSeconds: 30 }),
  ).toBe('worker-1 (30s)');
});

test('AntigravityProjection propagates numeric exitCode and failed outcome on run_command results and backfills', () => {
  const f = antigravityFixture();
  try {
    const generation = crypto.randomUUID();
    const session: Session & { nativeSession: NonNullable<Session['nativeSession']> } = {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity',
        id: crypto.randomUUID(),
        version: '1.5.18',
      },
    };
    const content = new ContentBuffer(f.m, session, generation);
    const projection = new AntigravityProjection(f.m, session, content, generation);
    projection.ready();
    projection.startTurn('turn-exit', new Date().toISOString());

    // Non-zero structured exitCode promotes outcome to 'failed' with exitCode: 2.
    projection.applyDelta({
      type: 'tool-call',
      turnId: 'turn-exit',
      itemId: 'tc-1',
      callId: 'call-fail',
      toolName: 'run_command',
      input: { CommandLine: 'false' },
      raw: { source: 'acp', type: 'tool_call' },
    });
    projection.applyDelta({
      type: 'tool-result',
      turnId: 'turn-exit',
      itemId: 'tr-1',
      callId: 'call-fail',
      toolName: 'run_command',
      outcome: 'success',
      output: { exitCode: 2, output: 'failed with 2' },
      raw: { source: 'acp', type: 'tool_call_update' },
    });

    // Zero exitCode stays 'succeeded' with exitCode: 0.
    projection.applyDelta({
      type: 'tool-call',
      turnId: 'turn-exit',
      itemId: 'tc-2',
      callId: 'call-ok',
      toolName: 'run_command',
      input: { CommandLine: 'true' },
      raw: { source: 'acp', type: 'tool_call' },
    });
    projection.applyDelta({
      type: 'tool-result',
      turnId: 'turn-exit',
      itemId: 'tr-2',
      callId: 'call-ok',
      toolName: 'run_command',
      outcome: 'success',
      output: 'Created At: 2026-12-10T00:00:00Z\nCommand exited with code 0.\nall good',
      raw: { source: 'acp', type: 'tool_call_update' },
    });

    // Negative control: unanchored stdout mentioning an exit code stays succeeded with exitCode: null.
    projection.applyDelta({
      type: 'tool-call',
      turnId: 'turn-exit',
      itemId: 'tc-3',
      callId: 'call-spoof',
      toolName: 'run_command',
      input: { CommandLine: 'echo "Command exited with code 1."' },
      raw: { source: 'acp', type: 'tool_call' },
    });
    projection.applyDelta({
      type: 'tool-result',
      turnId: 'turn-exit',
      itemId: 'tr-3',
      callId: 'call-spoof',
      toolName: 'run_command',
      outcome: 'success',
      output: 'first line\nCommand exited with code 1.\n',
      raw: { source: 'acp', type: 'tool_call_update' },
    });

    // Backfilled non-zero command output promotes outcome to 'failed' and sets exitCode: 127.
    projection.applyDelta({
      type: 'tool-call',
      turnId: 'turn-exit',
      itemId: 'tc-4',
      callId: 'call-backfill',
      toolName: 'run_command',
      input: { CommandLine: 'missing-bin' },
      raw: { source: 'acp', type: 'tool_call' },
    });
    projection.backfillToolOutput({
      turnId: 'turn-exit',
      callId: 'call-backfill',
      toolName: 'run_command',
      outcome: 'succeeded',
      output:
        'Completed At: 2026-12-10T00:00:01Z\nCommand exited with code 127.\nnot found',
    });

    const records = content.snapshot().records;
    const findTool = (callId: string) =>
      records.findLast((r) => r.kind === 'tool' && r.tool?.callId === callId)?.tool;

    expect(findTool('call-fail')).toMatchObject({ outcome: 'failed', exitCode: 2 });
    expect(findTool('call-ok')).toMatchObject({ outcome: 'succeeded', exitCode: 0 });
    expect(findTool('call-spoof')).toMatchObject({
      outcome: 'succeeded',
      exitCode: null,
    });
    expect(findTool('call-backfill')).toMatchObject({ outcome: 'failed', exitCode: 127 });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('pre-admission startupPhase survives status.json validation and projects to ControlRow, with fail-closed negative controls', async () => {
  const f = antigravityFixture();
  try {
    const writer = new ManagedRuntimeStatusWriter(f.m, f.session);
    const now = Date.now();
    const baseSnapshot = {
      protocol: 1 as const,
      provider: 'antigravity' as const,
      machine: f.m.rcPrefix,
      session: f.session.name,
      threadId: f.session.uuid,
      generation: f.session.registrationGeneration ?? crypto.randomUUID(),
      registrationGeneration: f.session.registrationGeneration,
      nativeSelection: null,
      sequence: 0,
      pid: process.pid,
      providerPid: process.pid,
      version: '1.5.18',
      connected: false,
      state: 'unknown' as const,
      reason: 'starting',
      startupPhase: 'initializing' as const,
      observedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
      turn: null,
      events: [],
      nativeSequence: 0,
      nativeItems: [],
      pendingRequests: [],
    };

    await writer.write(baseSnapshot);
    const read = readManagedRuntimeStatus(f.m, f.session, now);
    expect(read.status).toBe('unavailable');
    expect(read.reason).toBe('starting');
    expect(read.snapshot).toBeNull();
    expect(read.retained).toEqual({ account: null, startupPhase: 'initializing' });

    // Negative control 1: connected: true without nativeSession is still identity-mismatch.
    await writer.write({ ...baseSnapshot, connected: true, reason: null });
    expect(readManagedRuntimeStatus(f.m, f.session, now).reason).toBe(
      'identity-mismatch',
    );

    // Negative control 2: connected: false with reason !== 'starting' without nativeSession is still identity-mismatch.
    await writer.write({ ...baseSnapshot, connected: false, reason: 'stopped' });
    expect(readManagedRuntimeStatus(f.m, f.session, now).reason).toBe(
      'identity-mismatch',
    );

    // Negative control 3: dead producer never retains startupPhase.
    await writer.write({ ...baseSnapshot, pid: 999_999, providerPid: 999_999 });
    const deadRead = readManagedRuntimeStatus(f.m, f.session, now);
    expect(deadRead.reason).toBe('producer-stopped');
    expect(deadRead.retained?.startupPhase).toBeUndefined();

    // Resuming registered session carries retained.startupPhase onto ControlRow via ControlPublisher.
    const resumingSession: Session = {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity',
        id: '33333333-3333-4333-8333-333333333333',
        version: '1.5.18',
      },
    };
    await appendSession(f.m, resumingSession);
    const resumingWriter = new ManagedRuntimeStatusWriter(f.m, resumingSession);
    await resumingWriter.write({
      ...baseSnapshot,
      nativeSession: resumingSession.nativeSession,
      startupPhase: 'resuming',
    });
    const publisher = new ControlPublisher(f.m);
    publishLiveSnapshot(f.m, publisher, [resumingSession], 1);
    const row = publisher.read(now).sessions[0];
    expect(row?.startupPhase).toBe('resuming');
    expect(ControlRowSchema.safeParse(row).success).toBe(true);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner wires startupPhase, two-stage stopState, watchPromptOutcome (usageLimit, broken, transient-404), watchdog, and wire feeds', async () => {
  const f = antigravityFixture();
  const sessionId = '22222222-2222-4222-8222-222222222222';
  let owner: AntigravityOwner | undefined;
  try {
    let capturedConfig: AcpDriverConfig | undefined;
    const observedStartupPhasesDuringOpen: Array<string | undefined> = [];
    const steerInputs: string[] = [];
    const queueRef: { current: DeltaQueue | null } = { current: null };
    let closeCalls = 0;

    const fakeDriverFactory = (config: AcpDriverConfig): AcpDriver => {
      capturedConfig = config;
      return {
        engine: 'acp',
        reconcile: 'none',
        approvalEnforcement: 'agent-initiated',
        capabilities: {
          runtimePolicyEnforcement: 'client-boundary',
          sessionApproval: true,
          interruptOnDeny: false,
          updatedToolInput: false,
          structuredInput: true,
          steer: true,
          fork: false,
          revert: false,
          compact: false,
          injectItems: false,
          backgroundWorkOutlivesTurn: true,
          multiThreadPerProcess: false,
          images: true,
          planLimits: 'none',
        },
        info: async () => {
          throw new Error('not used');
        },
        status: async () => {
          throw new Error('not used');
        },
        sessions: async () => [],
        probeCapabilities: async () => {
          throw new Error('not used');
        },
        open: async (openInput) => {
          openInput.onStartupPhase?.('spawning');
          await Bun.sleep(20);
          observedStartupPhasesDuringOpen.push(
            readManagedRuntimeStatus(f.m, f.session).retained?.startupPhase ?? undefined,
          );
          openInput.onStartupPhase?.('initializing');
          await Bun.sleep(20);
          observedStartupPhasesDuringOpen.push(
            readManagedRuntimeStatus(f.m, f.session).retained?.startupPhase ?? undefined,
          );
          const session: AcpSession = {
            nativeThreadId: sessionId,
            providerPid: process.pid,
            approvalEnforcement: 'agent-initiated',
            initialized: {
              protocolVersion: 1,
              agentCapabilities: { promptCapabilities: { image: true } },
            },
            configOptions: [
              {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
              {
                id: 'mode',
                category: 'mode',
                currentValue: 'default',
                options: [{ value: 'default', name: 'Default' }],
              },
            ],
            title: undefined,
            commands: [],
            setConfigOption: async () => [],
            respond: async () => undefined,
            steerTurn: async (steerInput) => {
              const text = steerInput.input
                .filter((p) => p.type === 'text')
                .map((p) => p.text)
                .join(' ');
              steerInputs.push(text);
              return { turnId: 'steered-turn' };
            },
            startTurn: async () => {
              const queue = new DeltaQueue();
              queueRef.current = queue;
              const turn: AgentEngineTurn = {
                deltas: queue,
                interrupt: async () => {
                  // Deliberately do not emit turn-end so two-stage stop escalates to unresponsive.
                },
                respond: async () => undefined,
              };
              return turn;
            },
            close: async () => {
              closeCalls += 1;
              queueRef.current?.finish();
            },
          };
          return session;
        },
      };
    };

    let clockMs = 1_000_000;
    const watchdog = new AntigravityPromptWatchdog({
      inactivityTimeoutMs: 5_000,
      sliceMs: 2_000,
      sleepSlackMs: 500,
      now: () => clockMs,
    });

    owner = new AntigravityOwner(
      f.m,
      f.session,
      async () => undefined,
      fakeDriverFactory,
      50,
      10,
      {
        promptWatchdog: watchdog,
        stopUnresponsiveMs: 40,
      },
    );
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);

    expect(observedStartupPhasesDuringOpen).toEqual(['spawning', 'initializing']);
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.startupPhase).toBe('ready');
    expect(capturedConfig?.stdoutLineFilter).toBeFunction();
    expect(capturedConfig?.watchPromptOutcome).toBeFunction();

    // 1. Two-stage Stop: stopping -> unresponsive + watchNative push + ControlRow projection.
    const peer = managedPeer(f.m.rcPrefix, admitted);
    const abortFeed = new AbortController();
    const seenFrames: Array<{
      stopState?: string | undefined;
      usageLimit?: unknown;
      threadDisposition?: string | undefined;
    }> = [];
    const feedTask = (async () => {
      try {
        for await (const frame of subscribeControlNative(
          f.m,
          peer,
          null,
          abortFeed.signal,
        )) {
          seenFrames.push({
            stopState: frame.stopState,
            usageLimit: frame.usageLimit,
            threadDisposition: frame.threadDisposition,
          });
        }
      } catch {
        // aborted on cleanup
      }
    })();

    const turn1Id = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turn1Id,
      nativeId: turn1Id,
      text: 'long running task',
      phase: 'queued',
      kind: 'message',
    });
    await owner.tick();
    await waitFor(
      () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'working',
    );

    const gen = readManagedRuntimeStatus(f.m, admitted).snapshot?.generation ?? '';
    await writeRuntimeInterrupt(f.m, admitted, {
      generation: gen,
      turnId: turn1Id,
      phase: 'queued',
    });
    await owner.tick();
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.stopState).toBe('stopping');
    expect(readControlNative(f.m, peer, null).stopState).toBe('stopping');

    await waitFor(
      () =>
        readManagedRuntimeStatus(f.m, admitted).snapshot?.stopState === 'unresponsive',
    );
    const nativeUnresponsive = readControlNative(f.m, peer, null);
    expect(ControlNativeSnapshotSchema.safeParse(nativeUnresponsive).success).toBe(true);
    expect(nativeUnresponsive.stopState).toBe('unresponsive');
    expect(nativeUnresponsive.startupPhase).toBe('ready');

    const publisher = new ControlPublisher(f.m);
    publishLiveSnapshot(f.m, publisher, [admitted], 1);
    expect(publisher.read().sessions[0]?.stopState).toBe('unresponsive');

    // 2. watchPromptOutcome: transient-404 auto-steers 'continue' once and does NOT loop on second 404.
    const watchHook = capturedConfig?.watchPromptOutcome;
    expect(watchHook).toBeDefined();
    if (!watchHook) throw new Error('expected watchPromptOutcome');
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 1, stepType: 15, status: 3, payload: 'partial answer' },
    ]);
    const check1 = await watchHook({ sessionId, turnId: turn1Id, generation: 1 });
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 1, stepType: 15, status: 3, payload: 'partial answer' },
      { idx: 2, stepType: 15, status: 3, payload: 'reached model' },
      {
        idx: 3,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Not found, Status: NOT_FOUND',
      },
    ]);
    const first404 = await check1({ stopReason: 'end_turn' });
    expect(first404).toBeUndefined();
    expect(steerInputs).toEqual(['continue']);

    const check2 = await watchHook({ sessionId, turnId: turn1Id, generation: 2 });
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 1, stepType: 15, status: 3, payload: 'partial answer' },
      { idx: 2, stepType: 15, status: 3, payload: 'reached model' },
      {
        idx: 3,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Not found, Status: NOT_FOUND',
      },
      {
        idx: 4,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Still missing, Status: NOT_FOUND',
      },
    ]);
    const second404 = await check2({ stopReason: 'end_turn' });
    expect(second404?.outcome).toBe('failed');
    expect(steerInputs).toEqual(['continue']); // never looped!

    // 3. watchPromptOutcome: quota-exhausted publishes usageLimit with resetsAt.
    const checkQuota = await watchHook({ sessionId, turnId: turn1Id, generation: 2 });
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 1, stepType: 15, status: 3, payload: 'partial answer' },
      { idx: 2, stepType: 15, status: 3, payload: 'reached model' },
      {
        idx: 3,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Not found, Status: NOT_FOUND',
      },
      {
        idx: 4,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Still missing, Status: NOT_FOUND',
      },
      {
        idx: 5,
        stepType: 17,
        status: 3,
        payload:
          'Error 429, Message: Quota exceeded, Status: RESOURCE_EXHAUSTED {"reason":"QUOTA_EXHAUSTED","quotaResetTimeStamp":"2026-12-10T18:00:00Z"}',
      },
    ]);
    const quotaOverride = await checkQuota({ stopReason: 'end_turn' });
    expect(quotaOverride?.errorKind).toBe('rateLimited');

    // 4. watchPromptOutcome: invalid-thinking-signature publishes threadDisposition: 'broken'.
    const checkBroken = await watchHook({ sessionId, turnId: turn1Id, generation: 2 });
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 1, stepType: 15, status: 3, payload: 'partial answer' },
      { idx: 2, stepType: 15, status: 3, payload: 'reached model' },
      {
        idx: 3,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Not found, Status: NOT_FOUND',
      },
      {
        idx: 4,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Still missing, Status: NOT_FOUND',
      },
      {
        idx: 5,
        stepType: 17,
        status: 3,
        payload:
          'Error 429, Message: Quota exceeded, Status: RESOURCE_EXHAUSTED {"reason":"QUOTA_EXHAUSTED","quotaResetTimeStamp":"2026-12-10T18:00:00Z"}',
      },
      {
        idx: 6,
        stepType: 17,
        status: 3,
        payload:
          'Error 400, Message: messages.2.content.0.thinking.signature: Field required, Status: INVALID_ARGUMENT',
      },
    ]);
    const brokenOverride = await checkBroken({ stopReason: 'end_turn' });
    expect(brokenOverride?.threadDisposition).toBe('broken');

    // End turn1 so projection publishes the updated usageLimit & threadDisposition and clears stopState.
    queueRef.current?.push({
      type: 'turn-end',
      turnId: turn1Id,
      itemId: 'end',
      outcome: 'failed',
      threadDisposition: 'broken',
      raw: { source: 'acp', type: 'session/prompt/end_turn' },
    });
    queueRef.current?.finish();
    await waitFor(
      () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'idle',
    );

    const finalNative = readControlNative(f.m, peer, null);
    expect(finalNative.stopState).toBeUndefined();
    expect(finalNative.usageLimit).toEqual({
      reason: 'You have reached your Antigravity quota for this period.',
      resetsAt: '2026-12-10T18:00:00Z',
    });
    expect(finalNative.threadDisposition).toBe('broken');

    publishLiveSnapshot(f.m, publisher, [admitted], 2);
    const finalRow = publisher.read().sessions[0];
    expect(finalRow?.usageLimit).toEqual(finalNative.usageLimit);
    expect(finalRow?.threadDisposition).toBe('broken');
    expect(finalRow?.stopState).toBeUndefined();

    // Verify watchNative observed the transitions.
    await waitFor(() => seenFrames.some((frame) => frame.threadDisposition === 'broken'));
    expect(
      seenFrames.some(
        (frame) => frame.stopState === 'stopping' || frame.stopState === 'unresponsive',
      ),
    ).toBe(true);
    abortFeed.abort();
    await feedTask;

    // 5. Watchdog recovery when PLANNER_RESPONSE is already DONE in SQLite: completes turn cleanly!
    const turn2Id = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turn2Id,
      nativeId: turn2Id,
      text: 'quiet completed turn',
      phase: 'queued',
      kind: 'message',
    });
    await owner.tick();
    await waitFor(
      () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'working',
    );
    // usageLimit clears on new turn start.
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.usageLimit).toBeUndefined();

    // Advance SQLite with PLANNER_RESPONSE (15) DONE (3) after baseline idx 6.
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 6, stepType: 17, status: 3, payload: 'old' },
      { idx: 7, stepType: 15, status: 3, payload: 'done answer' },
    ]);
    // Step clock in slices <= sliceMs + sleepSlackMs so it times out without sleep-adjusting.
    clockMs += 2_000;
    await owner.tick();
    clockMs += 2_000;
    await owner.tick();
    clockMs += 2_000;
    await owner.tick();
    expect(owner.failed).toBeNull();
    expect(closeCalls).toBe(0);
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.state).toBe('idle');
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.turn).toMatchObject({
      id: turn2Id,
      status: 'completed',
    });

    // Finish parked turn2 queue so turn3 opens fresh.
    queueRef.current?.push({
      type: 'turn-end',
      turnId: turn2Id,
      itemId: 'end-2',
      outcome: 'completed',
      raw: { source: 'acp', type: 'session/prompt/end_turn' },
    });
    queueRef.current?.finish();
    await Bun.sleep(20);

    // 6. Watchdog real wedged timeout (no DONE PLANNER_RESPONSE): sets owner.failed and closes session.
    const turn3Id = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turn3Id,
      nativeId: turn3Id,
      text: 'wedged turn',
      phase: 'queued',
      kind: 'message',
    });
    await owner.tick();
    await waitFor(
      () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'working',
    );

    clockMs += 2_000;
    await owner.tick();
    clockMs += 2_000;
    await owner.tick();
    clockMs += 2_000;
    await expect(owner.tick()).rejects.toThrow(/no progress/i);
    expect(owner.failed).toBeInstanceOf(Error);
    expect(closeCalls).toBe(1);
  } finally {
    await owner?.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('subagentDb refuses symlinked conversation_summaries.db and public UI signal schemas validate non-strictly', () => {
  const f = antigravityFixture();
  try {
    const outsideDb = join(f.dir, 'outside.db');
    writeFileSync(outsideDb, 'not-a-db');
    const symlinkDb = antigravitySummariesDbPath(f.dataDir);
    symlinkSync(outsideDb, symlinkDb);

    expect(summariesDbPresence(symlinkDb)).toBe('unreadable');
    expect(withReadOnlySummariesDb(symlinkDb, () => 'should-not-read')).toBeNull();
    expect(
      querySubagentStatesById(f.dataDir, ['11111111-1111-4111-8111-111111111111']).size,
    ).toBe(0);
    expect(subagentDbStamp(f.dataDir)).toBe('absent|absent');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }

  expect(NativeStartupPhaseSchema.parse('resuming')).toBe('resuming');
  expect(NativeStopStateSchema.parse('unresponsive')).toBe('unresponsive');
  expect(NativeThreadDispositionSchema.parse('broken')).toBe('broken');
  const parsedLimit = NativeUsageLimitSchema.parse({
    reason: 'Quota reached',
    resetsAt: '2026-12-10T18:00:00Z',
    validationUrl: 'https://accounts.google.com/verify',
    futureAdditiveField: true,
  });
  expect(parsedLimit).toEqual({
    reason: 'Quota reached',
    resetsAt: '2026-12-10T18:00:00Z',
    validationUrl: 'https://accounts.google.com/verify',
  });
  expect('futureAdditiveField' in parsedLimit).toBe(false);
});

test('validateRuntimeLiveness drops retained.startupPhase on stopped/disconnected snapshots', () => {
  const f = antigravityFixture();
  try {
    const now = Date.now();
    const base = {
      protocol: 1 as const,
      provider: 'antigravity' as const,
      machine: f.m.rcPrefix,
      session: f.session.name,
      threadId: f.session.uuid,
      generation: f.session.registrationGeneration ?? crypto.randomUUID(),
      registrationGeneration: f.session.registrationGeneration,
      nativeSession: {
        runtime: 'antigravity' as const,
        id: '44444444-4444-4444-8444-444444444444',
        version: '1.5.28',
      },
      nativeSelection: null,
      sequence: 2,
      pid: process.pid,
      providerPid: process.pid,
      version: '1.5.28',
      connected: false,
      state: 'unknown' as const,
      startupPhase: 'ready' as const,
      observedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
      turn: null,
      events: [],
      nativeSequence: 0,
      nativeItems: [],
      pendingRequests: [],
    };

    // Negative controls: stopped and disconnected snapshots must NEVER retain startupPhase.
    const stoppedRead = validateRuntimeLiveness({ ...base, reason: 'stopped' }, now);
    expect(stoppedRead.status).toBe('unavailable');
    expect(stoppedRead.reason).toBe('stopped');
    expect(stoppedRead.retained?.startupPhase).toBeUndefined();

    const disconnectedRead = validateRuntimeLiveness({ ...base, reason: null }, now);
    expect(disconnectedRead.status).toBe('unavailable');
    expect(disconnectedRead.reason).toBe('disconnected');
    expect(disconnectedRead.retained?.startupPhase).toBeUndefined();

    // Positive control: starting snapshot with live producer retains startupPhase.
    const startingRead = validateRuntimeLiveness(
      { ...base, reason: 'starting', startupPhase: 'resuming' },
      now,
    );
    expect(startingRead.reason).toBe('starting');
    expect(startingRead.retained?.startupPhase).toBe('resuming');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('buildAntigravityDriverConfig passes sanitized ambient env without leaking GEMINI/GOOGLE vars while preserving explicit session overlays', async () => {
  const f = antigravityFixture();
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevGoogleProject = process.env.GOOGLE_CLOUD_PROJECT;
  const prevCrashpad = process.env.CHROME_CRASHPAD_PIPE_NAME;
  const prevCustom = process.env.STITCHMUX_TEST_KEEP_ENV;
  try {
    process.env.GEMINI_API_KEY = 'ambient-secret-key';
    process.env.GOOGLE_CLOUD_PROJECT = 'ambient-leaked-project';
    process.env.CHROME_CRASHPAD_PIPE_NAME = '/tmp/crashpad-pipe';
    process.env.STITCHMUX_TEST_KEEP_ENV = 'kept-value';

    const config = buildAntigravityDriverConfig({
      m: f.m,
      session: f.session,
      executable: f.m.antigravityBin ?? '/usr/bin/agy',
      dirFlags: [],
      dataDir: f.dataDir,
      extraEnv: { GEMINI_API_KEY: 'explicit-session-overlay' },
      delegated: null,
      sandboxProfile: undefined,
      resolveFile: async () => new Uint8Array(),
    });

    expect(config.ambient).toBeDefined();
    expect(config.ambient?.GEMINI_API_KEY).toBeUndefined();
    expect(config.ambient?.GOOGLE_CLOUD_PROJECT).toBeUndefined();
    expect(config.ambient?.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
    expect(config.ambient?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(config.ambient?.STITCHMUX_TEST_KEEP_ENV).toBe('kept-value');

    // Explicit session overlay merged on top of ambient (as StitchKit does with profile.env) wins.
    const mergedEnv: Record<string, string | undefined> = {
      ...config.ambient,
      GEMINI_API_KEY: 'explicit-session-overlay',
    };
    expect(mergedEnv.GEMINI_API_KEY).toBe('explicit-session-overlay');
    expect(mergedEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined();

    // Delegated read-only onPermissionRequest handles `no reject option` without throwing/hanging.
    let unrejectableHookCalls = 0;
    const delegatedConfig = buildAntigravityDriverConfig({
      m: f.m,
      session: f.session,
      executable: f.m.antigravityBin ?? '/usr/bin/agy',
      dirFlags: [],
      dataDir: f.dataDir,
      extraEnv: {},
      delegated: {
        includeDefaultCustomizations: false,
        sandboxProfile: 'workspace-readonly',
      },
      sandboxProfile: undefined,
      resolveFile: async () => new Uint8Array(),
      onDelegatedUnrejectableRequest: () => {
        unrejectableHookCalls += 1;
      },
    });
    expect(delegatedConfig.onPermissionRequest).toBeDefined();
    await delegatedConfig.onPermissionRequest?.({
      interactionId: 'req-1',
      sessionId: 'sess-1',
      request: {
        sessionId: 'sess-1',
        toolCall: { toolCallId: 'interaction_1' },
        options: [{ optionId: 'opt-a', kind: 'allow_once', name: 'Option A' }],
      },
      duringActiveTurn: true,
      delta: {
        type: 'request',
        turnId: 'turn-1',
        itemId: 'interaction_1',
        interactionId: 'req-1',
        kind: 'approval',
        raw: { source: 'acp', type: 'session/request_permission' },
      },
      respond: async () => {
        throw new TypeError('The agent offered no reject option');
      },
    });
    expect(unrejectableHookCalls).toBe(1);
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevGoogleProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
    else process.env.GOOGLE_CLOUD_PROJECT = prevGoogleProject;
    if (prevCrashpad === undefined) delete process.env.CHROME_CRASHPAD_PIPE_NAME;
    else process.env.CHROME_CRASHPAD_PIPE_NAME = prevCrashpad;
    if (prevCustom === undefined) delete process.env.STITCHMUX_TEST_KEEP_ENV;
    else process.env.STITCHMUX_TEST_KEEP_ENV = prevCustom;
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner guards armStopUnresponsiveTimer on finished turns, preserves watchdog timeout across close errors, and skips auto-continue on parked turns', async () => {
  const f = antigravityFixture();
  const sessionId = '55555555-5555-4555-8555-555555555555';
  let owner: AntigravityOwner | undefined;
  try {
    let capturedConfig: AcpDriverConfig | undefined;
    const steerInputs: string[] = [];
    const reportedErrors: unknown[] = [];
    const queueRef: { current: DeltaQueue | null } = { current: null };
    let currentTurnId = '';
    let interruptFinishesImmediately = true;

    const fakeDriverFactory = (config: AcpDriverConfig): AcpDriver => {
      capturedConfig = config;
      return {
        engine: 'acp',
        reconcile: 'none',
        approvalEnforcement: 'agent-initiated',
        capabilities: {
          runtimePolicyEnforcement: 'client-boundary',
          sessionApproval: true,
          interruptOnDeny: false,
          updatedToolInput: false,
          structuredInput: true,
          steer: true,
          fork: false,
          revert: false,
          compact: false,
          injectItems: false,
          backgroundWorkOutlivesTurn: true,
          multiThreadPerProcess: false,
          images: true,
          planLimits: 'none',
        },
        info: async () => {
          throw new Error('not used');
        },
        status: async () => {
          throw new Error('not used');
        },
        sessions: async () => [],
        probeCapabilities: async () => {
          throw new Error('not used');
        },
        open: async () => ({
          nativeThreadId: sessionId,
          providerPid: process.pid,
          approvalEnforcement: 'agent-initiated',
          initialized: {
            protocolVersion: 1,
            agentCapabilities: { promptCapabilities: { image: true } },
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
            {
              id: 'mode',
              category: 'mode',
              currentValue: 'default',
              options: [{ value: 'default', name: 'Default' }],
            },
          ],
          title: undefined,
          commands: [],
          setConfigOption: async () => [],
          respond: async () => undefined,
          steerTurn: async (steerInput) => {
            const text = steerInput.input
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join(' ');
            steerInputs.push(text);
            return { turnId: 'steered' };
          },
          startTurn: async (startInput) => {
            currentTurnId = startInput.turnId;
            const queue = new DeltaQueue();
            queueRef.current = queue;
            const turn: AgentEngineTurn = {
              deltas: queue,
              interrupt: async () => {
                if (interruptFinishesImmediately) {
                  // Turn finishes BEFORE interrupt() resolves (and thus before onInterruptAccepted fires).
                  queue.push({
                    type: 'turn-end',
                    turnId: currentTurnId,
                    itemId: 'end-fast-interrupt',
                    outcome: 'interrupted',
                    raw: { source: 'acp', type: 'session/prompt/cancelled' },
                  });
                  queue.finish();
                  await Bun.sleep(25);
                }
              },
              respond: async () => undefined,
            };
            return turn;
          },
          close: async () => {
            // Simulate ACP transport error thrown out of turn.deltas during session.close().
            queueRef.current?.fail(new Error('ACP transport closed unexpectedly'));
          },
        }),
      };
    };

    let clockMs = 2_000_000;
    const watchdog = new AntigravityPromptWatchdog({
      inactivityTimeoutMs: 5_000,
      sliceMs: 2_000,
      sleepSlackMs: 500,
      now: () => clockMs,
    });

    owner = new AntigravityOwner(
      f.m,
      f.session,
      async (err) => {
        reportedErrors.push(err);
      },
      fakeDriverFactory,
      50,
      10,
      { promptWatchdog: watchdog, stopUnresponsiveMs: 40 },
    );
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);

    // 1. Race guard on armStopUnresponsiveTimer: interrupt completes the turn before
    // onInterruptAccepted runs -> stopState MUST stay undefined (never stuck at 'stopping').
    const turn1Id = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turn1Id,
      nativeId: turn1Id,
      text: 'quick cancel',
      phase: 'queued',
      kind: 'message',
    });
    await owner.tick();
    await waitFor(
      () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'working',
    );
    const gen = readManagedRuntimeStatus(f.m, admitted).snapshot?.generation ?? '';
    await writeRuntimeInterrupt(f.m, admitted, {
      generation: gen,
      turnId: turn1Id,
      phase: 'queued',
    });
    await owner.tick();
    await waitFor(
      () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'idle',
    );
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.stopState).toBeUndefined();
    await Bun.sleep(60);
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.stopState).toBeUndefined();

    // 2. buildWatchPromptOutcome MUST NOT auto-steer 'continue' when no turn is active (parked/idle).
    const watchHook = capturedConfig?.watchPromptOutcome;
    expect(watchHook).toBeDefined();
    if (!watchHook) throw new Error('expected watchPromptOutcome');
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 1, stepType: 15, status: 3, payload: 'prior answer' },
    ]);
    const parkedCheck = await watchHook({ sessionId, turnId: turn1Id, generation: 1 });
    createConversationStepsDb(f.dataDir, sessionId, [
      { idx: 1, stepType: 15, status: 3, payload: 'prior answer' },
      { idx: 2, stepType: 15, status: 3, payload: 'reached model' },
      {
        idx: 3,
        stepType: 17,
        status: 3,
        payload: 'Error 404, Message: Not found, Status: NOT_FOUND',
      },
    ]);
    const parkedResult = await parkedCheck({ stopReason: 'end_turn' });
    expect(parkedResult?.outcome).toBe('failed');
    expect(steerInputs).toEqual([]);

    // 3. checkPromptWatchdog timeout preserves original timeoutError even when acpSession.close()
    // rejects turn.deltas with a secondary transport error, and does not double-report.
    interruptFinishesImmediately = false;
    const turn2Id = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turn2Id,
      nativeId: turn2Id,
      text: 'wedged turn with close error',
      phase: 'queued',
      kind: 'message',
    });
    await owner.tick();
    await waitFor(
      () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'working',
    );

    clockMs += 2_000;
    await owner.tick();
    clockMs += 2_000;
    await owner.tick();
    clockMs += 2_000;
    await expect(owner.tick()).rejects.toThrow(/no progress/i);
    await Bun.sleep(30);
    expect(owner.failed).toBeInstanceOf(Error);
    expect(instance(owner.failed, Error).message).toMatch(/no progress/i);
    expect(reportedErrors).toHaveLength(1);
    expect(instance(reportedErrors[0], Error).message).toMatch(/no progress/i);
  } finally {
    await owner?.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
