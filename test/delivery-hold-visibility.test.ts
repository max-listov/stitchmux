import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexSession } from 'stitchkit/agent-executor/codex';
import { applyOwnedCodexInput } from '../src/agent/codex/owned/input.ts';
import type { OwnedCodexSnapshot } from '../src/agent/codex/owned/schema.ts';
import { OwnedCodexStatusWriter } from '../src/agent/codex/owned/status.ts';
import { loadCursors, saveRecipientCursor } from '../src/chat/cursors.ts';
import { managedPeer, managedPeerKey } from '../src/chat/identity.ts';
import { STATUS_DIR } from '../src/config/paths.ts';
import { ContentProducer } from '../src/content/producer.ts';
import { isHoldWatchEvent } from '../src/content/read.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { currentControlSnapshot } from '../src/control/schema/runtimeOps.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { MonitoringSnapshotSchema } from '../src/monitoring/schema.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { appendSession } from '../src/session/registry.ts';
import {
  chatHoldFilename,
  clearChatHold,
  readChatHold,
  readDeliveryHold,
  writeChatHold,
} from '../src/session/status.ts';
import type { Session } from '../src/types.ts';
import frames0174 from './fixtures/codex-pane/v0.174.0.json';
import { nativeCatalogFixture } from './fixtures/native-catalog.ts';
import { standIn } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

function nativeSnapshot(
  machine: string,
  session: Session,
  generation: string,
): OwnedCodexSnapshot {
  const now = new Date();
  return {
    protocol: 1,
    provider: 'codex',
    machine,
    session: session.name,
    threadId: session.uuid,
    generation,
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: '0.106.0',
    connected: true,
    state: 'idle',
    reason: null,
    turn: null,
    pendingRequests: [],
    events: [],
    nativeSequence: 0,
    nativeItems: [],
    nativeSelection: null,
    observedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 5_000).toISOString(),
  };
}

test('applyOwnedCodexInput delivers on 0.174.0 empty » composer and records typed input-busy kind on draft', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-hold-codex-'));
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const m = makeMachine({ rcPrefix: 'host-a', stateDir, tmuxBin: process.execPath });
  const session: Session = {
    name: `codex-hold-${crypto.randomUUID().slice(0, 8)}`,
    dir: workspace,
    uuid: crypto.randomUUID(),
    registrationGeneration: crypto.randomUUID(),
    flags: [],
    archived: false,
    resumeText: 'continue',
    agent: 'codex',
    runtime: 'app-server',
    promptModules: [],
    chatEnabled: true,
  };
  await appendSession(m, session);
  privateRuntimeDirectory(managedRuntimeRoot(m, session));
  const messageId = crypto.randomUUID();
  await writeRuntimeInput(m, session, {
    messageId,
    nativeId: messageId,
    phase: 'queued',
    text: 'hello codex 0.174',
  });
  const snap = nativeSnapshot(m.rcPrefix, session, crypto.randomUUID());
  let turnsStarted = 0;
  const executor = {
    readThread: async () => ({
      thread: {
        id: session.uuid,
        name: session.name,
        source: 'cli',
        canAcceptDirectInput: true,
        status: { type: 'idle' as const },
        turns: [],
      },
    }),
    resumeThread: async () => ({
      thread: {
        id: session.uuid,
        name: session.name,
        source: 'cli',
        canAcceptDirectInput: true,
        status: { type: 'idle' as const },
        turns: [],
      },
      model: 'gpt-6.2-astra',
    }),
    listSkills: async () => ({ data: [] }),
    listCollaborationModes: async () => ({ data: [] }),
    listTurns: async () => ({ data: [], nextCursor: null }),
    startTurn: async () => {
      turnsStarted += 1;
      return standIn<Awaited<ReturnType<CodexSession['startTurn']>>>({
        nativeTurnId: 'turn-0174',
      });
    },
  };

  try {
    // Draft frame holds delivery with accurate `input-busy` kind.
    const heldStarted = await applyOwnedCodexInput(m, session, executor, () => snap, {
      sessions: () => [session],
      typing: async () => false,
      gate: async () => true,
      capture: async () => frames0174.draft,
      hold: writeChatHold,
      clearHold: clearChatHold,
    });
    expect(heldStarted).toBe(false);
    expect(turnsStarted).toBe(0);
    expect(readChatHold(session.name)).toMatchObject({
      msgId: messageId,
      kind: 'input-busy',
    });
    expect(readDeliveryHold(session.name)).toMatchObject({
      messageId,
      kind: 'input-busy',
    });

    // Empty 0.174.0 `»` composer between rules delivers cleanly and clears hold.
    const delivered = await applyOwnedCodexInput(m, session, executor, () => snap, {
      sessions: () => [session],
      typing: async () => false,
      gate: async () => true,
      capture: async () => frames0174.idle,
      hold: writeChatHold,
      clearHold: clearChatHold,
    });
    expect(delivered).toBe(true);
    expect(turnsStarted).toBe(1);
    expect(readDeliveryHold(session.name)).toBeNull();
  } finally {
    clearChatHold(session.name);
    rmSync(root, { recursive: true, force: true });
  }
});

test('readDeliveryHold clamps oversized fields and rejects invalid timestamps safely', () => {
  const name = `clamp-hold-${crypto.randomUUID().slice(0, 8)}`;
  const path = join(STATUS_DIR, chatHoldFilename(name));
  mkdirSync(STATUS_DIR, { recursive: true });
  try {
    const now = Date.now();
    writeFileSync(
      path,
      JSON.stringify({
        reason: 'x'.repeat(2_000),
        kind: 'input-busy',
        ts: now,
        since: now - 5_000,
        msgId: 'm'.repeat(500),
      }),
    );
    const clamped = readDeliveryHold(name);
    expect(clamped).not.toBeNull();
    expect(clamped?.reason.length).toBe(512);
    expect(clamped?.messageId?.length).toBe(256);

    writeFileSync(
      path,
      JSON.stringify({
        reason: 'empty id',
        kind: 'menu',
        ts: now,
        since: now,
        msgId: '',
      }),
    );
    expect(readDeliveryHold(name)?.messageId).toBeNull();

    for (const badRecord of [
      { reason: 'huge since', kind: 'other', ts: now, since: 1e20, msgId: 'ok' },
      {
        reason: 'extended future year',
        kind: 'other',
        ts: now,
        since: 1e15,
        msgId: 'ok',
      },
      { reason: 'negative year', kind: 'other', ts: now, since: -1e14, msgId: 'ok' },
      { reason: 'future ts without since', kind: 'other', ts: 1e15, msgId: 'ok' },
    ]) {
      writeFileSync(path, JSON.stringify(badRecord));
      expect(readDeliveryHold(name)).toBeNull();
    }
  } finally {
    clearChatHold(name);
  }
});

test('isHoldWatchEvent matches target hold file and StitchKit atomic staging filenames only', () => {
  const holdFile = 'codex-a.chathold.json';
  expect(isHoldWatchEvent(null, holdFile)).toBe(true);
  expect(isHoldWatchEvent(holdFile, holdFile)).toBe(true);
  expect(isHoldWatchEvent('.stitchkit-0123456789abcdef01234567.tmp', holdFile)).toBe(
    true,
  );
  expect(isHoldWatchEvent('other.chathold.json', holdFile)).toBe(false);
  expect(isHoldWatchEvent('.codex-a.chathold.json.tmp', holdFile)).toBe(false);
});

test('deliveryHold surfaces in watchNative, session.get/watch, and message.send receipt, and clears on release', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-hold-stream-'));
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const m = makeMachine({ rcPrefix: 'host-a', stateDir, tmuxBin: process.execPath });
  const session: Session = {
    name: `stream-hold-${crypto.randomUUID().slice(0, 8)}`,
    dir: workspace,
    uuid: crypto.randomUUID(),
    registrationGeneration: crypto.randomUUID(),
    flags: [],
    archived: false,
    resumeText: 'continue',
    agent: 'codex',
    runtime: 'app-server',
    promptModules: [],
    chatEnabled: true,
    modelSelection: { provider: 'openai', model: 'model-a' },
  };
  await appendSession(m, session);
  const catalog = nativeCatalogFixture(m, session);
  await seedNativeSelection(m, session, {
    runtime: 'codex',
    model: { provider: 'openai', model: 'model-a' },
    mode: 'default',
  });
  const generation = crypto.randomUUID();
  const snap = nativeSnapshot(m.rcPrefix, session, generation);
  const statusWriter = new OwnedCodexStatusWriter(m, session.name);
  await statusWriter.write(snap);
  const producer = new ContentProducer(m, session, generation);
  producer.publish();
  await producer.writer.flushPending();

  const publisher = new ControlPublisher(m);
  const publishMonitoring = () => {
    const nowIso = new Date().toISOString();
    publisher.publish(
      m,
      MonitoringSnapshotSchema.parse({
        protocol: 1,
        version: '0.106.0',
        generation,
        sequence: 1,
        pid: process.pid,
        rcPrefix: m.rcPrefix,
        scope: 'managed',
        observedAt: nowIso,
        generatedAt: nowIso,
        refreshDurationMs: 1,
        maxAgeMs: 10_000,
        limits: { items: 256, bytes: 512 * 1024 },
        omitted: 0,
        idleSleep: {
          enabled: false,
          idleAfterMinutes: 60,
          minAwakePerProfile: 1,
          checkIntervalSeconds: 60,
        },
        sessions: [
          {
            plane: 'managed',
            name: session.name,
            agent: session.agent,
            uuid: session.uuid,
            rc: m.rcPrefix,
            address: `${m.rcPrefix}:${session.name}`,
            dir: session.dir,
            archived: false,
            running: true,
            state: 'idle',
            model: 'gpt-6.2-astra',
            modelReason: null,
            contextPercent: null,
            statusLineRendersPerMinute: null,
            uptimeSeconds: 10,
            startedAt: nowIso,
            lastActivityAt: nowIso,
            turnStartedAt: null,
            step: null,
            atPrompt: null,
            waitingFor: null,
            sleeping: false,
            pinned: false,
            memoryBytes: 1024,
            registrationGeneration: session.registrationGeneration ?? null,
            boundary: null,
            profile: { name: 'default', source: 'default' },
            observedAt: nowIso,
          },
        ],
      }),
    );
  };
  publishMonitoring();

  let wakeObservationCalls = 0;
  let wakeDeliveryCalls = 0;
  const control = createControlServer(m, publisher, undefined, () => m, undefined, {
    wakeObservation: () => {
      wakeObservationCalls += 1;
      publishMonitoring();
    },
    wakeDelivery: () => {
      wakeDeliveryCalls += 1;
    },
  });
  const client = createControlClient({ socket: controlSocket(m) });
  const target = managedPeer(m.rcPrefix, session);
  const abort = new AbortController();

  try {
    // 1. Open watchNative and watch before any hold exists.
    const stream = await client.watchNative.withOptions(
      { target, cursor: null },
      { signal: abort.signal },
    );
    const iter = stream[Symbol.asyncIterator]();
    const initial = (await iter.next()).value;
    expect(initial?.deliveryHold).toBeUndefined();

    const watchStream = await client.watch.withOptions({ signal: abort.signal });
    const watchIter = watchStream[Symbol.asyncIterator]();
    const initialWatch = (await watchIter.next()).value;
    expect(initialWatch?.sessions[0]?.deliveryHold).toBeUndefined();

    // 2. Write a delivery hold: watchNative observes it via the STATUS_DIR watcher (or fallback timer).
    const heldMsgId = crypto.randomUUID();
    await writeChatHold(
      session.name,
      heldMsgId,
      'that Codex pane has unsent text in its composer — delivery waits rather than appending to it',
      'input-busy',
    );
    const heldFrame = (
      await Promise.race([
        iter.next(),
        Bun.sleep(3_000).then(() => {
          throw new Error('watchNative did not deliver hold update within 3s');
        }),
      ])
    ).value;
    expect(heldFrame?.deliveryHold).toMatchObject({
      messageId: heldMsgId,
      kind: 'input-busy',
      reason: expect.stringContaining('unsent text in its composer'),
    });

    // 3. ControlRow (`session.get` & `watch`) surfaces the hold, and stale expiry clears it even for non-live rows.
    publishMonitoring();
    const watchHeld = (await watchIter.next()).value;
    expect(watchHeld?.sessions[0]?.deliveryHold).toMatchObject({
      messageId: heldMsgId,
      kind: 'input-busy',
    });
    const row = await client['session.get']({ target });
    expect(row.deliveryHold).toMatchObject({
      messageId: heldMsgId,
      kind: 'input-busy',
    });
    const currentSnap = publisher.read();
    const stale = currentControlSnapshot(currentSnap, Date.now() + 60_000);
    expect(stale.sessions[0]?.deliveryHold).toBeUndefined();
    const unavailableWithHold = structuredClone(currentSnap);
    if (unavailableWithHold.sessions[0]) {
      unavailableWithHold.sessions[0].availability = 'unavailable';
    }
    expect(
      currentControlSnapshot(unavailableWithHold, Date.now() + 60_000).sessions[0]
        ?.deliveryHold,
    ).toBeUndefined();

    // 4. Fresh message.send receipt sees active hold; duplicate receipt only shows hold when messageId matches.
    const nextMsgId = crypto.randomUUID();
    const communicationAuthorization = {
      basis: 'user-instruction' as const,
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope:
        'Test delivery hold visibility on message.send receipt and duplicate reconciliation',
      userAuthorizationQuote: 'send follow-up message',
      sourceMessageRef: 'host-a:agent-a · user message 2026-12-08 13:00 +04:00',
    };
    const freshReceipt = await client['message.send']({
      target,
      messageId: nextMsgId,
      body: 'follow-up',
      communicationAuthorization,
      registrationGeneration: session.registrationGeneration,
    });
    expect(freshReceipt.duplicate).toBe(false);
    expect(freshReceipt.deliveryHold).toMatchObject({
      messageId: heldMsgId,
      kind: 'input-busy',
    });

    // Duplicate retry of `nextMsgId` while hold is still on `heldMsgId` omits mismatched hold.
    const dupMismatch = await client['message.send']({
      target,
      messageId: nextMsgId,
      body: 'follow-up',
      communicationAuthorization,
      registrationGeneration: session.registrationGeneration,
    });
    expect(dupMismatch.duplicate).toBe(true);
    expect(dupMismatch.deliveryHold).toBeUndefined();

    // When the hold belongs to `nextMsgId`, duplicate retry includes it.
    await writeChatHold(session.name, nextMsgId, 'waiting at menu', 'menu');
    const dupMatch = await client['message.send']({
      target,
      messageId: nextMsgId,
      body: 'follow-up',
      communicationAuthorization,
      registrationGeneration: session.registrationGeneration,
    });
    expect(dupMatch.duplicate).toBe(true);
    expect(dupMatch.deliveryHold).toMatchObject({
      messageId: nextMsgId,
      kind: 'menu',
    });

    // 5. Cancelling a held native letter over the control socket clears `deliveryHold` on both
    //    `watchNative` and `session.get` immediately.
    const heldKey = managedPeerKey(target);
    // `nextMsgId` was already appended by `client['message.send']`; arm its intent pickup + queued mailbox.
    await saveRecipientCursor(m, heldKey, {
      pickup: {
        messageId: nextMsgId,
        injectedAt: new Date().toISOString(),
        ledgerIndex: 0,
        conditional: true,
        native: { phase: 'intent', turnId: null },
      },
    });
    await writeRuntimeInput(m, session, {
      messageId: nextMsgId,
      nativeId: nextMsgId,
      text: 'follow-up',
      phase: 'queued',
    });
    const cancelled = await client['message.cancel']({ messageId: nextMsgId });
    expect(cancelled.outcome).toBe('cancelled');
    expect(loadCursors(m).pickups[heldKey]).toBeUndefined();
    expect(wakeObservationCalls).toBeGreaterThanOrEqual(1);
    expect(wakeDeliveryCalls).toBeGreaterThanOrEqual(1);

    let clearedFrame = (await iter.next()).value;
    if (clearedFrame?.deliveryHold !== undefined) {
      // Intermediate frame from the earlier `menu` hold write may arrive first.
      clearedFrame = (await iter.next()).value;
    }
    expect(clearedFrame?.deliveryHold).toBeUndefined();
    const rowAfterCancel = await client['session.get']({ target });
    expect(rowAfterCancel.deliveryHold).toBeUndefined();
  } finally {
    abort.abort();
    clearChatHold(session.name);
    await catalog.stop(true);
    await client.close();
    control.accounts.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    rmSync(root, { recursive: true, force: true });
  }
});
