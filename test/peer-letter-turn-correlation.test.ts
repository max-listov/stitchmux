import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OwnedCodexSnapshotSchema } from '../src/agent/codex/owned/schema.ts';
import { OwnedCodexStatusWriter } from '../src/agent/codex/owned/status.ts';
import {
  appGrantPrincipal,
  codexAppPeer,
  managedPeer,
  managedPeerKey,
  servicePrincipal,
} from '../src/chat/identity.ts';
import type { NativeContinuation } from '../src/chat/messageOperationSchema.ts';
import {
  advanceMessageOperation,
  prepareMessageOperation,
  readMessageJournal,
} from '../src/chat/messageOperationStore.ts';
import { ChatCursorsSchema } from '../src/chat/messageSchema.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { ContentProducer } from '../src/content/producer.ts';
import { issueAppGrant, revokeAppGrant } from '../src/control/grants/store.ts';
import { readMessageOperation } from '../src/control/messageOperation.ts';
import { readControlNative } from '../src/control/nativeFeed.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { controlNativeStreamFrame } from '../src/control/schema/nativeStreamContract.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { appendOutbound } from '../src/fleet/outbox.ts';
import {
  inputTurnId,
  readRuntimeInput,
  writeRuntimeInput,
} from '../src/runtime/input.ts';
import {
  NATIVE_RUNTIME_TTL_MS,
  type NativeSnapshot,
  type NativeTurn,
} from '../src/runtime/projectionSchema.ts';
import { ManagedRuntimeSnapshotSchema } from '../src/runtime/schema.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../src/types.ts';
import {
  makeChatMessage,
  makeCli,
  makeMachine,
  makePeer,
  makeSession,
} from './helpers.ts';

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type ManagedRuntimeKind = 'codex' | 'claude' | 'opencode' | 'custom' | 'antigravity';

function makeNativeSession(
  runtime: ManagedRuntimeKind,
  overrides: Partial<Session> = {},
): Session {
  const nativeId =
    runtime === 'codex'
      ? (overrides.uuid ?? crypto.randomUUID())
      : runtime === 'opencode'
        ? `ses_${crypto.randomUUID().slice(0, 12)}`
        : runtime === 'claude'
          ? crypto.randomUUID()
          : `native-${runtime}-${crypto.randomUUID().slice(0, 8)}`;
  return makeSession({
    name: `agent-${runtime}`,
    agent: runtime,
    runtime: runtime === 'codex' ? 'app-server' : 'native',
    registrationGeneration: crypto.randomUUID(),
    chatEnabled: true,
    ...(runtime === 'codex' ? { uuid: nativeId } : {}),
    ...(runtime === 'codex'
      ? {}
      : { nativeSession: { runtime, id: nativeId, version: '1.0.0' } }),
    ...overrides,
  });
}

async function createRuntimeFixture(
  runtime: ManagedRuntimeKind,
  overrides: Partial<Session> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-peer-corr-'));
  roots.push(root);
  const m: MachineConfig = makeMachine({
    stateDir: root,
    rcPrefix: 'host-a',
    chatEnabled: true,
  });
  const s = makeNativeSession(runtime, { dir: root, ...overrides });
  await writeSessionsUnlocked(m, [s]);
  const generation = crypto.randomUUID();
  const codexWriter = runtime === 'codex' ? new OwnedCodexStatusWriter(m, s.name) : null;
  const statusWriter = runtime === 'codex' ? null : new ManagedRuntimeStatusWriter(m, s);
  const content = new ContentProducer(m, s, generation);
  await content.writer.flushPending();
  let seq = 0;

  const publishStatus = async (
    state: NativeSnapshot['state'],
    turn: NativeTurn | null = null,
  ): Promise<void> => {
    const now = Date.now();
    seq += 1;
    const base = {
      protocol: 1 as const,
      provider: runtime,
      machine: m.rcPrefix,
      session: s.name,
      threadId: s.uuid,
      generation,
      sequence: seq,
      pid: process.pid,
      providerPid: process.pid,
      version: '1.0.0',
      connected: true,
      state,
      reason: null,
      observedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
      turn,
      events: [],
      nativeSequence: 0,
      nativeItems: [],
      pendingRequests: [],
      nativeSelection: null,
    };
    if (codexWriter !== null) {
      await codexWriter.write(
        OwnedCodexSnapshotSchema.parse({ ...base, provider: 'codex' }),
      );
      return;
    }
    await statusWriter?.write(
      ManagedRuntimeSnapshotSchema.parse({
        ...base,
        registrationGeneration: s.registrationGeneration,
        nativeSession: s.nativeSession,
      }),
    );
  };

  await publishStatus('idle', null);
  const target = managedPeer(m.rcPrefix, s);
  const recipientKey = managedPeerKey(target);
  return { m, s, target, recipientKey, generation, publishStatus, content };
}

function makeContinuation(parentTurnId: string, turnId: string): NativeContinuation {
  return {
    requestId: `req-${turnId}`,
    parentTurnId,
    responseOperationId: crypto.randomUUID(),
    responseFingerprint: 'f'.repeat(64),
    turnId,
    decision: 'accept',
  };
}

describe('peer-letter turn correlation across managed runtimes', () => {
  for (const runtime of [
    'codex',
    'claude',
    'opencode',
    'custom',
  ] satisfies ManagedRuntimeKind[]) {
    test(`${runtime}: peer letter from managed sender correlates messageId -> turnId + continuations for service and scoped app-grant`, async () => {
      const f = await createRuntimeFixture(runtime, { appNamespace: 'workspace-ui' });
      const sender = makePeer({
        machine: 'host-b',
        agent: 'antigravity',
        session: 'agent-sender',
      });
      const msg = makeChatMessage({
        from: sender,
        to: f.target,
        body: 'Please run the verification step.',
        // As letters are sent by default: it waits for the turn to end.
        defer: true,
      });
      const cursors = ChatCursorsSchema.parse({});
      const opRequest = {
        target: f.target,
        registrationGeneration: f.s.registrationGeneration ?? '',
        messageId: msg.id,
      };
      const localService = servicePrincipal(f.m.rcPrefix, 'local');
      const remoteService = servicePrincipal('host-b', 'declared-service');
      const localCli = makeCli(f.m.rcPrefix);
      const issued = await issueAppGrant(f.m, {
        appId: 'ui-app',
        scope: 'owned-only',
        appNamespace: 'workspace-ui',
        allowedWorkspaces: [f.s.dir],
        operations: ['message.operation', 'native.read'],
      });
      const scopedGrant = appGrantPrincipal(
        f.m.rcPrefix,
        issued.grant.grantId,
        issued.grant.appId,
        issued.grant.appNamespace,
      );

      // 1. While session is busy, peer letter is held and already visible as `queued` with hold.
      await f.publishStatus('working', {
        id: 'prior-turn-0',
        status: 'inProgress',
        startedAt: new Date().toISOString(),
      });
      expect(
        await deliverNativeRuntimePending(f.m, f.s, [msg], cursors, new Set(), false),
      ).toBe(0);
      const heldRead = readMessageOperation(f.m, localService, opRequest);
      expect(heldRead.outcome).toBe('available');
      expect(heldRead.evidence).toMatchObject({
        state: 'queued',
        turnId: null,
        hold: { kind: 'working' },
      });

      // 2. Session goes idle -> daemon dispatches peer letter into `input.json`.
      await f.publishStatus('idle', null);
      expect(
        await deliverNativeRuntimePending(f.m, f.s, [msg], cursors, new Set(), false),
      ).toBe(1);
      const queuedInput = readRuntimeInput(f.m, f.s);
      expect(queuedInput).not.toBeNull();
      expect(queuedInput?.messageId).toBe(msg.id);
      expect(queuedInput?.phase).toBe('queued');
      expect(readMessageOperation(f.m, localService, opRequest).evidence).toMatchObject({
        state: 'queued',
        turnId: null,
      });

      // While live owner is actively dispatching `input.json`, state remains `queued` (never false `uncertain`).
      if (!queuedInput) throw new Error('expected queued runtime input');
      await writeRuntimeInput(f.m, f.s, {
        ...queuedInput,
        phase: 'dispatching',
        dispatchedAt: new Date().toISOString(),
      });
      expect(readMessageOperation(f.m, localService, opRequest).evidence).toMatchObject({
        state: 'queued',
        turnId: null,
      });

      // 3. Runtime accepts the input with a runtime-native turnId distinct from messageId.
      const nativeTurnId =
        runtime === 'codex'
          ? '01a065fc-0c28-7670-a201-3a13b8dc7b59'
          : (queuedInput?.nativeId ?? 'native-turn-1');
      if (runtime === 'codex' || runtime === 'opencode') {
        expect(nativeTurnId).not.toBe(msg.id);
      }
      const continuationTurnId =
        runtime === 'codex'
          ? '01a065fc-0c28-7670-a201-3a13b8dc7b60'
          : `${nativeTurnId}-cont-1`;
      const continuation = makeContinuation(nativeTurnId, continuationTurnId);
      if (!queuedInput) throw new Error('expected queued runtime input');
      await writeRuntimeInput(f.m, f.s, {
        ...queuedInput,
        phase: 'accepted',
        ...(runtime === 'codex' ? { turnId: nativeTurnId } : {}),
        continuations: [continuation],
      });
      await f.publishStatus('working', {
        id: continuationTurnId,
        status: 'inProgress',
        startedAt: new Date().toISOString(),
      });

      // Zero-latency read BEFORE the next delivery tick: service (local + remote), local CLI,
      // scoped App Grant, and original peer sender all observe the exact turnId + continuations.
      for (const reader of [localService, remoteService, localCli, scopedGrant, sender]) {
        const res = readMessageOperation(f.m, reader, opRequest);
        expect(res.outcome).toBe('available');
        expect(res.evidence).toMatchObject({
          state: 'admitted',
          nativeSession: { runtime },
          turnId: nativeTurnId,
          continuations: [continuation],
          expiresAt: null,
        });
      }

      // `native.read` and stream framing expose `turn.messageId` for both parent and continuation turns.
      const liveNative = readControlNative(f.m, f.target, null);
      expect(liveNative.turn).toMatchObject({
        id: continuationTurnId,
        status: 'inProgress',
        messageId: msg.id,
      });
      const streamFrame = controlNativeStreamFrame(liveNative);
      expect(JSON.parse(streamFrame.data).turn?.messageId).toBe(msg.id);

      // 4. Turn finishes and delivery reaps it -> durable completed receipt survives later inputs.
      await writeRuntimeInput(f.m, f.s, {
        ...queuedInput,
        phase: 'accepted',
        ...(runtime === 'codex' ? { turnId: nativeTurnId } : {}),
        continuations: [continuation],
        terminal: 'completed',
      });
      await f.publishStatus('idle', {
        id: continuationTurnId,
        status: 'completed',
        startedAt: new Date().toISOString(),
      });
      expect(
        await deliverNativeRuntimePending(f.m, f.s, [msg], cursors, new Set(), false),
      ).toBe(0);

      // Overwrite `input.json` with a later unrelated turn to prove receipt durability.
      await writeRuntimeInput(f.m, f.s, {
        messageId: crypto.randomUUID(),
        nativeId: 'later-turn-2',
        text: 'later prompt',
        phase: 'accepted',
        turnId: 'later-turn-2',
      });

      const completed = readMessageOperation(f.m, localService, opRequest);
      expect(completed.outcome).toBe('available');
      expect(completed.evidence).toMatchObject({
        state: 'completed',
        nativeSession: { runtime },
        turnId: nativeTurnId,
        continuations: [continuation],
      });
      expect(completed.evidence?.expiresAt).not.toBeNull();
      expect(JSON.stringify(completed)).not.toContain('principal');
      expect(readMessageJournal(f.m, f.s)?.records[0]?.visibility).toBe('session');

      // Native snapshot still resolves `turn.messageId` from durable receipts even after input.json moved on.
      const postNative = readControlNative(f.m, f.target, null);
      expect(postNative.turn?.messageId).toBe(msg.id);
    });
  }

  test('codex-app peer sender gets session-visible turn correlation', async () => {
    const f = await createRuntimeFixture('codex', { appNamespace: 'workspace-ui' });
    const sender = codexAppPeer('host-b', crypto.randomUUID(), 'Desktop Thread');
    const msg = makeChatMessage({
      from: sender,
      to: f.target,
      body: 'Check status from desktop app.',
    });
    const cursors = ChatCursorsSchema.parse({});
    expect(
      await deliverNativeRuntimePending(f.m, f.s, [msg], cursors, new Set(), false),
    ).toBe(1);
    const queued = readRuntimeInput(f.m, f.s);
    if (!queued) throw new Error('expected queued runtime input');
    const codexTurnId = '01a06546-2449-7341-803e-91d7417cbb8f';
    await writeRuntimeInput(f.m, f.s, {
      ...queued,
      phase: 'accepted',
      turnId: codexTurnId,
      terminal: 'completed',
    });
    await f.publishStatus('idle', {
      id: codexTurnId,
      status: 'completed',
      startedAt: new Date().toISOString(),
    });
    await deliverNativeRuntimePending(f.m, f.s, [msg], cursors, new Set(), false);

    const res = readMessageOperation(f.m, servicePrincipal(f.m.rcPrefix, 'local'), {
      target: f.target,
      registrationGeneration: f.s.registrationGeneration ?? '',
      messageId: msg.id,
    });
    expect(res.outcome).toBe('available');
    expect(res.evidence).toMatchObject({
      state: 'completed',
      turnId: codexTurnId,
      nativeSession: { runtime: 'codex' },
    });
    expect(readControlNative(f.m, f.target, null).turn?.messageId).toBe(msg.id);
  });

  test('in-flight peer letter without prior receipt still records correlation when accepted', async () => {
    const f = await createRuntimeFixture('codex');
    const sender = makePeer({ machine: 'host-b', session: 'agent-sender' });
    const msg = makeChatMessage({
      from: sender,
      to: f.target,
      body: 'Already in flight',
    });
    const codexTurnId = '01a065ff-0000-7000-8000-000000000001';
    const cursors = ChatCursorsSchema.parse({});
    cursors.delivered[f.recipientKey] = 1;
    cursors.pickups[f.recipientKey] = {
      messageId: msg.id,
      ledgerIndex: 0,
      conditional: false,
      injectedAt: new Date().toISOString(),
      native: { phase: 'intent', turnId: null },
    };
    await writeRuntimeInput(f.m, f.s, {
      messageId: msg.id,
      nativeId: msg.id,
      text: msg.body,
      phase: 'accepted',
      turnId: codexTurnId,
    });
    await f.publishStatus('working', {
      id: codexTurnId,
      status: 'inProgress',
      startedAt: new Date().toISOString(),
    });

    // No `message-receipts.json` existed prior to this tick (e.g. letter dispatched before upgrade).
    expect(readMessageJournal(f.m, f.s)).toBeNull();
    await deliverNativeRuntimePending(f.m, f.s, [msg], cursors, new Set(), false);

    const res = readMessageOperation(f.m, servicePrincipal(f.m.rcPrefix, 'local'), {
      target: f.target,
      registrationGeneration: f.s.registrationGeneration ?? '',
      messageId: msg.id,
    });
    expect(res.outcome).toBe('available');
    expect(res.evidence).toMatchObject({
      state: 'admitted',
      turnId: codexTurnId,
    });
  });

  test('negative controls: Codex bootstrap READY, autonomous wakeups, and command turns never get a messageId binding', async () => {
    const f = await createRuntimeFixture('codex');

    // 1. Codex bootstrap READY turn: no input.json, no message-receipts.json.
    await f.publishStatus('idle', {
      id: '01a06500-boot-7000-8000-000000000000',
      status: 'completed',
      startedAt: new Date().toISOString(),
    });
    const bootstrapSnap = readControlNative(f.m, f.target, null);
    expect(bootstrapSnap.turn).toMatchObject({
      id: '01a06500-boot-7000-8000-000000000000',
      status: 'completed',
    });
    expect(bootstrapSnap.turn?.messageId).toBeUndefined();
    expect(readMessageJournal(f.m, f.s)).toBeNull();

    // 2. Slash command (`kind: 'command'`) in input.json must never be exposed as `turn.messageId`.
    await writeRuntimeInput(f.m, f.s, {
      messageId: crypto.randomUUID(),
      nativeId: 'cmd-turn-1',
      text: '/compact',
      phase: 'accepted',
      turnId: 'cmd-turn-1',
      kind: 'command',
    });
    await f.publishStatus('working', {
      id: 'cmd-turn-1',
      status: 'inProgress',
      startedAt: new Date().toISOString(),
    });
    expect(readControlNative(f.m, f.target, null).turn?.messageId).toBeUndefined();

    // 3. Autonomous wakeup (`autonomous: true`) never borrows a messageId.
    const priorMessageId = crypto.randomUUID();
    await writeRuntimeInput(f.m, f.s, {
      messageId: priorMessageId,
      nativeId: 'auto:wakeup-1',
      text: 'prior message',
      phase: 'accepted',
      turnId: 'auto:wakeup-1',
      kind: 'message',
    });
    await f.publishStatus('working', {
      id: 'auto:wakeup-1',
      status: 'inProgress',
      startedAt: new Date().toISOString(),
      autonomous: true,
      wakeupReason: 'subagent',
    });
    expect(readControlNative(f.m, f.target, null).turn?.messageId).toBeUndefined();
  });

  test('negative controls: foreign/non-existent messageId, non-peer caller isolation, and App Grant scope boundaries fail closed', async () => {
    const f = await createRuntimeFixture('codex', { appNamespace: 'ns-alpha' });
    const sender = makePeer({ machine: 'host-b', session: 'agent-sender' });
    const bystander = makePeer({ machine: 'host-a', session: 'agent-bystander' });
    const peerMsg = makeChatMessage({ from: sender, to: f.target, body: 'Peer note' });
    const cursors = ChatCursorsSchema.parse({});
    await deliverNativeRuntimePending(f.m, f.s, [peerMsg], cursors, new Set(), false);
    const queued = readRuntimeInput(f.m, f.s);
    if (!queued) throw new Error('expected queued input');
    const peerTurnId = '01a065ab-1111-7000-8000-000000000001';
    await writeRuntimeInput(f.m, f.s, {
      ...queued,
      phase: 'accepted',
      turnId: peerTurnId,
      terminal: 'completed',
    });
    await f.publishStatus('idle', {
      id: peerTurnId,
      status: 'completed',
      startedAt: new Date().toISOString(),
    });
    await deliverNativeRuntimePending(f.m, f.s, [peerMsg], cursors, new Set(), false);

    // Non-peer message prepared by remote CLI host-b must stay strictly caller-private.
    const cliFrom = makeCli('host-b');
    const cliMsgId = crypto.randomUUID();
    prepareMessageOperation(f.m, f.s, cliFrom, cliMsgId, 'c'.repeat(64));
    advanceMessageOperation(f.m, f.s, cliMsgId, 'admitted', 'turn-cli-private');

    const allowedGrant = await issueAppGrant(f.m, {
      appId: 'app-alpha',
      scope: 'owned-only',
      appNamespace: 'ns-alpha',
      allowedWorkspaces: [f.s.dir],
      operations: ['message.operation', 'native.read'],
    });
    const foreignGrant = await issueAppGrant(f.m, {
      appId: 'app-beta',
      scope: 'owned-only',
      appNamespace: 'ns-beta',
      allowedWorkspaces: [f.s.dir],
      operations: ['message.operation', 'native.read'],
    });
    const revokedGrant = await issueAppGrant(f.m, {
      appId: 'app-revoked',
      scope: 'owned-only',
      appNamespace: 'ns-alpha',
      allowedWorkspaces: [f.s.dir],
      operations: ['message.operation', 'native.read'],
    });
    await revokeAppGrant(f.m, { grantId: revokedGrant.grant.grantId });

    const allowedGrantPrincipal = appGrantPrincipal(
      f.m.rcPrefix,
      allowedGrant.grant.grantId,
      allowedGrant.grant.appId,
      allowedGrant.grant.appNamespace,
    );
    const foreignGrantPrincipal = appGrantPrincipal(
      f.m.rcPrefix,
      foreignGrant.grant.grantId,
      foreignGrant.grant.appId,
      foreignGrant.grant.appNamespace,
    );
    const revokedGrantPrincipal = appGrantPrincipal(
      f.m.rcPrefix,
      revokedGrant.grant.grantId,
      revokedGrant.grant.appId,
      revokedGrant.grant.appNamespace,
    );

    const peerRequest = {
      target: f.target,
      registrationGeneration: f.s.registrationGeneration ?? '',
      messageId: peerMsg.id,
    };

    // Foreign/non-existent messageId returns unavailable even for local service.
    expect(
      readMessageOperation(f.m, servicePrincipal(f.m.rcPrefix, 'local'), {
        ...peerRequest,
        messageId: crypto.randomUUID(),
      }),
    ).toMatchObject({ outcome: 'unavailable', evidence: null });

    // Unauthorized readers cannot read the peer-letter receipt.
    const unauthorizedReaders: ChatPrincipal[] = [
      bystander,
      makeCli('host-c'),
      foreignGrantPrincipal,
      revokedGrantPrincipal,
    ];
    for (const reader of unauthorizedReaders) {
      expect(readMessageOperation(f.m, reader, peerRequest)).toMatchObject({
        outcome: 'unavailable',
        evidence: null,
      });
    }

    // Non-peer CLI message stays caller-isolated: service, app-grant, and other CLIs get unavailable.
    const cliRequest = {
      target: f.target,
      registrationGeneration: f.s.registrationGeneration ?? '',
      messageId: cliMsgId,
    };
    expect(readMessageOperation(f.m, cliFrom, cliRequest).outcome).toBe('available');
    for (const reader of [
      servicePrincipal(f.m.rcPrefix, 'local'),
      allowedGrantPrincipal,
      makeCli('host-c'),
      makeCli(f.m.rcPrefix),
    ]) {
      expect(readMessageOperation(f.m, reader, cliRequest)).toMatchObject({
        outcome: 'unavailable',
        evidence: null,
      });
    }

    // Transport-level integration via real local control server: verifies service + App Grant scope enforcement.
    const publisher = new ControlPublisher(f.m);
    const control = createControlServer(f.m, publisher);
    const socket = controlSocket(f.m);
    cleanups.push(async () => {
      control.accounts.close();
      control.grantStreams.close();
      await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    });
    const ownerClient = createControlClient({ socket });
    const allowedClient = createControlClient({ socket, grantToken: allowedGrant.token });
    const foreignClient = createControlClient({ socket, grantToken: foreignGrant.token });
    const revokedClient = createControlClient({ socket, grantToken: revokedGrant.token });

    expect(await ownerClient['message.operation'](peerRequest)).toMatchObject({
      outcome: 'available',
      evidence: { state: 'completed', turnId: peerTurnId },
    });
    expect(await allowedClient['message.operation'](peerRequest)).toMatchObject({
      outcome: 'available',
      evidence: { state: 'completed', turnId: peerTurnId },
    });
    expect(
      await allowedClient['native.read']({ target: f.target, cursor: null }),
    ).toMatchObject({
      turn: { id: peerTurnId, messageId: peerMsg.id },
    });
    await expect(foreignClient['message.operation'](peerRequest)).rejects.toMatchObject({
      code: 'IDENTITY_MISMATCH',
    });
    await expect(revokedClient['message.operation'](peerRequest)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  test('the turn an input begins has the id its transcript will say, in message.operation too', async () => {
    const f = await createRuntimeFixture('claude');
    const sender = makePeer({ machine: 'host-b', session: 'agent-peer' });
    const msg = makeChatMessage({ from: sender, to: f.target, body: 'Hello Claude' });
    const cursors = ChatCursorsSchema.parse({});
    await deliverNativeRuntimePending(f.m, f.s, [msg], cursors, new Set(), false);
    const queued = readRuntimeInput(f.m, f.s);
    if (!queued) throw new Error('expected queued input');
    await writeRuntimeInput(f.m, f.s, { ...queued, phase: 'accepted' });

    const res = readMessageOperation(f.m, servicePrincipal(f.m.rcPrefix, 'local'), {
      target: f.target,
      registrationGeneration: f.s.registrationGeneration ?? '',
      messageId: msg.id,
    });
    expect(res.outcome).toBe('available');
    expect(res.evidence?.turnId).toBe(inputTurnId(queued));
    // Claude Code writes the message down under the id it was submitted with.
    expect(res.evidence?.turnId).toBe(msg.id);
  });
});

test('a call of the live feed has the letters it sends: sending while it runs, recorded once it ends', async () => {
  const f = await createRuntimeFixture('claude');
  const from = managedPeer(f.m.rcPrefix, f.s);
  const to = makePeer({ machine: 'host-b', agent: 'claude', session: 'agent-b' });
  const send = (ts: string, body: string) =>
    appendOutbound(f.m, {
      kind: 'msg',
      envelope: makeChatMessage({
        id: crypto.randomUUID(),
        from,
        to,
        body,
        task: 't1',
        ts,
      }),
      result: { ok: true, detail: '' },
    });
  // An earlier letter to the same session, which this call did not send.
  send(new Date(Date.now() - 20_000).toISOString(), 'earlier');
  const input = JSON.stringify({
    command: 'stitchmux msg host-b:agent-b "$(cat text)" --task t1',
  });
  const letters = async (lifecycle: 'running' | 'completed') => {
    f.content.buffer.tool('turn-1', 'call-1', {
      callId: 'call-1',
      name: 'Bash',
      lifecycle,
      outcome: lifecycle === 'completed' ? 'succeeded' : 'unknown',
      exitCode: null,
      input,
    });
    f.content.publish();
    await f.content.writer.flushPending();
    const { baseline, records } = readControlNative(f.m, f.target, null);
    return [...baseline, ...records].find(({ kind }) => kind === 'tool')?.tool?.letters;
  };
  expect(await letters('running')).toMatchObject([
    { state: 'sending', to: 'host-b:agent-b', task: 't1', text: null },
  ]);
  send(new Date().toISOString(), 'ready');
  expect(await letters('completed')).toMatchObject([
    { state: 'accepted', to: 'host-b:agent-b', task: 't1', text: 'ready' },
  ]);
});
