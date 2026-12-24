import { expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriver } from 'stitchkit/agent-executor/acp';
import { createStubAcpSession } from 'stitchkit/agent-executor/testing';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { antigravityTranscriptPath } from '../src/agent/antigravity/transcript.ts';
import { appendAck, loadAckedIds } from '../src/chat/ackLog.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { cancelControlMessage } from '../src/control/messageCancel.ts';
import { readControlPendingMessages } from '../src/control/messagePending.ts';
import { createControlOperations } from '../src/control/operations.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { controlContract } from '../src/control/schema/contract.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { present, standIn } from './helpers/present.ts';
import { makeChatMessage, makePeer } from './helpers.ts';

async function waitForCondition(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

test('controlContract declares message.pending as an idempotent read endpoint', () => {
  expect(controlContract.endpoints['message.pending']).toMatchObject({
    method: 'POST',
    path: '/message/pending',
    effect: 'read',
    idempotent: true,
  });
});

test('message.pending returns undelivered uncancelled letters in delivery order with accurate cancellable flags', async () => {
  const f = antigravityFixture();
  try {
    const m: MachineConfig = {
      ...f.m,
      chatEnabled: true,
      messageApplications: {
        base: {
          revision: '1',
          callers: [f.m.rcPrefix],
          channels: ['composer'],
          actors: ['human'],
          ownerNotifications: false,
        },
      },
    };
    const session: Session = {
      ...f.session,
      registrationGeneration: crypto.randomUUID(),
      nativeSession: {
        runtime: 'antigravity',
        id: crypto.randomUUID(),
        version: '1.5.27',
      },
    };
    const otherSession: Session = {
      ...f.session,
      name: 'other-session',
      uuid: crypto.randomUUID(),
      registrationGeneration: crypto.randomUUID(),
      nativeSession: {
        runtime: 'antigravity',
        id: crypto.randomUUID(),
        version: '1.5.27',
      },
    };
    await appendSession(m, session);
    await appendSession(m, otherSession);
    for (const row of [session, otherSession]) {
      await seedNativeSelection(m, row, {
        runtime: 'antigravity',
        model: { provider: 'antigravity', model: 'gemini-4-neon' },
      });
    }

    const target = managedPeer(m.rcPrefix, session);
    const otherTarget = managedPeer(m.rcPrefix, otherSession);
    const svcLocal = servicePrincipal(m.rcPrefix, 'local');
    const svcDeclared = servicePrincipal(m.rcPrefix, 'declared-service');
    const peerFrom = makePeer({ machine: m.rcPrefix, session: 'peer-agent' });

    const idFutureLate = crypto.randomUUID();
    const idDeferred = crypto.randomUUID();
    const idCancelled = crypto.randomUUID();
    const idImmediatePeer = crypto.randomUUID();
    const idFutureSoon = crypto.randomUUID();
    const idOther = crypto.randomUUID();

    const now = Date.parse('2026-12-09T18:00:00.000Z');
    appendMessage(
      m,
      makeChatMessage({
        id: idFutureLate,
        ts: '2026-12-09T17:59:00.000Z',
        from: svcLocal,
        to: target,
        body: 'future late',
        defer: true,
        notBefore: '2026-12-09T18:10:00.000Z',
      }),
    );
    appendMessage(
      m,
      makeChatMessage({
        id: idDeferred,
        ts: '2026-12-09T17:59:01.000Z',
        from: svcLocal,
        to: target,
        body: 'deferred due',
        defer: true,
        task: 'queue-task',
      }),
    );
    appendMessage(
      m,
      makeChatMessage({
        id: idCancelled,
        ts: '2026-12-09T17:59:02.000Z',
        from: svcLocal,
        to: target,
        body: 'already cancelled',
        defer: true,
      }),
    );
    appendAck(m, idCancelled, 'cancel', target);
    appendMessage(
      m,
      makeChatMessage({
        id: idImmediatePeer,
        ts: '2026-12-09T17:59:03.000Z',
        from: peerFrom,
        to: target,
        body: 'immediate peer letter',
        defer: false,
      }),
    );
    appendMessage(
      m,
      makeChatMessage({
        id: idFutureSoon,
        ts: '2026-12-09T17:59:04.000Z',
        from: svcLocal,
        to: target,
        body: 'future soon',
        defer: true,
        notBefore: '2026-12-09T18:05:00.000Z',
      }),
    );
    appendMessage(
      m,
      makeChatMessage({
        id: idOther,
        ts: '2026-12-09T17:59:05.000Z',
        from: svcLocal,
        to: otherTarget,
        body: 'belongs to another session',
        defer: true,
      }),
    );

    // Service caller sees exact delivery order: immediate -> due deferred -> future soon -> future late.
    const view = readControlPendingMessages(m, { target }, svcDeclared, now);
    expect(view.items.map((item) => item.messageId)).toEqual([
      idImmediatePeer,
      idDeferred,
      idFutureSoon,
      idFutureLate,
    ]);
    expect(view.items[0]).toMatchObject({
      messageId: idImmediatePeer,
      body: 'immediate peer letter',
      defer: false,
      cancellable: false,
    });
    expect(view.items[1]).toMatchObject({
      messageId: idDeferred,
      body: 'deferred due',
      defer: true,
      task: 'queue-task',
      notBefore: null,
      cancellable: true,
    });
    expect(view.items[2]?.notBefore).toBe('2026-12-09T18:05:00.000Z');
    expect(view.items[3]?.notBefore).toBe('2026-12-09T18:10:00.000Z');

    // Negative control: peer letter with cancellable: false refuses cancel with not-yours,
    // while service caller's own letter cancels with outcome: cancelled.
    expect(
      await cancelControlMessage(m, { messageId: idImmediatePeer }, svcDeclared),
    ).toEqual({
      messageId: idImmediatePeer,
      outcome: 'not-yours',
    });
    expect(await cancelControlMessage(m, { messageId: idDeferred }, svcDeclared)).toEqual(
      {
        messageId: idDeferred,
        outcome: 'cancelled',
      },
    );
    expect(
      readControlPendingMessages(m, { target }, svcDeclared, now).items.map(
        (i) => i.messageId,
      ),
    ).toEqual([idImmediatePeer, idFutureSoon, idFutureLate]);

    // Negative control: unknown target refuses with NOT_FOUND.
    expect(() =>
      readControlPendingMessages(
        m,
        {
          target: {
            ...target,
            session: 'does-not-exist',
          },
        },
        svcLocal,
        now,
      ),
    ).toThrow(/not found|unavailable/i);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity interrupt + defer:false prioritizes B ahead of queued defer:true A without BUSY, and service message.cancel withdraws Base letters', async () => {
  const f = antigravityFixture();
  const threadId = f.session.nativeSession?.id ?? crypto.randomUUID();
  const m: MachineConfig = {
    ...f.m,
    chatEnabled: false,
    messageApplications: {
      base: {
        revision: '1',
        callers: [f.m.rcPrefix],
        channels: ['composer'],
        actors: ['human'],
        ownerNotifications: false,
        rawHumanPrompt: true,
      },
    },
  };
  const session: Session & { nativeSession: NonNullable<Session['nativeSession']> } = {
    ...f.session,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: threadId, version: '1.5.27' },
  };
  await appendSession(m, session);
  const rawTranscriptPath = antigravityTranscriptPath(session, m);
  if (!rawTranscriptPath) throw new Error('expected transcriptPath');
  mkdirSync(dirname(rawTranscriptPath), { recursive: true });
  writeFileSync(rawTranscriptPath, '');

  const startedPrompts: string[] = [];
  const turn1Interrupted = Promise.withResolvers<void>();
  let interruptCalls = 0;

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
      if (startedPrompts.length === 1) {
        async function* longTurn(): AsyncGenerator<ExecutorDelta> {
          await turn1Interrupted.promise;
          yield {
            type: 'turn-end',
            turnId,
            itemId: `${turnId}:end`,
            raw: { source: 'acp', type: 'turn-end' },
            outcome: 'interrupted',
          };
        }
        return {
          turnId,
          deltas: longTurn(),
          interrupt: async () => {
            interruptCalls += 1;
            turn1Interrupted.resolve();
          },
          respond: async () => undefined,
        };
      }
      async function* quickTurn(): AsyncGenerator<ExecutorDelta> {
        yield {
          type: 'text',
          turnId,
          itemId: `msg-${startedPrompts.length}`,
          raw: { source: 'acp', type: 'agent_message_chunk' },
          text: `done:${promptText}`,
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
        deltas: quickTurn(),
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
  const publisher = new ControlPublisher(m);
  const external = new ExternalStatusPublisher(m.rcPrefix);
  let deliveryWakes = 0;
  const { operations } = createControlOperations(m, publisher, external, undefined, {
    wakeDelivery: () => {
      deliveryWakes += 1;
    },
  });

  try {
    await owner.open(AbortSignal.timeout(5_000));
    const target = managedPeer(m.rcPrefix, session);
    const generation = present(
      session.registrationGeneration,
      'session.registrationGeneration',
    );
    const svc = servicePrincipal(m.rcPrefix, 'local');
    const origin = {
      applicationId: 'base',
      channelId: 'composer',
      actor: 'human' as const,
    };

    // 1. Start Turn 1 (long-running).
    const firstId = crypto.randomUUID();
    await operations.message(
      {
        target,
        registrationGeneration: generation,
        messageId: firstId,
        body: 'initial long task',
        defer: true,
        notBefore: null,
        task: null,
        images: [],
        communicationAuthorization: null,
        origin,
      },
      svc,
      AbortSignal.timeout(5_000),
    );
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
    await waitForCondition(
      () => readManagedRuntimeStatus(m, session).snapshot?.state === 'working',
    );
    const activeTurnId = readManagedRuntimeStatus(m, session).snapshot?.turn?.id;
    expect(activeTurnId).toBeTruthy();

    // 2. Queue A (defer: true) and B (defer: true) while Turn 1 is working.
    const msgAId = crypto.randomUUID();
    const msgBId = crypto.randomUUID();
    await operations.message(
      {
        target,
        registrationGeneration: generation,
        messageId: msgAId,
        body: 'queued A',
        defer: true,
        notBefore: null,
        task: null,
        images: [],
        communicationAuthorization: null,
        origin,
      },
      svc,
      AbortSignal.timeout(5_000),
    );
    await operations.message(
      {
        target,
        registrationGeneration: generation,
        messageId: msgBId,
        body: 'queued B',
        defer: true,
        notBefore: null,
        task: null,
        images: [],
        communicationAuthorization: null,
        origin,
      },
      svc,
      AbortSignal.timeout(5_000),
    );

    const pendingBefore = await operations.messagePending(
      { target },
      svc,
      AbortSignal.timeout(5_000),
    );
    expect(
      pendingBefore.items.map((i) => ({ id: i.messageId, cancellable: i.cancellable })),
    ).toEqual([
      { id: msgAId, cancellable: true },
      { id: msgBId, cancellable: true },
    ]);

    // 3. "Send now" on B: cancel B via service caller, then call turn.interrupt AND message.send(defer: false) CONCURRENTLY.
    const cancelRes = await operations.messageCancel(
      { messageId: msgBId },
      svc,
      AbortSignal.timeout(5_000),
    );
    expect(cancelRes).toEqual({ messageId: msgBId, outcome: 'cancelled' });

    const msgBNowId = crypto.randomUUID();
    const wakesBefore = deliveryWakes;
    const interruptPromise = operations.interrupt(
      { target, generation, turnId: present(activeTurnId, 'activeTurnId') },
      AbortSignal.timeout(5_000),
    );
    const sendNowPromise = operations.message(
      {
        target,
        registrationGeneration: generation,
        messageId: msgBNowId,
        body: 'B urgent now',
        defer: false,
        notBefore: null,
        task: null,
        images: [],
        communicationAuthorization: null,
        origin,
      },
      svc,
      AbortSignal.timeout(5_000),
    );

    // Drive owner.tick while interrupt is waiting so applyAntigravityInterrupt accepts it.
    const tickDriver = (async () => {
      for (let i = 0; i < 500; i++) {
        await owner.tick();
        if (
          interruptCalls > 0 &&
          readManagedRuntimeStatus(m, session).snapshot?.state === 'idle'
        ) {
          break;
        }
        await Bun.sleep(20);
      }
    })();

    const [interruptRes, sendNowRes] = await Promise.all([
      interruptPromise,
      sendNowPromise,
    ]);
    await tickDriver;
    expect(interruptRes.accepted).toBe(true);
    expect(sendNowRes.accepted).toBe(true);
    expect(interruptCalls).toBe(1);
    expect(deliveryWakes).toBeGreaterThan(wakesBefore);

    // 4. message.pending immediately places B urgent now (defer: false) AHEAD of queued A (defer: true).
    const pendingPriority = await operations.messagePending(
      { target },
      svc,
      AbortSignal.timeout(5_000),
    );
    expect(pendingPriority.items.map((i) => i.body)).toEqual([
      'B urgent now',
      'queued A',
    ]);

    // 5. Turn 1 is now idle -> next delivery dispatches B urgent now FIRST, NOT queued A!
    await waitForCondition(
      () => readManagedRuntimeStatus(m, session).snapshot?.state === 'idle',
    );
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
    await waitForCondition(
      () =>
        startedPrompts.length === 2 &&
        readManagedRuntimeStatus(m, session).snapshot?.state === 'idle',
    );
    expect(startedPrompts[1]).toBe('B urgent now');

    // 6. Next delivery settles Turn 2 and dispatches queued A into Turn 3 without loss.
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
    await waitForCondition(
      () =>
        startedPrompts.length === 3 &&
        readManagedRuntimeStatus(m, session).snapshot?.state === 'idle',
    );
    expect(startedPrompts[2]).toBe('queued A');

    // Settle final pickup and confirm message.pending is now empty.
    await deliverNativeRuntimePending(
      m,
      session,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
    );
    const pendingFinal = await operations.messagePending(
      { target },
      svc,
      AbortSignal.timeout(5_000),
    );
    expect(pendingFinal.items).toEqual([]);
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
