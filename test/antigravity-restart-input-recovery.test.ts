import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { loadCursors, saveCursors } from '../src/chat/cursors.ts';
import { managedPeer, managedPeerKey } from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { nativePickupSettled } from '../src/chat/pickupSettled.ts';
import { armPickup } from '../src/chat/turnProgress.ts';
import { readControlNative } from '../src/control/nativeFeed.ts';
import { readRuntimeInput, writeRuntimeInput } from '../src/runtime/input.ts';
import {
  ManagedRuntimeStatusWriter,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

test('AntigravityOwner.open recovers mid-turn accepted input so daemon settles pickup and delivers next mail', async () => {
  const f = antigravityFixture();
  const m = { ...f.m, chatEnabled: true };
  let owner: AntigravityOwner | undefined;
  try {
    // First boot establishes the exact nativeSession id and writes a real status.json.
    const first = new AntigravityOwner(m, f.session, async () => undefined);
    await first.open();
    const session = first.identity;
    await appendSession(m, session);
    const firstSnapshot = readManagedRuntimeStatus(m, session).snapshot;
    expect(firstSnapshot).not.toBeNull();
    await first.close();

    const msg1 = '11111111-1111-4111-8111-111111111111';
    const msg2 = '22222222-2222-4222-8222-222222222222';
    const now = Date.now();
    const peer = managedPeer(m.rcPrefix, session);
    const key = managedPeerKey(peer);

    // Simulate a turn killed mid-flight: status.json still shows `inProgress`, input.json is `accepted` without `terminal`.
    const writer = new ManagedRuntimeStatusWriter(m, session);
    if (firstSnapshot === null) throw new Error('expected initial snapshot');
    await writer.write({
      ...firstSnapshot,
      connected: true,
      state: 'working',
      turn: {
        id: msg1,
        status: 'inProgress',
        startedAt: new Date(now - 5_000).toISOString(),
      },
    });
    await writeRuntimeInput(m, session, {
      messageId: msg1,
      nativeId: msg1,
      text: 'first message',
      phase: 'accepted',
      turnId: msg1,
    });

    // Negative control: while the turn is genuinely live & inProgress, nativePickupSettled is false.
    const cursors = loadCursors(m);
    appendMessage(m, {
      v: 2,
      id: msg1,
      ts: new Date(now - 5_000).toISOString(),
      from: { kind: 'cli', source: 'stitchmux', machine: m.rcPrefix },
      to: peer,
      body: 'first message',
      task: null,
      defer: false,
      onBehalfOf: null,
      notBefore: null,
    });
    appendMessage(m, {
      v: 2,
      id: msg2,
      ts: new Date(now - 1_000).toISOString(),
      from: { kind: 'cli', source: 'stitchmux', machine: m.rcPrefix },
      to: peer,
      body: 'second message after restart',
      task: null,
      defer: false,
      onBehalfOf: null,
      notBefore: null,
    });
    const ledger = loadLedger(m);
    const firstIndex = ledger.findIndex((slot) => slot?.id === msg1);
    const firstMsg = firstIndex >= 0 ? ledger[firstIndex] : null;
    if (!firstMsg) throw new Error('missing first slot');
    armPickup(
      cursors,
      key,
      { msg: firstMsg, idx: firstIndex },
      new Date(now - 5_000).toISOString(),
      {
        native: { phase: 'accepted', turnId: msg1 },
      },
    );
    await saveCursors(m, cursors);

    const activePickup = cursors.pickups[key];
    if (!activePickup) throw new Error('missing pickup');
    expect(
      nativePickupSettled(
        session,
        activePickup,
        readRuntimeInput(m, session),
        readManagedRuntimeStatus(m, session),
      ),
    ).toBe(false);

    // Restarted owner starts fresh with no in-flight ACP turn.
    owner = new AntigravityOwner(m, session, async () => undefined);
    await owner.open();

    const recoveredInput = readRuntimeInput(m, session);
    expect(recoveredInput).toMatchObject({
      messageId: msg1,
      phase: 'accepted',
      terminal: 'interrupted',
    });
    const liveRead = readManagedRuntimeStatus(m, session);
    expect(liveRead.status).toBe('live');
    expect(liveRead.snapshot?.state).toBe('idle');
    expect(liveRead.snapshot?.turn).toMatchObject({ id: msg1, status: 'interrupted' });

    const nativeSnap = readControlNative(m, peer, null);
    expect(
      nativeSnap.baseline.some(
        (item) =>
          item.kind === 'terminal' &&
          item.turnId === msg1 &&
          item.status === 'interrupted',
      ),
    ).toBe(true);

    // Daemon delivery loop settles msg1's pickup and immediately queues msg2.
    const nextCursors = loadCursors(m);
    const delivered = await deliverNativeRuntimePending(
      m,
      session,
      ledger,
      nextCursors,
      new Set(),
      false,
      Date.now(),
    );
    expect(delivered).toBe(1);
    expect(readRuntimeInput(m, session)).toMatchObject({
      messageId: msg2,
      phase: 'queued',
    });
  } finally {
    await owner?.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner.open preserves completed status and keeps dispatching as uncertain', async () => {
  const f = antigravityFixture();
  const m = { ...f.m, chatEnabled: true };
  let owner: AntigravityOwner | undefined;
  let owner2: AntigravityOwner | undefined;
  try {
    const first = new AntigravityOwner(m, f.session, async () => undefined);
    await first.open();
    const session = first.identity;
    await appendSession(m, session);
    const peer = managedPeer(m.rcPrefix, session);
    const firstSnapshot = readManagedRuntimeStatus(m, session).snapshot;
    if (firstSnapshot === null) throw new Error('expected initial snapshot');
    await first.close();

    // Case 1: completed turn without `input.terminal` (e.g. upgraded from older owner) preserves `completed` without fake `interrupted`.
    const doneMsg = '33333333-3333-4333-8333-333333333333';
    const writer = new ManagedRuntimeStatusWriter(m, session);
    await writer.write({
      ...firstSnapshot,
      connected: true,
      state: 'idle',
      turn: { id: doneMsg, status: 'completed', startedAt: new Date().toISOString() },
    });
    await writeRuntimeInput(m, session, {
      messageId: doneMsg,
      nativeId: doneMsg,
      text: 'already finished',
      phase: 'accepted',
      turnId: doneMsg,
    });

    owner = new AntigravityOwner(m, session, async () => undefined);
    await owner.open();
    expect(readRuntimeInput(m, session)).toMatchObject({
      messageId: doneMsg,
      phase: 'accepted',
      terminal: 'completed',
    });
    const nativeSnap = readControlNative(m, peer, null);
    expect(
      nativeSnap.baseline.some(
        (item) =>
          item.kind === 'terminal' &&
          item.turnId === doneMsg &&
          item.status === 'interrupted',
      ),
    ).toBe(false);
    await owner.close();
    owner = undefined;

    // Case 2 (negative control): dispatching interrupted before acceptance stays `uncertain` with no terminal.
    const inflightMsg = '44444444-4444-4444-8444-444444444444';
    await writeRuntimeInput(m, session, {
      messageId: inflightMsg,
      nativeId: inflightMsg,
      text: 'interrupted before ack',
      phase: 'dispatching',
    });
    owner2 = new AntigravityOwner(m, session, async () => undefined);
    await owner2.open();
    const afterDispatching = readRuntimeInput(m, session);
    expect(afterDispatching?.phase).toBe('uncertain');
    expect(afterDispatching?.terminal).toBeUndefined();
  } finally {
    await owner?.close();
    await owner2?.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('nativePickupSettled settles when a later completed autonomous turn supersedes status.turn, not an older turn', async () => {
  const f = antigravityFixture();
  const m = { ...f.m, chatEnabled: true };
  try {
    const first = new AntigravityOwner(m, f.session, async () => undefined);
    await first.open();
    const session = first.identity;
    const baseSnapshot = readManagedRuntimeStatus(m, session).snapshot;
    if (baseSnapshot === null) throw new Error('expected initial snapshot');
    await first.close();

    const msgId = '55555555-5555-4555-8555-555555555555';
    const injectedAt = '2026-11-29T12:25:00.000Z';
    const pickup = {
      messageId: msgId,
      injectedAt,
      ledgerIndex: 0,
      conditional: true,
      native: { phase: 'accepted' as const, turnId: msgId },
    };
    const input = {
      messageId: msgId,
      nativeId: msgId,
      text: 'queued message',
      phase: 'accepted' as const,
      turnId: msgId,
      kind: 'message' as const,
      continuations: [],
    };

    // Negative control: an older completed turn from BEFORE pickup.injectedAt must NOT settle the pickup.
    const olderTurnRead = {
      protocol: 1 as const,
      status: 'live' as const,
      reason: null,
      snapshot: {
        ...baseSnapshot,
        connected: true,
        state: 'idle' as const,
        turn: {
          id: 'earlier-turn',
          status: 'completed' as const,
          startedAt: '2026-11-29T12:24:55.000Z',
        },
      },
    };
    expect(nativePickupSettled(session, pickup, input, olderTurnRead)).toBe(false);

    // Positive control: a later autonomous turn started AFTER pickup.injectedAt and finished settles the pickup.
    const laterAutoTurnRead = {
      protocol: 1 as const,
      status: 'live' as const,
      reason: null,
      snapshot: {
        ...baseSnapshot,
        connected: true,
        state: 'idle' as const,
        turn: {
          id: 'auto:12345678:1',
          status: 'completed' as const,
          startedAt: '2026-11-29T12:25:03.000Z',
          autonomous: true,
          wakeupReason: 'background-task' as const,
        },
      },
    };
    expect(nativePickupSettled(session, pickup, input, laterAutoTurnRead)).toBe(true);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
