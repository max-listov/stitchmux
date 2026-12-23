import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentEngineTurn } from 'stitchkit/agent-executor';
import type { ClaudeSdkSteerTurnInput } from 'stitchkit/agent-executor/claude-sdk';
import { createStubClaudeSdkSession } from 'stitchkit/agent-executor/testing/claude-sdk';
import { z } from 'zod';
import { applySteer, type Mailboxes } from '../src/agent/claude/native/mailboxes.ts';
import { ClaudeNativeOwner } from '../src/agent/claude/native/owner.ts';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import {
  buildClaudeSavedHistory,
  readClaudeSavedHistory,
} from '../src/agent/claude/savedHistory.ts';
import { chatPrincipalKey, managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { nativeTranscriptPath } from '../src/context/claude.ts';
import { RecordedNativeHistorySchema } from '../src/control/schema/native.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { RuntimeInputSchema, writeRuntimeInput } from '../src/runtime/input.ts';
import type {
  ManagedRuntimeRead,
  ManagedRuntimeSnapshot,
} from '../src/runtime/schema.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { readRuntimeSteer, writeRuntimeSteer } from '../src/runtime/steer.ts';
import { nativeRuntimeWake } from '../src/runtime/wake.ts';
import { appendSession } from '../src/session/registry.ts';
import { probeClaudeSteeringTurn } from '../src/steering/claude.ts';
import { type SteeringOperation, SteeringReceiptSchema } from '../src/steering/schema.ts';
import { readNativeSteering, steerNativeTurn } from '../src/steering/service.ts';
import { readSteeringJournal, writeSteeringJournal } from '../src/steering/store.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { imageBytes, pin, upload } from './attachments-fixture.test.ts';
import { inProfile, makeMachine, makeSession } from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  globalThis.__claudeSteerObserved = undefined;
  globalThis.__claudeSteerRelease = undefined;
});

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function claudeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-steer-'));
  roots.push(root);
  const workDir = join(root, 'workspace');
  mkdirSync(workDir, { recursive: true });
  const claudeHome = join(root, 'claude-home');
  mkdirSync(join(claudeHome, 'projects'), { recursive: true });
  const generation = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const session = makeSession({
    name: 'agent-a',
    uuid: threadId,
    dir: workDir,
    agent: 'claude',
    runtime: 'native',
    profile: inProfile(claudeHome),
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: threadId, version: '0.3.346' },
  });
  const m = makeMachine({
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
    projectsDir: join(root, 'default-claude', 'projects'),
    claudeProfiles: { team: claudeHome },
  });
  mkdirSync(m.stateDir, { recursive: true, mode: 0o700 });
  const principal = servicePrincipal('host-a', 'local');
  const target = managedPeer(m.rcPrefix, session);
  const signal = new AbortController().signal;
  return {
    root,
    workDir,
    claudeHome,
    generation,
    threadId,
    session,
    m,
    principal,
    target,
    signal,
  };
}

function makeLiveRead(
  m: MachineConfig,
  session: Session,
  generation: string,
  turnId: string,
  turnStatus: 'inProgress' | 'completed' | 'interrupted' | 'failed',
): ManagedRuntimeRead {
  const projection = new ClaudeNativeProjection();
  projection.connected = true;
  projection.beginTurn(turnId, new Date().toISOString());
  if (turnStatus === 'completed') {
    projection.applyDelta({
      type: 'turn-end',
      turnId,
      itemId: 'end',
      outcome: 'completed',
      raw: { source: 'claude-sdk', type: 'result' },
    });
  } else if (turnStatus === 'interrupted') {
    projection.applyDelta({
      type: 'turn-end',
      turnId,
      itemId: 'end',
      outcome: 'interrupted',
      raw: { source: 'claude-sdk', type: 'result' },
    });
  } else if (turnStatus === 'failed') {
    projection.failActiveTurn('failed');
  }
  const snap: ManagedRuntimeSnapshot = {
    ...projection.snapshot(
      {
        machine: m.rcPrefix,
        session: session.name,
        threadId: session.nativeSession?.id ?? session.uuid,
        generation,
        pid: process.pid,
        providerPid: process.pid,
        version: '0.3.346',
      },
      [],
      false,
    ),
    registrationGeneration: session.registrationGeneration,
    nativeSession: session.nativeSession,
  };
  return { protocol: 1, status: 'live', reason: null, snapshot: snap };
}

function makeOperation(
  m: MachineConfig,
  session: Session,
  generation: string,
  turnId: string,
  operationId: string,
): SteeringOperation {
  const regGen = session.registrationGeneration;
  if (!regGen) throw new Error('expected registrationGeneration');
  const principal = servicePrincipal('host-a', 'local');
  return {
    fingerprint: 'a'.repeat(64),
    principal: chatPrincipalKey(principal),
    phase: 'submitted',
    reason: null,
    receipt: SteeringReceiptSchema.parse({
      protocol: 1,
      operationId,
      target: managedPeer(m.rcPrefix, session),
      registrationGeneration: regGen,
      generation,
      turnId,
      clientUserMessageId: `steer:${operationId}`,
      state: 'submitted',
      recorded: false,
      recordedAt: null,
      turnSettled: false,
      observedAt: new Date().toISOString(),
    }),
  };
}

function makeFakeActiveTurn(): AgentEngineTurn {
  return {
    deltas: {
      async *[Symbol.asyncIterator]() {},
    },
    interrupt: async () => {},
    respond: async () => {},
  };
}

test('runtimeCapabilities advertises turnSteering for native Claude, false for TUI and application-delegated Claude', () => {
  expect(runtimeCapabilities({ agent: 'claude', runtime: 'native' }).turnSteering).toBe(
    true,
  );
  expect(runtimeCapabilities({ agent: 'claude', runtime: 'tui' }).turnSteering).toBe(
    false,
  );
  expect(runtimeCapabilities({ agent: 'claude' }).turnSteering).toBe(false);

  const policy = {
    access: 'read-only' as const,
    readScope: 'host' as const,
    workspace: '/tmp',
    network: false as const,
  };
  const appDelegated = runtimeCapabilities({
    agent: 'claude',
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
      applicationAuthority: {
        target: {
          kind: 'application',
          machine: 'host-a',
          applicationId: 'example-app',
          authorityId: crypto.randomUUID(),
        },
        registrationGeneration: crypto.randomUUID(),
      },
      policy,
    },
  });
  expect(appDelegated.turnSteering).toBe(false);
  expect(appDelegated.approval).toBe(false);
  expect(appDelegated.input).toBe(false);
});

test('applySteer dispatches text + image parts with clientId=operationId, preserves active resolvedFiles, and rejects invalid states', async () => {
  const f = claudeFixture();
  await appendSession(f.m, f.session);
  const attFixture = {
    root: f.root,
    machine: f.m,
    session: f.session,
    principal: f.principal,
    target: f.target,
    signal: f.signal,
  };
  const activeImgBytes = imageBytes('png', 2, 2);
  const steerImgBytes = imageBytes('png', 4, 3);
  const steerRef = await upload(attFixture, steerImgBytes, 'image/png');
  const opId = crypto.randomUUID();
  await pin(attFixture, opId, [steerRef], async () => undefined);

  const projection = new ClaudeNativeProjection();
  projection.connected = true;
  projection.beginTurn('msg_turn_1', new Date().toISOString());

  const resolvedFiles = new Map<string, Uint8Array>([
    ['active-turn-img', new Uint8Array(activeImgBytes)],
  ]);
  const received: ClaudeSdkSteerTurnInput[] = [];
  const errors: unknown[] = [];
  let activeTurn: AgentEngineTurn | null = makeFakeActiveTurn();

  const box: Mailboxes = {
    m: f.m,
    session: f.session,
    sdkSession: createStubClaudeSdkSession({
      steerTurn: async (steerInput) => {
        received.push(steerInput);
        return {
          turnId: steerInput.expectedTurnId ?? 'msg_turn_1',
          clientId: steerInput.clientId ?? crypto.randomUUID(),
        };
      },
    }),
    activeTurn: () => activeTurn,
    projection,
    discovery: {
      m: f.m,
      session: f.session,
      sdkSession: null,
      projection,
      report: async () => {},
    },
    pending: new Map(),
    resolvedFiles,
    publish: async () => {},
    report: async (err) => {
      errors.push(err);
    },
  };

  // 1. Positive text + image steer merges into resolvedFiles without clobbering active turn image.
  await writeRuntimeSteer(f.m, f.session, {
    operationId: opId,
    generation: f.generation,
    turnId: 'msg_turn_1',
    body: 'pivot to tests',
    images: [steerRef],
    phase: 'queued',
    reason: null,
  });
  await applySteer(box);

  expect(readRuntimeSteer(f.m, f.session)).toMatchObject({
    operationId: opId,
    phase: 'submitted',
    reason: null,
  });
  expect(received).toEqual([
    {
      input: [
        { type: 'text', text: 'pivot to tests' },
        { type: 'file', reference: steerRef.id, mediaType: 'image/png' },
      ],
      clientId: opId,
      expectedTurnId: 'msg_turn_1',
    },
  ]);
  expect(resolvedFiles.has('active-turn-img')).toBe(true);
  expect(resolvedFiles.get(steerRef.id)).toEqual(new Uint8Array(steerImgBytes));
  expect(errors).toHaveLength(0);

  // 2. Image-only steer omits any empty text part.
  const imgOnlyOp = crypto.randomUUID();
  const imgOnlyRef = await upload(attFixture, imageBytes('jpeg', 3, 3), 'image/jpeg');
  await pin(attFixture, imgOnlyOp, [imgOnlyRef], async () => undefined);
  await writeRuntimeSteer(f.m, f.session, {
    operationId: imgOnlyOp,
    generation: f.generation,
    turnId: 'msg_turn_1',
    body: '',
    images: [imgOnlyRef],
    phase: 'queued',
    reason: null,
  });
  await applySteer(box);
  expect(received[1]).toEqual({
    input: [{ type: 'file', reference: imgOnlyRef.id, mediaType: 'image/jpeg' }],
    clientId: imgOnlyOp,
    expectedTurnId: 'msg_turn_1',
  });

  // 3. Generation mismatch -> IDENTITY_MISMATCH.
  await writeRuntimeSteer(f.m, f.session, {
    operationId: crypto.randomUUID(),
    generation: crypto.randomUUID(),
    turnId: 'msg_turn_1',
    body: 'stale generation',
    images: [],
    phase: 'queued',
    reason: null,
  });
  await applySteer(box);
  expect(readRuntimeSteer(f.m, f.session)).toMatchObject({
    phase: 'rejected',
    reason: 'IDENTITY_MISMATCH',
  });

  // 4. Turn ID mismatch -> IDENTITY_MISMATCH.
  await writeRuntimeSteer(f.m, f.session, {
    operationId: crypto.randomUUID(),
    generation: f.generation,
    turnId: 'msg_other_turn',
    body: 'stale turn',
    images: [],
    phase: 'queued',
    reason: null,
  });
  await applySteer(box);
  expect(readRuntimeSteer(f.m, f.session)).toMatchObject({
    phase: 'rejected',
    reason: 'IDENTITY_MISMATCH',
  });

  // 5. Inactive turn -> NOT_IDLE.
  activeTurn = null;
  await writeRuntimeSteer(f.m, f.session, {
    operationId: crypto.randomUUID(),
    generation: f.generation,
    turnId: 'msg_turn_1',
    body: 'after turn ended',
    images: [],
    phase: 'queued',
    reason: null,
  });
  await applySteer(box);
  expect(readRuntimeSteer(f.m, f.session)).toMatchObject({
    phase: 'rejected',
    reason: 'NOT_IDLE',
  });

  // 6. SDK steerTurn error rolls back newly staged steer image while preserving active-turn image.
  activeTurn = makeFakeActiveTurn();
  const failOp = crypto.randomUUID();
  const failRef = await upload(attFixture, imageBytes('png', 5, 5), 'image/png');
  await pin(attFixture, failOp, [failRef], async () => undefined);
  box.sdkSession = createStubClaudeSdkSession({
    steerTurn: async () => {
      throw new Error('Cannot steer turn: the active Claude turn was interrupted');
    },
  });
  await writeRuntimeSteer(f.m, f.session, {
    operationId: failOp,
    generation: f.generation,
    turnId: 'msg_turn_1',
    body: 'fail steer',
    images: [failRef],
    phase: 'queued',
    reason: null,
  });
  await applySteer(box);
  expect(readRuntimeSteer(f.m, f.session)).toMatchObject({
    phase: 'rejected',
    reason: 'Cannot steer turn: the active Claude turn was interrupted',
  });
  expect(resolvedFiles.has('active-turn-img')).toBe(true);
  expect(resolvedFiles.has(failRef.id)).toBe(false);
  expect(errors).toHaveLength(1);
  expect(received).toHaveLength(2);
});

test('probeClaudeSteeringTurn proves recorded via findTranscriptInput across queued_command, mergedSendUuids, user.uuid, and fails closed on corrupt JSONL', async () => {
  const f = claudeFixture();
  const transcriptPath = nativeTranscriptPath(f.session, f.m);
  mkdirSync(dirname(transcriptPath), { recursive: true });
  const turnId = 'msg_turn_probe';
  const liveWorking = () =>
    makeLiveRead(f.m, f.session, f.generation, turnId, 'inProgress');
  const liveDone = () => makeLiveRead(f.m, f.session, f.generation, turnId, 'completed');
  const offline = (): ManagedRuntimeRead => ({
    protocol: 1,
    status: 'unavailable',
    reason: null,
    snapshot: null,
  });

  const opQueued = crypto.randomUUID();
  const opMerged = crypto.randomUUID();
  const opDirect = crypto.randomUUID();
  const opAssistantOnly = crypto.randomUUID();
  const opMissing = crypto.randomUUID();

  writeFileSync(
    transcriptPath,
    `${[
      JSON.stringify({
        type: 'user',
        uuid: crypto.randomUUID(),
        message: { role: 'user', content: 'initial' },
      }),
      JSON.stringify({
        type: 'attachment',
        timestamp: '2026-12-21T10:00:01.000Z',
        attachment: {
          type: 'queued_command',
          source_uuid: opQueued,
          prompt: 'mid-turn folded steer',
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: crypto.randomUUID(),
        mergedSendUuids: [crypto.randomUUID(), opMerged],
        message: { role: 'user', content: 'coalesced steer' },
      }),
      JSON.stringify({
        type: 'user',
        uuid: opDirect,
        message: { role: 'user', content: 'direct continuation steer' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: opAssistantOnly,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'assistant reply' }],
        },
      }),
    ].join('\n')}\n`,
  );

  // 1. Mid-turn folded attachment[queued_command].source_uuid proves recorded: true.
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opQueued),
      liveWorking,
    ),
  ).toEqual({ found: true, recorded: true, turnSettled: false });

  // 2. Coalesced user.mergedSendUuids proves recorded: true (even when runtime is offline).
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opMerged),
      offline,
    ),
  ).toEqual({ found: true, recorded: true, turnSettled: false });

  // 3. Direct user.uuid proves recorded: true.
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opDirect),
      liveDone,
    ),
  ).toEqual({ found: true, recorded: true, turnSettled: true });

  // 4. Negative control: assistant uuid cannot falsely prove recorded: true.
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opAssistantOnly),
      liveDone,
    ),
  ).toEqual({ found: true, recorded: false, turnSettled: true });

  // 5. Missing UUID while turn is still working is non-terminal; once settled, proves unrecorded.
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opMissing),
      liveWorking,
    ),
  ).toEqual({ found: true, recorded: false, turnSettled: false });
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opMissing),
      liveDone,
    ),
  ).toEqual({ found: true, recorded: false, turnSettled: true });
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opMissing),
      offline,
    ),
  ).toBeNull();

  // 6. Mailbox rejection proves unrecorded + turnSettled immediately.
  const opRejected = crypto.randomUUID();
  await writeRuntimeSteer(f.m, f.session, {
    operationId: opRejected,
    generation: f.generation,
    turnId,
    body: 'rejected steer',
    images: [],
    phase: 'rejected',
    reason: 'NOT_IDLE',
  });
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opRejected),
      liveWorking,
    ),
  ).toEqual({ found: true, recorded: false, turnSettled: true });

  // 7. Fail-closed control: partial/corrupt JSONL line prevents proving absence even after turn settles.
  appendFileSync(transcriptPath, '{"type":"user","partial":\n');
  expect(
    await probeClaudeSteeringTurn(
      f.m,
      f.session,
      makeOperation(f.m, f.session, f.generation, turnId, opMissing),
      liveDone,
    ),
  ).toBeNull();
});

const FAKE_STEER_SDK = `
export function query({ prompt }) {
  const queue = [];
  let wake = null;
  let closed = false;
  const observed = [];
  globalThis.__claudeSteerObserved = observed;
  let releaseGate = null;
  const push = (item) => {
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve({ value: item, done: false });
    } else {
      queue.push(item);
    }
  };
  const end = () => {
    closed = true;
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve({ value: undefined, done: true });
    }
  };
  (async () => {
    let firstSeen = false;
    for await (const msg of prompt) {
      observed.push(msg);
      if (!firstSeen) {
        firstSeen = true;
        push({
          type: 'stream_event',
          api_message_id: 'm1',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working...' } },
        });
        void new Promise((resolve) => {
          releaseGate = resolve;
          globalThis.__claudeSteerRelease = () => {
            push({
              type: 'result',
              subtype: 'success',
              is_error: false,
              total_cost_usd: 0.01,
              modelUsage: { 'claude-sonnet': { inputTokens: 10, outputTokens: 5 } },
            });
            resolve();
          };
        });
      }
    }
    if (releaseGate) releaseGate();
  })().catch(() => {});
  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (closed) return;
        const next = await new Promise((resolve) => { wake = resolve; });
        if (next.done) return;
        yield next.value;
      }
    },
    initializationResult: async () => ({ hooks_applied: true }),
    supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet', description: '' }],
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => [],
    getContextUsage: async () => ({
      totalTokens: 100,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 0.05,
    }),
    interrupt: async () => {},
    close: () => end(),
  };
}
`;

test('ClaudeNativeOwner + steerNativeTurn deliver mid-turn steer with image via steerTurn, wake via steer.json, and reconcile from transcript', async () => {
  const f = claudeFixture();
  const sdkDir = join(f.root, 'sdk');
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(join(sdkDir, 'sdk.mjs'), FAKE_STEER_SDK);
  const m = makeMachine({
    ...f.m,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  await appendSession(m, f.session);

  const attFixture = {
    root: f.root,
    machine: m,
    session: f.session,
    principal: f.principal,
    target: f.target,
    signal: f.signal,
  };
  const initialImg = await upload(attFixture, imageBytes('png', 2, 2), 'image/png');
  const steerImg = await upload(attFixture, imageBytes('png', 4, 3), 'image/png');
  const firstMsgId = crypto.randomUUID();
  await pin(attFixture, firstMsgId, [initialImg], async () => undefined);

  const owner = new ClaudeNativeOwner(m, f.session, async () => {});
  const wakeAbort = new AbortController();
  const wake = nativeRuntimeWake(m, f.session, wakeAbort.signal);
  await owner.open();
  try {
    await writeRuntimeInput(
      m,
      f.session,
      RuntimeInputSchema.parse({
        messageId: firstMsgId,
        nativeId: 'msg_live_1',
        text: 'start long task',
        images: [initialImg],
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, f.session).snapshot;
      return snap?.state === 'working' && snap.turn?.status === 'inProgress';
    }, 'active Claude turn');
    // Consume prior wake revision so we prove `steer.json` itself triggers wake.changed().
    wake.changed();

    const snap = readManagedRuntimeStatus(m, f.session).snapshot;
    if (!snap?.turn) throw new Error('expected active Claude turn');

    const op1 = crypto.randomUUID();
    const steerInput = {
      target: f.target,
      registrationGeneration: f.generation,
      operationId: op1,
      generation: snap.generation,
      expectedTurnId: snap.turn.id,
      body: 'switch to plan B',
      images: [steerImg],
    };

    let steerWoke = false;
    const pump = (async () => {
      while (!wakeAbort.signal.aborted) {
        await wake.wait(100);
        const changed = wake.changed();
        if (changed) {
          steerWoke = true;
          await owner.tick(true);
        }
      }
    })();

    let receipt1: Awaited<ReturnType<typeof steerNativeTurn>>;
    let receipt2: Awaited<ReturnType<typeof steerNativeTurn>>;
    const op2 = crypto.randomUUID();
    try {
      receipt1 = await steerNativeTurn(
        m,
        f.principal,
        steerInput,
        AbortSignal.timeout(5_000),
      );
      expect(steerWoke).toBe(true);
      expect(receipt1).toMatchObject({
        state: 'submitted',
        recorded: false,
        recordedAt: null,
        turnSettled: false,
        turnId: snap.turn.id,
        clientUserMessageId: `steer:${op1}`,
      });

      // Verify exact SDKUserMessage sent on the open prompt stream (UUID clientId, priority next, text + base64 image).
      const observed = () =>
        z
          .array(
            z.looseObject({
              type: z.string(),
              uuid: z.string(),
              priority: z.string().optional(),
              message: z.looseObject({ content: z.unknown() }),
            }),
          )
          .parse(globalThis.__claudeSteerObserved);
      expect(observed()).toHaveLength(2);
      expect(observed()[0]?.uuid).toBe(firstMsgId);
      expect(observed()[1]).toMatchObject({
        type: 'user',
        uuid: op1,
        priority: 'next',
      });
      const steerContent = z
        .array(z.looseObject({ type: z.string(), text: z.string().optional() }))
        .parse(observed()[1]?.message.content);
      expect(
        steerContent.some(
          (block) => block.type === 'text' && block.text === 'switch to plan B',
        ),
      ).toBe(true);
      expect(steerContent.some((block) => block.type === 'image')).toBe(true);

      // Idempotent retry does not send a duplicate SDKUserMessage.
      const retry = await steerNativeTurn(
        m,
        f.principal,
        steerInput,
        AbortSignal.timeout(5_000),
      );
      expect(retry).toEqual(receipt1);
      expect(observed()).toHaveLength(2);

      // Submit a second steer that will NOT land in the transcript before the turn completes.
      receipt2 = await steerNativeTurn(
        m,
        f.principal,
        {
          target: f.target,
          registrationGeneration: f.generation,
          operationId: op2,
          generation: snap.generation,
          expectedTurnId: snap.turn.id,
          body: 'unrecorded late steer',
          images: [],
        },
        AbortSignal.timeout(5_000),
      );
      expect(receipt2.state).toBe('submitted');
      expect(observed()).toHaveLength(3);
    } finally {
      wakeAbort.abort();
      await pump.catch(() => {
        // the pump was aborted on purpose
      });
    }

    // Write only op1 (as queued_command attachment) into the Claude JSONL transcript.
    const transcriptPath = nativeTranscriptPath(f.session, m);
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      `${[
        JSON.stringify({
          type: 'user',
          uuid: firstMsgId,
          timestamp: '2026-12-21T10:10:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'start long task' }] },
        }),
        JSON.stringify({
          type: 'attachment',
          timestamp: '2026-12-21T10:10:02.000Z',
          attachment: {
            type: 'queued_command',
            source_uuid: op1,
            prompt: 'switch to plan B',
          },
        }),
      ].join('\n')}\n`,
    );

    const checked1 = await readNativeSteering(
      m,
      f.principal,
      { target: f.target, registrationGeneration: f.generation, operationId: op1 },
      AbortSignal.timeout(5_000),
    );
    expect(checked1.operation).toMatchObject({
      state: 'submitted',
      recorded: true,
      turnSettled: false,
    });
    expect(checked1.operation?.recordedAt).not.toBeNull();

    // Release the active turn without recording op2 -> op2 proves turnSettled: true, recorded: false.
    const release = globalThis.__claudeSteerRelease;
    release?.();
    await waitFor(() => {
      const current = readManagedRuntimeStatus(m, f.session).snapshot;
      return current?.turn?.status === 'completed';
    }, 'turn completion');

    const checked2 = await readNativeSteering(
      m,
      f.principal,
      { target: f.target, registrationGeneration: f.generation, operationId: op2 },
      AbortSignal.timeout(5_000),
    );
    expect(checked2.operation).toMatchObject({
      state: 'submitted',
      recorded: false,
      recordedAt: null,
      turnSettled: true,
    });
  } finally {
    wake.close();
    await owner.close();
  }
});

test('Claude savedHistory binds queued_command source_uuid and steered mergedSendUuids without splitting the turn', async () => {
  const f = claudeFixture();
  const turn1Uuid = crypto.randomUUID();
  const steerFolded = crypto.randomUUID();
  const steerMergedA = crypto.randomUUID();
  const steerMergedB = crypto.randomUUID();

  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: turn1Uuid,
      timestamp: '2026-12-21T11:00:00Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Initial request' }] },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-1',
      timestamp: '2026-12-21T11:00:01Z',
      message: {
        id: 'msg_step_1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 100, output_tokens: 20 },
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Read',
            input: { file_path: '/tmp/a' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'attachment',
      timestamp: '2026-12-21T11:00:02Z',
      attachment: {
        type: 'queued_command',
        source_uuid: steerFolded,
        prompt: 'Also check b',
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'u-tool-res',
      timestamp: '2026-12-21T11:00:03Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: steerMergedA,
      mergedSendUuids: [steerMergedA, steerMergedB],
      timestamp: '2026-12-21T11:00:04Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Follow-up steers' }] },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-2',
      timestamp: '2026-12-21T11:00:05Z',
      message: {
        id: 'msg_step_2',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 150, output_tokens: 40 },
        content: [{ type: 'text', text: 'Finished both.' }],
      },
    }),
  ];

  // Even without steering.json, queued_command binds steer:<source_uuid> to currentTurnId.
  const withoutJournal = RecordedNativeHistorySchema.parse(
    buildClaudeSavedHistory(lines),
  );
  expect(withoutJournal.bindings).toContainEqual({
    messageId: `steer:${steerFolded}`,
    turnId: turn1Uuid,
  });

  // With steering.json storing live native turnId (distinct from transcript user.uuid),
  // readClaudeSavedHistory keeps all records under turn1Uuid and binds all steer operations cleanly.
  const transcriptPath = nativeTranscriptPath(f.session, f.m);
  mkdirSync(dirname(transcriptPath), { recursive: true });
  writeFileSync(transcriptPath, `${lines.join('\n')}\n`);
  readSteeringJournal(f.m, f.session);
  writeSteeringJournal(f.m, f.session, {
    registration: f.generation,
    threadId: f.threadId,
    operations: [
      makeOperation(f.m, f.session, f.generation, 'msg_live_turn_1', steerFolded),
      makeOperation(f.m, f.session, f.generation, 'msg_live_turn_1', steerMergedA),
      makeOperation(f.m, f.session, f.generation, 'msg_live_turn_1', steerMergedB),
    ],
  });

  const replayed = RecordedNativeHistorySchema.parse(
    await readClaudeSavedHistory(f.m, f.session),
  );
  expect(replayed.bindings).toEqual([
    { messageId: turn1Uuid, turnId: turn1Uuid },
    { messageId: `steer:${steerFolded}`, turnId: turn1Uuid },
    { messageId: `steer:${steerMergedA}`, turnId: turn1Uuid },
    { messageId: `steer:${steerMergedB}`, turnId: turn1Uuid },
  ]);
  expect(replayed.records.every((record) => record.turnId === turn1Uuid)).toBe(true);
  expect(replayed.records.filter((record) => record.kind === 'terminal')).toHaveLength(1);
  expect(replayed.records.find((record) => record.kind === 'assistant')?.text).toBe(
    'Finished both.',
  );
});
