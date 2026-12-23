import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriver } from 'stitchkit/agent-executor/acp';
import { createStubAcpSession } from 'stitchkit/agent-executor/testing';
import {
  AntigravityOwner,
  extractAcpAvailableCommands,
} from '../src/agent/antigravity/owner.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import {
  antigravityTranscriptPath,
  parseAntigravityTranscript,
} from '../src/agent/antigravity/transcript.ts';
import { writeClaudeCommands } from '../src/agent/claude/native/commands.ts';
import { loadAckedIds } from '../src/chat/ackLog.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { readContent } from '../src/content/read.ts';
import {
  antigravityCheckpointMarker,
  antigravityContextApi,
  antigravityHasCompactionHistory,
} from '../src/context/antigravity.ts';
import { contextMutationPending, readContextJournal } from '../src/context/store.ts';
import { readControlCommands, runControlCommand } from '../src/control/command.ts';
import { compactControlContext } from '../src/control/context.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import {
  ManagedRuntimeStatusWriter,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { managedRuntimeView } from '../src/runtime/view.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { present, standIn } from './helpers/present.ts';

async function writeLiveStatus(
  m: MachineConfig,
  session: Session & { nativeSession: NonNullable<Session['nativeSession']> },
  generation: string,
): Promise<void> {
  const buffer = new ContentBuffer(m, session, generation);
  const projection = new AntigravityProjection(
    m,
    session,
    buffer,
    generation,
    process.pid,
  );
  projection.ready();
  const writer = new ManagedRuntimeStatusWriter(m, session);
  await writer.write(projection.snapshot());
}

test('Antigravity capabilities advertise commandCatalog and compaction for native sessions and disable both for delegated children', () => {
  const nativeCaps = runtimeCapabilities({ agent: 'antigravity', runtime: 'native' });
  expect(nativeCaps.commandCatalog).toBe(true);
  expect(nativeCaps.compaction).toBe(true);

  const delegatedCaps = runtimeCapabilities({
    agent: 'antigravity',
    runtime: 'native',
    delegation: standIn<NonNullable<Session['delegation']>>({
      requestId: crypto.randomUUID(),
      policyDigest: 'a'.repeat(64),
      applicationAuthority: undefined,
    }),
  });
  expect(delegatedCaps.commandCatalog).toBe(false);
  expect(delegatedCaps.compaction).toBe(false);
});

test('extractAcpAvailableCommands normalizes available_commands_update and feeds command.list / command.run', async () => {
  const f = antigravityFixture();
  try {
    const parsed = extractAcpAvailableCommands({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: '/plan', description: 'Plan carefully before coding' },
        { name: 'plan', description: 'Duplicate skill name ignored' },
        { name: 'goal', description: 'Run until finished', input: { hint: '<goal>' } },
      ],
    });
    expect(parsed).toEqual([
      {
        name: 'plan',
        description: 'Plan carefully before coding',
        argumentHint: '',
        aliases: [],
      },
      {
        name: 'goal',
        description: 'Run until finished',
        argumentHint: '<goal>',
        aliases: [],
      },
    ]);
    expect(
      extractAcpAvailableCommands({ sessionUpdate: 'usage_update', used: 10, size: 100 }),
    ).toBeNull();

    const session = {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity' as const,
        id: crypto.randomUUID(),
        version: '1.5.18',
      },
    };
    const generation = present(
      session.registrationGeneration,
      'session.registrationGeneration',
    );
    await appendSession(f.m, session);
    await writeLiveStatus(f.m, session, generation);
    await writeClaudeCommands(f.m, session, parsed ?? []);

    const target = managedPeer(f.m.rcPrefix, session);
    const listed = await readControlCommands(f.m, target);
    expect(listed.data.map((c) => c.name)).toEqual(['plan', 'goal']);

    const opId = crypto.randomUUID();
    const receipt = await runControlCommand(
      f.m,
      { target, command: 'plan', args: 'add tests', operationId: opId },
      AbortSignal.timeout(5_000),
    );
    expect(receipt.accepted).toBe(true);
    expect(receipt.text).toBe('/plan add tests');
    const mailbox = readRuntimeInput(f.m, session);
    expect(mailbox?.kind).toBe('command');
    expect(mailbox?.text).toBe('/plan add tests');

    // Negative control: undeclared command is rejected with UNSUPPORTED.
    await expect(
      runControlCommand(
        f.m,
        { target, command: 'nonexistent', operationId: crypto.randomUUID() },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity compaction reads CHECKPOINT markers and refuses empty conversations before dispatching', async () => {
  const f = antigravityFixture();
  try {
    const nativeId = crypto.randomUUID();
    const session = {
      ...f.session,
      nativeSession: { runtime: 'antigravity' as const, id: nativeId, version: '1.5.18' },
    };
    const generation = present(
      session.registrationGeneration,
      'session.registrationGeneration',
    );
    await appendSession(f.m, session);
    await writeLiveStatus(f.m, session, generation);
    const transcriptPath = antigravityTranscriptPath(session, f.m);
    expect(transcriptPath).not.toBeNull();
    mkdirSync(join(present(transcriptPath, 'transcriptPath'), '..'), { recursive: true });
    const target = managedPeer(f.m.rcPrefix, session);

    expect(antigravityCheckpointMarker(undefined)).toBeNull();
    expect(
      antigravityCheckpointMarker(JSON.stringify({ type: 'USER_INPUT', status: 'DONE' })),
    ).toBeNull();
    expect(
      antigravityCheckpointMarker(
        JSON.stringify({
          type: 'CHECKPOINT',
          status: 'DONE',
          step_index: 3,
          created_at: '2026-11-29T15:14:42Z',
        }),
      ),
    ).toBe('3:2026-11-29T15:14:42Z');

    // Negative control: empty transcript refuses compaction before touching the model.
    expect(antigravityHasCompactionHistory(transcriptPath)).toBe(false);
    await expect(
      compactControlContext(
        f.m,
        {
          target,
          registrationGeneration: generation,
          operationId: crypto.randomUUID(),
          generation,
        },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    let compactCalls = 0;
    const api = antigravityContextApi(f.m, session, async () => {
      compactCalls += 1;
    });
    expect(await api.compactionMarker(AbortSignal.timeout(1_000))).toBeNull();
    await expect(api.compact(AbortSignal.timeout(1_000))).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(compactCalls).toBe(0);

    // Positive control: transcript with PLANNER_RESPONSE allows compact and tracks CHECKPOINT markers.
    writeFileSync(
      present(transcriptPath, 'transcriptPath'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ok' })}\n`,
    );
    expect(antigravityHasCompactionHistory(transcriptPath)).toBe(true);
    await api.compact(AbortSignal.timeout(1_000));
    expect(compactCalls).toBe(1);

    writeFileSync(
      present(transcriptPath, 'transcriptPath'),
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' })}\n${JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE', created_at: '2026-11-29T15:14:42Z' })}\n`,
    );
    expect(await api.compactionMarker(AbortSignal.timeout(1_000))).toBe(
      '3:2026-11-29T15:14:42Z',
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('parseAntigravityTranscript and antigravityContextApi.history preserve CHECKPOINT records after /compact', async () => {
  const f = antigravityFixture();
  try {
    const nativeId = crypto.randomUUID();
    const session = {
      ...f.session,
      nativeSession: { runtime: 'antigravity' as const, id: nativeId, version: '1.5.27' },
    };
    const transcriptPath = present(
      antigravityTranscriptPath(session, f.m),
      'a transcript path',
    );
    mkdirSync(dirname(transcriptPath), { recursive: true });
    const lines = [
      JSON.stringify({
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-09T13:24:00Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 11,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-09T13:24:37Z',
        input_tokens: 2823,
        cache_read_tokens: 389929,
        output_tokens: 4837,
        content: '# Resuming from a compaction\n\nSummary of prior turns.',
      }),
      JSON.stringify({
        step_index: 12,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'RUNNING',
        created_at: '2026-12-09T13:25:00Z',
        content: '',
      }),
    ];
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`);

    const parsed = parseAntigravityTranscript(lines, 1, undefined, undefined, 1, {
      path: transcriptPath,
    });
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      role: 'user',
      kind: 'message',
      rawType: 'USER_INPUT',
      text: '/compact',
    });
    expect(parsed[1]).toMatchObject({
      id: 'agy-11',
      role: 'system',
      kind: 'event',
      title: 'compaction-checkpoint',
      rawType: 'CHECKPOINT',
      done: true,
      doneAt: '2026-12-09T13:24:37Z',
      text: '# Resuming from a compaction\n\nSummary of prior turns.',
      usage: {
        inputTokens: 2823,
        outputTokens: 4837,
        cacheReadTokens: 389929,
        cacheCreationTokens: 0,
      },
    });
    expect(parsed[2]).toMatchObject({
      id: 'agy-12',
      role: 'system',
      kind: 'event',
      title: 'compaction-checkpoint',
      rawType: 'CHECKPOINT',
      done: false,
      doneAt: null,
      text: null,
    });

    const api = antigravityContextApi(f.m, session);
    const page = await api.history({ limit: 20 }, AbortSignal.timeout(2_000));
    expect(page.entries).toHaveLength(3);
    expect(page.entries[1]).toMatchObject({
      turnId: 'agy-turn-10',
      kind: 'other',
      status: 'completed',
      text: '# Resuming from a compaction\n\nSummary of prior turns.',
    });
    expect(page.entries[2]).toMatchObject({
      turnId: 'agy-turn-10',
      kind: 'other',
      status: 'inProgress',
      text: null,
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

async function waitForCondition(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

test('AntigravityOwner.compactTurn releases admission lock immediately, publishes compacting state, queues deferred message.send, and settles on CHECKPOINT', async () => {
  const f = antigravityFixture();
  const threadId = f.session.nativeSession?.id ?? crypto.randomUUID();
  const m: MachineConfig = {
    ...f.m,
    messageApplications: {
      'sample-ui': {
        revision: '1',
        callers: [f.m.rcPrefix],
        channels: ['composer'],
        actors: ['human'],
        ownerNotifications: false,
      },
    },
  };
  const session: Session & { nativeSession: NonNullable<Session['nativeSession']> } = {
    ...f.session,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: threadId, version: '1.5.27' },
  };
  await appendSession(m, session);
  const transcriptPath = present(
    antigravityTranscriptPath(session, m),
    'a transcript path',
  );
  mkdirSync(dirname(transcriptPath), { recursive: true });
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hello' })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'hi' })}\n`,
  );

  const compactGate = Promise.withResolvers<void>();
  const startedPrompts: string[] = [];

  const stubSession = createStubAcpSession({
    nativeThreadId: threadId,
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
      { id: 'mode', category: 'mode', currentValue: 'default', options: [] },
    ],
    startTurn: async ({ turnId, input }) => {
      const promptText = input
        .filter(
          (part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text',
        )
        .map((part) => part.text)
        .join('\n');
      startedPrompts.push(promptText);
      if (promptText === '/compact') {
        async function* compactDeltas(): AsyncGenerator<ExecutorDelta> {
          await compactGate.promise;
          appendFileSync(
            transcriptPath,
            `${JSON.stringify({
              step_index: 2,
              source: 'SYSTEM',
              type: 'CHECKPOINT',
              status: 'DONE',
              created_at: '2026-12-09T13:30:00Z',
              content: '# Resuming from a compaction\n\nCompacted context.',
            })}\n`,
          );
          yield {
            type: 'turn-end',
            turnId,
            itemId: `${turnId}:end`,
            raw: { source: 'acp', type: 'turn-end' },
            outcome: 'completed',
          };
        }
        return {
          turnId,
          deltas: compactDeltas(),
          interrupt: async () => undefined,
          respond: async () => undefined,
        };
      }
      async function* normalDeltas(): AsyncGenerator<ExecutorDelta> {
        yield {
          type: 'text',
          turnId,
          itemId: 'msg-1',
          raw: { source: 'acp', type: 'agent_message_chunk' },
          text: 'queued reply received',
        };
        yield {
          type: 'turn-end',
          turnId,
          itemId: `${turnId}:end`,
          raw: { source: 'acp', type: 'turn-end' },
          outcome: 'completed',
        };
      }
      return {
        turnId,
        deltas: normalDeltas(),
        interrupt: async () => undefined,
        respond: async () => undefined,
      };
    },
  });

  const driverFactory = () =>
    standIn<AcpDriver>({
      open: async () => stubSession,
    });

  const owner = new AntigravityOwner(m, session, async () => undefined, driverFactory);
  try {
    await owner.open(AbortSignal.timeout(5_000));
    const target = managedPeer(m.rcPrefix, session);
    const generation = present(
      session.registrationGeneration,
      'session.registrationGeneration',
    );
    const beforeContent = readContent(m, session);
    const beforeCursor = { generation, sequence: beforeContent.sequence };

    const opId = crypto.randomUUID();
    const compactReceipt = await compactControlContext(
      m,
      { target, registrationGeneration: generation, operationId: opId, generation },
      AbortSignal.timeout(5_000),
    );
    expect(compactReceipt.operation.state).toBe('queued');

    // Wait until compactTurn has started and released admission into `running` + live `compacting`.
    await waitForCondition(() => {
      const snap = readManagedRuntimeStatus(m, session).snapshot;
      const op = readContextJournal(m, session).operations.find(
        (row) => row.operationId === opId,
      );
      return snap?.state === 'compacting' && op?.state === 'running';
    });

    // Live projection and session-list view report `compacting` (not `idle` or `working`).
    const liveSnap = readManagedRuntimeStatus(m, session).snapshot;
    expect(liveSnap?.state).toBe('compacting');
    expect(managedRuntimeView(m, session)?.state).toBe('compacting');

    const principal = servicePrincipal(m.rcPrefix, 'local');
    const origin = {
      applicationId: 'sample-ui',
      channelId: 'composer',
      actor: 'human' as const,
    };

    // Negative control: immediate (defer: false) message.send still refuses with 409 CONTEXT_BUSY.
    await expect(
      acceptControlMessage(
        m,
        principal,
        {
          target,
          registrationGeneration: generation,
          messageId: crypto.randomUUID(),
          body: 'immediate blocked',
          defer: false,
          communicationAuthorization: null,
          origin,
        },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ code: 'CONTEXT_BUSY' });

    // Positive control: deferred message.send succeeds immediately (no 429 BUSY / 409 CONTEXT_BUSY).
    const deferredMsgId = crypto.randomUUID();
    const queuedReceipt = await acceptControlMessage(
      m,
      principal,
      {
        target,
        registrationGeneration: generation,
        messageId: deferredMsgId,
        body: 'follow-up after compact',
        defer: true,
        communicationAuthorization: null,
        origin,
      },
      AbortSignal.timeout(5_000),
    );
    expect(queuedReceipt.messageId).toBe(deferredMsgId);

    // While compaction is active, native delivery holds the queued message without dispatching it.
    expect(
      await deliverNativeRuntimePending(
        m,
        session,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      ),
    ).toBe(0);
    expect(readRuntimeInput(m, session)).toBeNull();
    expect(startedPrompts).toEqual(['/compact']);

    // Finish compaction turn: snapshot returns to idle with bumped contextBoundary and completed op.
    compactGate.resolve();
    await waitForCondition(() => {
      const snap = readManagedRuntimeStatus(m, session).snapshot;
      const op = readContextJournal(m, session).operations.find(
        (row) => row.operationId === opId,
      );
      return snap?.state === 'idle' && op?.state === 'completed';
    });
    expect(contextMutationPending(m, session)).toBe(false);
    expect(readContent(m, session, beforeCursor).reset).toBe('context');

    // Now the queued deferred message delivers cleanly into the next Antigravity turn.
    expect(
      await deliverNativeRuntimePending(
        m,
        session,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      ),
    ).toBe(1);
    await owner.tick();
    await waitForCondition(() => startedPrompts.length === 2);
    expect(startedPrompts[1]).toContain('follow-up after compact');
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner.compactTurn failure settles context operation as rejected instead of wedging contextMutationPending', async () => {
  const f = antigravityFixture();
  const threadId = f.session.nativeSession?.id ?? crypto.randomUUID();
  const session: Session & { nativeSession: NonNullable<Session['nativeSession']> } = {
    ...f.session,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: threadId, version: '1.5.27' },
  };
  await appendSession(f.m, session);
  const transcriptPath = present(
    antigravityTranscriptPath(session, f.m),
    'a transcript path',
  );
  mkdirSync(dirname(transcriptPath), { recursive: true });
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hello' })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'hi' })}\n`,
  );

  const failureGate = Promise.withResolvers<void>();

  const stubSession = createStubAcpSession({
    nativeThreadId: threadId,
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
      { id: 'mode', category: 'mode', currentValue: 'default', options: [] },
    ],
    startTurn: async ({ turnId }) => {
      async function* failingCompact(): AsyncGenerator<ExecutorDelta> {
        await failureGate.promise;
        yield {
          type: 'turn-end',
          turnId,
          itemId: `${turnId}:end`,
          raw: { source: 'acp', type: 'turn-end' },
          outcome: 'failed',
        };
      }
      return {
        turnId,
        deltas: failingCompact(),
        interrupt: async () => undefined,
        respond: async () => undefined,
      };
    },
  });

  const driverFactory = () =>
    standIn<AcpDriver>({
      open: async () => stubSession,
    });

  const owner = new AntigravityOwner(f.m, session, async () => undefined, driverFactory);
  try {
    await owner.open(AbortSignal.timeout(5_000));
    const target = managedPeer(f.m.rcPrefix, session);
    const generation = present(
      session.registrationGeneration,
      'session.registrationGeneration',
    );
    const opId = crypto.randomUUID();
    await compactControlContext(
      f.m,
      { target, registrationGeneration: generation, operationId: opId, generation },
      AbortSignal.timeout(5_000),
    );
    await waitForCondition(
      () => readManagedRuntimeStatus(f.m, session).snapshot?.state === 'compacting',
    );
    failureGate.resolve();
    await waitForCondition(() => {
      const snap = readManagedRuntimeStatus(f.m, session).snapshot;
      const op = readContextJournal(f.m, session).operations.find(
        (row) => row.operationId === opId,
      );
      return snap?.state === 'idle' && op?.state === 'rejected';
    });
    expect(contextMutationPending(f.m, session)).toBe(false);
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
