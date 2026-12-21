import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentEngineTurn, ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriver, AcpSession } from 'stitchkit/agent-executor/acp';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { antigravityTranscriptPath } from '../src/agent/antigravity/transcript.ts';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import {
  readNativeSteering,
  steeringDependencies,
  steerNativeTurn,
} from '../src/steering/service.ts';
import { readSteeringJournal, writeSteeringJournal } from '../src/steering/store.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

const rawDelta = { source: 'acp', type: 'session/update' };

function createFakeAcpDriverFactory() {
  const steeredInputs: Array<readonly unknown[]> = [];
  const waiters: Array<(value: IteratorResult<ExecutorDelta>) => void> = [];
  const queue: ExecutorDelta[] = [];
  let ended = false;

  function pushDelta(delta: ExecutorDelta) {
    const waiter = waiters.shift();
    if (waiter) waiter({ value: delta, done: false });
    else queue.push(delta);
  }
  function endStream() {
    ended = true;
    while (waiters.length > 0) waiters.shift()?.({ value: undefined, done: true });
  }

  const factory = (): AcpDriver =>
    ({
      id: 'acp',
      capabilities: {
        structured: true,
        approvals: true,
        input: false,
        interrupt: true,
        steer: true,
      },
      async open() {
        const nativeThreadId = '11111111-1111-4111-8111-111111111111';
        let activeTurnId = '';
        const session: AcpSession = {
          nativeThreadId,
          providerPid: undefined,
          approvalEnforcement: 'agent-initiated',
          initialized: {
            protocolVersion: 1,
            agentInfo: { name: 'fake-agy', version: '1.6.1' },
            agentCapabilities: { loadSession: true },
          },
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'auto',
              options: [{ value: 'auto', name: 'Auto' }],
            },
          ],
          title: undefined,
          commands: [],
          async setConfigOption() {
            return session.configOptions;
          },
          async respond() {},
          async startTurn({ turnId }) {
            activeTurnId = turnId;
            const turn: AgentEngineTurn = {
              deltas: {
                [Symbol.asyncIterator]() {
                  return {
                    next() {
                      const nextDelta = queue.shift();
                      if (nextDelta !== undefined) {
                        return Promise.resolve({ value: nextDelta, done: false });
                      }
                      if (ended) return Promise.resolve({ value: undefined, done: true });
                      return new Promise((resolve) => waiters.push(resolve));
                    },
                  };
                },
              },
              async interrupt() {
                pushDelta({
                  type: 'turn-end',
                  turnId,
                  itemId: 'end',
                  outcome: 'interrupted',
                  raw: rawDelta,
                });
                endStream();
              },
              async respond() {},
            };
            return turn;
          },
          async steerTurn({ input }) {
            steeredInputs.push(input);
            return { turnId: activeTurnId };
          },
          async close() {
            endStream();
          },
        };
        return session;
      },
    }) as unknown as AcpDriver;

  return { factory, steeredInputs, pushDelta, endStream };
}

test('non-delegated native Antigravity advertises turnSteering while delegated keeps it disabled', () => {
  expect(runtimeCapabilities({ agent: 'antigravity', runtime: 'native' }).turnSteering).toBe(true);
  expect(
    runtimeCapabilities({
      agent: 'antigravity',
      runtime: 'native',
      delegation: {
        requestId: crypto.randomUUID(),
        policyDigest: 'a'.repeat(64),
        parent: {
          target: {
            kind: 'managed',
            source: 'stitchmux',
            machine: 'host-a',
            agent: 'codex',
            session: 'parent-1',
            threadId: crypto.randomUUID(),
          },
          registrationGeneration: crypto.randomUUID(),
        },
        policy: {
          access: 'read-only',
          readScope: 'host',
          workspace: '/tmp',
          network: false,
        },
      },
    }).turnSteering,
  ).toBe(false);
});

test('Antigravity mid-turn steer delivers via ACP steerTurn, reconciles recorded=true from transcript, and ignores duplicate retries', async () => {
  const f = antigravityFixture();
  const fake = createFakeAcpDriverFactory();
  const owner = new AntigravityOwner(f.m, f.session, async () => {}, fake.factory);
  try {
    await owner.open();
    const session = owner.identity;
    await appendSession(f.m, session);

    const transcriptPath = antigravityTranscriptPath(session, f.m);
    if (!transcriptPath) throw new Error('expected transcript path');
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\ninitial prompt\n</USER_REQUEST>' })}\n`,
    );

    const msgId = crypto.randomUUID();
    await writeRuntimeInput(f.m, session, {
      messageId: msgId,
      nativeId: msgId,
      text: 'initial prompt',
      phase: 'queued',
    });
    await owner.tick();

    const snap = readManagedRuntimeStatus(f.m, session).snapshot;
    if (!snap?.turn) throw new Error('expected active Antigravity turn');
    expect(snap.state).toBe('working');
    expect(snap.turn.status).toBe('inProgress');

    const opId = crypto.randomUUID();
    const principal = servicePrincipal('consumer-app', 'local');
    const target = managedPeer(f.m.rcPrefix, session);
    const regGen = session.registrationGeneration;
    if (!regGen) throw new Error('expected registrationGeneration');
    const input = {
      target,
      registrationGeneration: regGen,
      operationId: opId,
      generation: snap.generation,
      expectedTurnId: snap.turn.id,
      body: 'pivot to step two',
      images: [],
    };

    let ticking = true;
    const tickLoop = (async () => {
      while (ticking) {
        await owner.tick();
        await Bun.sleep(10);
      }
    })();
    let receipt: Awaited<ReturnType<typeof steerNativeTurn>>;
    try {
      receipt = await steerNativeTurn(f.m, principal, input, AbortSignal.timeout(5_000));
    } finally {
      ticking = false;
      await tickLoop;
    }

    expect(receipt).toMatchObject({
      state: 'submitted',
      recorded: false,
      recordedAt: null,
      turnSettled: false,
      turnId: snap.turn.id,
      clientUserMessageId: `steer:${opId}`,
    });
    expect(fake.steeredInputs).toHaveLength(1);
    expect(fake.steeredInputs[0]).toEqual([{ type: 'text', text: 'pivot to step two' }]);

    // Idempotent retry before recording does not re-dispatch steerTurn.
    const retry = await steerNativeTurn(f.m, principal, input, AbortSignal.timeout(5_000));
    expect(retry.state).toBe('submitted');
    expect(retry.recorded).toBe(false);
    expect(fake.steeredInputs).toHaveLength(1);

    // Once the steered USER_INPUT lands in transcript.jsonl, steering-operation proves recorded=true.
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\npivot to step two\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>' })}\n`,
    );
    const checked = await readNativeSteering(
      f.m,
      principal,
      { target, registrationGeneration: regGen, operationId: opId },
      AbortSignal.timeout(5_000),
    );
    expect(checked.operation).toMatchObject({
      state: 'submitted',
      recorded: true,
      turnSettled: false,
    });
    expect(checked.operation?.recordedAt).not.toBeNull();
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity ACP steer-refused keeps the active turn alive and marks steering unrecorded', async () => {
  const f = antigravityFixture();
  const fake = createFakeAcpDriverFactory();
  const owner = new AntigravityOwner(f.m, f.session, async () => {}, fake.factory);
  try {
    await owner.open();
    const session = owner.identity;
    await appendSession(f.m, session);

    const msgId = crypto.randomUUID();
    await writeRuntimeInput(f.m, session, {
      messageId: msgId,
      nativeId: msgId,
      text: 'long running task',
      phase: 'queued',
    });
    await owner.tick();

    const snap = readManagedRuntimeStatus(f.m, session).snapshot;
    if (!snap?.turn) throw new Error('expected active Antigravity turn');

    const opId = crypto.randomUUID();
    const principal = servicePrincipal('consumer-app', 'local');
    const target = managedPeer(f.m.rcPrefix, session);
    const regGen = session.registrationGeneration;
    if (!regGen) throw new Error('expected registrationGeneration');
    let ticking = true;
    const tickLoop = (async () => {
      while (ticking) {
        await owner.tick();
        await Bun.sleep(10);
      }
    })();
    try {
      await steerNativeTurn(
        f.m,
        principal,
        {
          target,
          registrationGeneration: regGen,
          operationId: opId,
          generation: snap.generation,
          expectedTurnId: snap.turn.id,
          body: 'rejected mid-turn steer',
          images: [],
        },
        AbortSignal.timeout(5_000),
      );
    } finally {
      ticking = false;
      await tickLoop;
    }

    // Emit non-terminal ACP steer-refused delta: the active turn must remain inProgress!
    fake.pushDelta({
      type: 'error',
      turnId: snap.turn.id,
      itemId: 'steer-refused:2',
      kind: 'unhandled',
      message: 'busy',
      raw: rawDelta,
    } satisfies ExecutorDelta);
    await Bun.sleep(40);
    await owner.tick();

    const duringTurn = readManagedRuntimeStatus(f.m, session).snapshot;
    expect(duringTurn?.state).toBe('working');
    expect(duringTurn?.turn?.status).toBe('inProgress');

    const checked = await readNativeSteering(
      f.m,
      principal,
      { target, registrationGeneration: regGen, operationId: opId },
      AbortSignal.timeout(5_000),
    );
    expect(checked.operation).toMatchObject({
      state: 'submitted',
      recorded: false,
      turnSettled: true,
    });
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity uncertain steer ack promotes phase to submitted immediately when transcript proves recorded=true, and stays uncertain when unrecorded', async () => {
  const f = antigravityFixture();
  const fake = createFakeAcpDriverFactory();
  const owner = new AntigravityOwner(f.m, f.session, async () => {}, fake.factory);
  try {
    await owner.open();
    const session = owner.identity;
    await appendSession(f.m, session);

    const transcriptPath = antigravityTranscriptPath(session, f.m);
    if (!transcriptPath) throw new Error('expected transcript path');
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\ninitial task\n</USER_REQUEST>' })}\n`,
    );

    const msgId = crypto.randomUUID();
    await writeRuntimeInput(f.m, session, {
      messageId: msgId,
      nativeId: msgId,
      text: 'initial task',
      phase: 'queued',
    });
    await owner.tick();

    const snap = readManagedRuntimeStatus(f.m, session).snapshot;
    if (!snap?.turn) throw new Error('expected active Antigravity turn');
    const principal = servicePrincipal('consumer-app', 'local');
    const target = managedPeer(f.m.rcPrefix, session);
    const regGen = session.registrationGeneration;
    if (!regGen) throw new Error('expected registrationGeneration');

    // 1. Positive control: requestSteer returns `uncertain`, but prompt already landed in transcript.
    const recordedOpId = crypto.randomUUID();
    const recordedReceipt = await steerNativeTurn(
      f.m,
      principal,
      {
        target,
        registrationGeneration: regGen,
        operationId: recordedOpId,
        generation: snap.generation,
        expectedTurnId: snap.turn.id,
        body: 'recorded despite lost ack',
        images: [],
      },
      AbortSignal.timeout(5_000),
      {
        ...steeringDependencies,
        requestSteer: async () => {
          appendFileSync(
            transcriptPath,
            `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nrecorded despite lost ack\n</USER_REQUEST>' })}\n`,
          );
          return { phase: 'uncertain', reason: 'native-acceptance-unresolved' };
        },
      },
    );

    expect(recordedReceipt).toMatchObject({
      state: 'submitted',
      recorded: true,
      turnSettled: false,
    });
    expect(recordedReceipt.recordedAt).not.toBeNull();

    const persisted = readSteeringJournal(f.m, session).operations.find(
      (entry) => entry.receipt.operationId === recordedOpId,
    );
    expect(persisted).toMatchObject({
      phase: 'submitted',
      reason: null,
      receipt: { state: 'submitted', recorded: true },
    });

    const reread = await readNativeSteering(
      f.m,
      principal,
      { target, registrationGeneration: regGen, operationId: recordedOpId },
      AbortSignal.timeout(5_000),
    );
    expect(reread.operation).toMatchObject({
      state: 'submitted',
      recorded: true,
      turnSettled: false,
    });

    // 2. Negative control: requestSteer returns `uncertain` and prompt is NOT in transcript -> stays `uncertain`.
    const unrecordedOpId = crypto.randomUUID();
    const unrecordedReceipt = await steerNativeTurn(
      f.m,
      principal,
      {
        target,
        registrationGeneration: regGen,
        operationId: unrecordedOpId,
        generation: snap.generation,
        expectedTurnId: snap.turn.id,
        body: 'never recorded steer',
        images: [],
      },
      AbortSignal.timeout(5_000),
      {
        ...steeringDependencies,
        requestSteer: async () => ({ phase: 'uncertain', reason: 'native-acceptance-unresolved' }),
      },
    );
    expect(unrecordedReceipt).toMatchObject({
      state: 'uncertain',
      recorded: false,
      recordedAt: null,
      turnSettled: false,
    });
    expect(
      (
        await readNativeSteering(
          f.m,
          principal,
          { target, registrationGeneration: regGen, operationId: unrecordedOpId },
          AbortSignal.timeout(5_000),
        )
      ).operation,
    ).toMatchObject({
      state: 'uncertain',
      recorded: false,
      turnSettled: false,
    });

    // 3. Self-heal control: a persisted inconsistent receipt `{ state: 'uncertain', recorded: true }`
    //    written before this fix heals to `submitted` on `readNativeSteering` even when runtime is offline.
    const journal = readSteeringJournal(f.m, session);
    const healedOp = journal.operations.find((entry) => entry.receipt.operationId === recordedOpId);
    if (!healedOp) throw new Error('expected persisted operation');
    healedOp.phase = 'uncertain';
    healedOp.reason = 'native-acceptance-unresolved';
    healedOp.receipt = { ...healedOp.receipt, state: 'uncertain' };
    writeSteeringJournal(f.m, session, journal);

    const healed = await readNativeSteering(
      f.m,
      principal,
      { target, registrationGeneration: regGen, operationId: recordedOpId },
      AbortSignal.timeout(5_000),
      {
        ...steeringDependencies,
        readStatus: () => ({
          protocol: 1,
          status: 'unavailable',
          reason: 'missing',
          snapshot: null,
        }),
      },
    );
    expect(healed.operation).toMatchObject({
      state: 'submitted',
      recorded: true,
    });
    expect(
      readSteeringJournal(f.m, session).operations.find(
        (entry) => entry.receipt.operationId === recordedOpId,
      ),
    ).toMatchObject({
      phase: 'submitted',
      reason: null,
      receipt: { state: 'submitted', recorded: true },
    });

    // 4. Negative control: turn settles without recording the unrecorded steer -> stays `uncertain` + `turnSettled: true`.
    fake.pushDelta({
      type: 'turn-end',
      turnId: snap.turn.id,
      itemId: 'end',
      outcome: 'completed',
      raw: rawDelta,
    } satisfies ExecutorDelta);
    fake.endStream();
    await Bun.sleep(40);
    await owner.tick();

    const settledUnrecorded = await readNativeSteering(
      f.m,
      principal,
      { target, registrationGeneration: regGen, operationId: unrecordedOpId },
      AbortSignal.timeout(5_000),
    );
    expect(settledUnrecorded.operation).toMatchObject({
      state: 'uncertain',
      recorded: false,
      turnSettled: true,
    });
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
