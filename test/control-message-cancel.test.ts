import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExclusiveLockError } from 'stitchkit/files';
import {
  applyOwnedCodexInput,
  type OwnedCodexInputClient,
} from '../src/agent/codex/owned/input.ts';
import type { OwnedCodexSnapshot } from '../src/agent/codex/owned/schema.ts';
import { OwnedCodexStatusWriter } from '../src/agent/codex/owned/status.ts';
import { appendAck, loadAcks } from '../src/chat/ackLog.ts';
import { loadCursors, saveCursors, saveRecipientCursor } from '../src/chat/cursors.ts';
import {
  appGrantPrincipal,
  chatTargetKey,
  cliPrincipal,
  managedPeer,
  managedPeerKey,
  ownerTarget,
} from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import {
  advanceMessageOperation,
  prepareMessageOperation,
  readMessageJournal,
  removeUnadmittedMessageOperation,
} from '../src/chat/messageOperationStore.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { letterState, pickPendingDelivery } from '../src/chat/settlement.ts';
import { mirrorPending } from '../src/chat/telegram.ts';
import { finishPickup } from '../src/chat/turnProgress.ts';
import { settleUndeliverable } from '../src/chat/undeliverable.ts';
import { chatAckPath } from '../src/config/paths.ts';
import { issueAppGrant, revokeAppGrant } from '../src/control/grants/store.ts';
import { cancelControlMessage } from '../src/control/messageCancel.ts';
import { readMessageOperation } from '../src/control/messageOperation.ts';
import { controlRefusal } from '../src/control/operations/refusal.ts';
import {
  clearRuntimeInput,
  readRuntimeInput,
  runtimeInputPath,
  writeRuntimeInput,
} from '../src/runtime/input.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { appendSession } from '../src/session/registry.ts';
import { clearChatHold, readDeliveryHold, writeChatHold } from '../src/session/status.ts';
import type { ChatMessage, MachineConfig, Session } from '../src/types.ts';
import frames0174 from './fixtures/codex-pane/v0.174.0.json';
import { makeMachine, makeSession } from './helpers.ts';

const recipient = makeSession({
  name: 'agent-b',
  uuid: '22222222-2222-4222-8222-222222222222',
});

function setup(): { m: MachineConfig } {
  return {
    m: makeMachine({
      stateDir: mkdtempSync(join(tmpdir(), 'stitchmux-cancel-')),
      tmuxBin: process.execPath,
    }),
  };
}

function makeNativeSession(
  name = `codex-cancel-${crypto.randomUUID().slice(0, 8)}`,
): Session {
  return makeSession({
    name,
    dir: mkdtempSync(join(tmpdir(), 'stitchmux-cancel-ws-')),
    uuid: crypto.randomUUID(),
    agent: 'codex',
    runtime: 'app-server',
    registrationGeneration: crypto.randomUUID(),
    chatEnabled: true,
  });
}

async function seedCodexSession(m: MachineConfig, s: Session): Promise<void> {
  await appendSession(m, s);
  await seedNativeSelection(m, s, {
    runtime: 'codex',
    model: { provider: 'openai', model: 'model-a' },
    mode: 'default',
  });
}

function makeIdleSnapshot(m: MachineConfig, s: Session): OwnedCodexSnapshot {
  const now = new Date();
  return {
    protocol: 1,
    provider: 'codex',
    machine: m.rcPrefix,
    session: s.name,
    threadId: s.uuid,
    generation: crypto.randomUUID(),
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: '0.174.0',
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

const letter = (
  m: MachineConfig,
  from: ChatMessage['from'],
  defer: boolean,
  targetSession: Session = recipient,
): ChatMessage => {
  const message: ChatMessage = {
    v: 2,
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    from,
    to: managedPeer(m.rcPrefix, targetSession),
    body: 'text',
    task: null,
    defer,
    onBehalfOf: null,
    notBefore: null,
    ...(targetSession.registrationGeneration === undefined
      ? {}
      : { registrationGeneration: targetSession.registrationGeneration }),
  };
  appendMessage(m, message);
  return message;
};

test('a waiting letter of the caller is withdrawn, and says so a second time', async () => {
  const { m } = setup();
  const me = cliPrincipal(m.rcPrefix);
  const message = letter(m, me, true);
  expect((await cancelControlMessage(m, { messageId: message.id }, me)).outcome).toBe(
    'cancelled',
  );
  expect(loadAcks(m).get(message.id)).toBe('cancelled');
  // Idempotent, and still the truth: it was cancelled, and asking again does not make it delivered.
  expect((await cancelControlMessage(m, { messageId: message.id }, me)).outcome).toBe(
    'cancelled',
  );
  // And it writes nothing the second time. The ack log is append-only, so a repeat that tombstones
  // again leaves two records of one act — history that reads as two cancellations.
  expect(readFileSync(chatAckPath(m), 'utf8').trim().split('\n')).toHaveLength(1);
});

test('a letter that already arrived says delivered, not cancelled', async () => {
  const { m } = setup();
  const me = cliPrincipal(m.rcPrefix);
  const message = letter(m, me, true);
  appendAck(m, message.id, 'daemon', message.to);
  // Both outcomes suppress future delivery, which is exactly why they must not share a word: a
  // caller rendering this as "cancelled" tells its user the opposite of what happened.
  expect((await cancelControlMessage(m, { messageId: message.id }, me)).outcome).toBe(
    'delivered',
  );
});

test('an undelivered immediate letter can be withdrawn and is skipped by delivery', async () => {
  const { m } = setup();
  const me = cliPrincipal(m.rcPrefix);
  const message = letter(m, me, false);
  expect((await cancelControlMessage(m, { messageId: message.id }, me)).outcome).toBe(
    'cancelled',
  );
  expect(loadAcks(m).get(message.id)).toBe('cancelled');
  const key = chatTargetKey(message.to);
  const acked = new Set(loadAcks(m).keys());
  expect(pickPendingDelivery(loadLedger(m), key, 0, acked, Date.now()).pick).toBeNull();
});

test('an immediate letter already passed by the cursor or armed in a non-native pickup says delivered', async () => {
  const { m } = setup();
  const me = cliPrincipal(m.rcPrefix);
  const passed = letter(m, me, false);
  const armed = letter(m, me, false);
  const key = chatTargetKey(passed.to);
  const cursors = loadCursors(m);
  cursors.delivered[key] = 1;
  cursors.pickups[key] = {
    messageId: armed.id,
    injectedAt: new Date().toISOString(),
    ledgerIndex: 1,
    conditional: false,
  };
  await saveCursors(m, cursors);
  expect((await cancelControlMessage(m, { messageId: passed.id }, me)).outcome).toBe(
    'delivered',
  );
  expect((await cancelControlMessage(m, { messageId: armed.id }, me)).outcome).toBe(
    'delivered',
  );
  expect(loadAcks(m).has(passed.id)).toBe(false);
  expect(loadAcks(m).has(armed.id)).toBe(false);
});

test("another party's letter is refused by name, not reported as missing", async () => {
  const { m } = setup();
  const mine = cliPrincipal(m.rcPrefix);
  const theirs = managedPeer(m.rcPrefix, makeSession({ name: 'agent-c' }));
  const message = letter(m, theirs, true);
  // "unknown" would disguise a permissions answer as a missing one, and send the caller looking for
  // a letter that is sitting right there.
  expect((await cancelControlMessage(m, { messageId: message.id }, mine)).outcome).toBe(
    'not-yours',
  );
  expect(loadAcks(m).has(message.id)).toBe(false);
});

test('a letter this machine never accepted is unknown', async () => {
  const { m } = setup();
  expect(
    (
      await cancelControlMessage(
        m,
        { messageId: crypto.randomUUID() },
        cliPrincipal(m.rcPrefix),
      )
    ).outcome,
  ).toBe('unknown');
});

for (const defer of [true, false]) {
  test(`held native letter (defer=${defer}) under input-busy cancels cleanly, clears hold and receipt, and never starts a turn`, async () => {
    const { m } = setup();
    const s = makeNativeSession();
    await seedCodexSession(m, s);
    // Initialize cursors on empty ledger before appending test mail.
    loadCursors(m);
    const snapshot = makeIdleSnapshot(m, s);
    await new OwnedCodexStatusWriter(m, s.name).write(snapshot);

    const me = cliPrincipal(m.rcPrefix);
    const msg = letter(m, me, defer, s);
    prepareMessageOperation(m, s, me, msg.id, 'a'.repeat(64));
    advanceMessageOperation(m, s, msg.id, 'queued');

    // 1. Daemon arms native intent pickup and writes `input.json` (`phase: 'queued'`).
    const cursors = loadCursors(m);
    const delivered = await deliverNativeRuntimePending(
      m,
      s,
      loadLedger(m),
      cursors,
      new Set(),
      false,
    );
    expect(delivered).toBe(1);
    expect(readRuntimeInput(m, s)?.phase).toBe('queued');
    expect(
      loadCursors(m).pickups[managedPeerKey(managedPeer(m.rcPrefix, s))]?.native?.phase,
    ).toBe('intent');

    // 2. Owner sees draft in Codex 0.174.0 composer -> holds with `input-busy` and starts 0 turns.
    let turnsStarted = 0;
    const executor: OwnedCodexInputClient = {
      readThread: async () => ({
        thread: {
          id: s.uuid,
          name: null,
          source: 'cli',
          status: { type: 'idle' },
          canAcceptDirectInput: true,
          turns: [],
        },
      }),
      resumeThread: async () => ({
        thread: {
          id: s.uuid,
          name: null,
          source: 'cli',
          status: { type: 'idle' },
          canAcceptDirectInput: true,
          turns: [],
        },
        model: 'model-a',
        modelProvider: 'openai',
        reasoningEffort: 'low',
      }),
      listSkills: async () => ({ data: [] }),
      listCollaborationModes: async () => ({
        data: [{ name: 'Default', mode: 'default', model: null, reasoning_effort: null }],
      }),
      listTurns: async () => ({ data: [], nextCursor: null }),
      startTurn: async () => {
        turnsStarted += 1;
        return {
          nativeTurnId: 'turn-should-not-start',
          deltas: (async function* () {})(),
          interrupt: async () => {},
          respond: async () => {},
        };
      },
    };
    try {
      const startedWhileDraft = await applyOwnedCodexInput(
        m,
        s,
        executor,
        () => snapshot,
        {
          sessions: () => [s],
          typing: async () => false,
          gate: async () => true,
          capture: async () => frames0174.draft,
          hold: writeChatHold,
          clearHold: clearChatHold,
        },
      );
      expect(startedWhileDraft).toBe(false);
      expect(turnsStarted).toBe(0);
      expect(readDeliveryHold(s.name)).toMatchObject({
        messageId: msg.id,
        kind: 'input-busy',
      });

      // 3. Cancel the held letter: must report `cancelled` (not `delivered`), clear hold, mailbox,
      //    pickup, and stale `uncertain` operation receipt, and agree with `letterState`.
      const res = await cancelControlMessage(m, { messageId: msg.id }, me);
      expect(res.outcome).toBe('cancelled');
      expect(letterState(msg, 0, loadAcks(m), loadCursors(m))).toBe('cancelled');
      expect(readRuntimeInput(m, s)).toBeNull();
      expect(readDeliveryHold(s.name)).toBeNull();
      expect(
        loadCursors(m).pickups[managedPeerKey(managedPeer(m.rcPrefix, s))],
      ).toBeUndefined();
      const generation = s.registrationGeneration ?? '';
      expect(
        readMessageOperation(m, me, {
          target: managedPeer(m.rcPrefix, s),
          registrationGeneration: generation,
          messageId: msg.id,
        }).outcome,
      ).toBe('unavailable');

      // Idempotent repeat writes no duplicate ack line.
      expect((await cancelControlMessage(m, { messageId: msg.id }, me)).outcome).toBe(
        'cancelled',
      );
      expect(readFileSync(chatAckPath(m), 'utf8').trim().split('\n')).toHaveLength(1);

      // 4. Draft cleared: neither owner nor daemon ever starts a turn for the cancelled letter.
      const startedAfterClear = await applyOwnedCodexInput(
        m,
        s,
        executor,
        () => snapshot,
        {
          sessions: () => [s],
          typing: async () => false,
          gate: async () => true,
          capture: async () => frames0174.idle,
          hold: writeChatHold,
          clearHold: clearChatHold,
        },
      );
      expect(startedAfterClear).toBe(false);
      const redelivered = await deliverNativeRuntimePending(
        m,
        s,
        loadLedger(m),
        loadCursors(m),
        new Set(loadAcks(m).keys()),
        false,
      );
      expect(redelivered).toBe(0);
      expect(turnsStarted).toBe(0);
    } finally {
      clearChatHold(s.name);
    }
  });
}

test('native letter held pre-pickup cancels cleanly and clears hold + queued operation receipt', async () => {
  const { m } = setup();
  const s = makeNativeSession();
  await seedCodexSession(m, s);
  loadCursors(m);
  const me = cliPrincipal(m.rcPrefix);
  const msg = letter(m, me, true, s);
  prepareMessageOperation(m, s, me, msg.id, 'b'.repeat(64));
  advanceMessageOperation(m, s, msg.id, 'queued');
  await writeChatHold(s.name, msg.id, 'native runtime is working', 'working');
  try {
    expect((await cancelControlMessage(m, { messageId: msg.id }, me)).outcome).toBe(
      'cancelled',
    );
    expect(readDeliveryHold(s.name)).toBeNull();
    const generation = s.registrationGeneration ?? '';
    expect(
      readMessageOperation(m, me, {
        target: managedPeer(m.rcPrefix, s),
        registrationGeneration: generation,
        messageId: msg.id,
      }).outcome,
    ).toBe('unavailable');
  } finally {
    clearChatHold(s.name);
  }
});

for (const phase of ['dispatching', 'uncertain', 'accepted'] as const) {
  test(`negative control: native letter already in input phase '${phase}' reports delivered and leaves state intact`, async () => {
    const { m } = setup();
    const s = makeNativeSession();
    await seedCodexSession(m, s);
    const me = cliPrincipal(m.rcPrefix);
    const msg = letter(m, me, true, s);
    const key = managedPeerKey(managedPeer(m.rcPrefix, s));
    await saveRecipientCursor(m, key, {
      pickup: {
        messageId: msg.id,
        injectedAt: new Date().toISOString(),
        ledgerIndex: 0,
        conditional: true,
        native: {
          phase: phase === 'accepted' ? 'accepted' : 'intent',
          turnId: phase === 'accepted' ? 'turn-1' : null,
        },
      },
    });
    await writeRuntimeInput(m, s, {
      messageId: msg.id,
      nativeId: msg.id,
      text: 'text',
      phase,
      ...(phase === 'accepted' ? { turnId: 'turn-1' } : {}),
    });
    expect((await cancelControlMessage(m, { messageId: msg.id }, me)).outcome).toBe(
      'delivered',
    );
    expect(readRuntimeInput(m, s)?.phase).toBe(phase);
    expect(loadCursors(m).pickups[key]?.messageId).toBe(msg.id);
    expect(loadAcks(m).has(msg.id)).toBe(false);
  });
}

test('negative control: corrupt input.json fails closed as delivered without mutating disk', async () => {
  const { m } = setup();
  const s = makeNativeSession();
  await seedCodexSession(m, s);
  loadCursors(m);
  const me = cliPrincipal(m.rcPrefix);
  const msg = letter(m, me, true, s);
  const key = managedPeerKey(managedPeer(m.rcPrefix, s));
  await saveRecipientCursor(m, key, {
    pickup: {
      messageId: msg.id,
      injectedAt: new Date().toISOString(),
      ledgerIndex: 0,
      conditional: true,
      native: { phase: 'intent', turnId: null },
    },
  });
  await writeRuntimeInput(m, s, {
    messageId: msg.id,
    nativeId: msg.id,
    text: 'text',
    phase: 'queued',
  });
  writeFileSync(runtimeInputPath(m, s), '{not-valid-json', { mode: 0o600 });
  expect((await cancelControlMessage(m, { messageId: msg.id }, me)).outcome).toBe(
    'delivered',
  );
  expect(loadCursors(m).pickups[key]?.messageId).toBe(msg.id);
  expect(loadAcks(m).has(msg.id)).toBe(false);
});

test('clearRuntimeInput never removes another message accepted receipt or a queued command entry', async () => {
  const { m } = setup();
  const s = makeNativeSession();
  const prevId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  await writeRuntimeInput(m, s, {
    messageId: prevId,
    nativeId: prevId,
    text: 'done',
    phase: 'accepted',
    turnId: 'turn-prev',
  });
  expect(clearRuntimeInput(m, s, otherId)).toBe(false);
  expect(clearRuntimeInput(m, s, prevId)).toBe(false);
  expect(readRuntimeInput(m, s)?.messageId).toBe(prevId);

  const commandId = crypto.randomUUID();
  await writeRuntimeInput(m, s, {
    messageId: commandId,
    nativeId: commandId,
    text: '/compact',
    kind: 'command',
    phase: 'queued',
  });
  expect(clearRuntimeInput(m, s, commandId)).toBe(false);
  expect(readRuntimeInput(m, s)).toMatchObject({
    messageId: commandId,
    kind: 'command',
    phase: 'queued',
  });
});

test('removeUnadmittedMessageOperation refuses admitted/terminal records with a turnId and removes unadmitted ones', async () => {
  const { m } = setup();
  const s = makeNativeSession();
  await seedCodexSession(m, s);
  const me = cliPrincipal(m.rcPrefix);
  const admittedId = crypto.randomUUID();
  const completedId = crypto.randomUUID();
  const queuedId = crypto.randomUUID();

  prepareMessageOperation(m, s, me, admittedId, '1'.repeat(64));
  advanceMessageOperation(m, s, admittedId, 'admitted', 'turn-admitted');
  prepareMessageOperation(m, s, me, completedId, '2'.repeat(64));
  advanceMessageOperation(m, s, completedId, 'admitted', 'turn-completed');
  advanceMessageOperation(m, s, completedId, 'completed', 'turn-completed');
  prepareMessageOperation(m, s, me, queuedId, '3'.repeat(64));
  advanceMessageOperation(m, s, queuedId, 'queued');

  expect(removeUnadmittedMessageOperation(m, s, admittedId)).toBe(false);
  expect(removeUnadmittedMessageOperation(m, s, completedId)).toBe(false);
  expect(removeUnadmittedMessageOperation(m, s, queuedId)).toBe(true);

  const remaining = readMessageJournal(m, s)?.records.map((r) => r.messageId) ?? [];
  expect(remaining).toContain(admittedId);
  expect(remaining).toContain(completedId);
  expect(remaining).not.toContain(queuedId);
});

test('controlRefusal maps ExclusiveLockError LOCK_TIMEOUT to BUSY', () => {
  const lockErr = new ExclusiveLockError(
    'LOCK_TIMEOUT',
    'native-admission',
    null,
    'timed out',
  );
  expect(() => controlRefusal(lockErr)).toThrow(
    expect.objectContaining({ code: 'BUSY' }),
  );
});

test('app-grant scope check enforces visibility on archived sessions and fails closed for revoked grants', async () => {
  const { m } = setup();
  const archived = makeNativeSession('codex-archived-scope');
  archived.appNamespace = 'app-ns';
  archived.archived = true;
  await seedCodexSession(m, archived);
  const ownerGrant = await issueAppGrant(m, {
    appId: 'app-a',
    scope: 'owned-only',
    appNamespace: 'app-ns',
    allowedWorkspaces: [archived.dir],
    operations: ['message.send', 'message.cancel'],
  });
  const narrowGrant = await issueAppGrant(m, {
    appId: 'app-a',
    scope: 'explicit-bindings',
    appNamespace: 'app-ns',
    allowedWorkspaces: [archived.dir],
    operations: ['message.cancel'],
  });
  const ownerPrincipal = appGrantPrincipal(
    m.rcPrefix,
    ownerGrant.grant.grantId,
    ownerGrant.grant.appId,
    ownerGrant.grant.appNamespace,
  );
  const narrowPrincipal = appGrantPrincipal(
    m.rcPrefix,
    narrowGrant.grant.grantId,
    narrowGrant.grant.appId,
    narrowGrant.grant.appNamespace,
  );
  const msg = letter(m, ownerPrincipal, true, archived);

  // Narrow grant must NOT cancel an archived out-of-scope session's pending letter.
  expect(
    (await cancelControlMessage(m, { messageId: msg.id }, narrowPrincipal)).outcome,
  ).toBe('not-yours');
  expect(loadAcks(m).has(msg.id)).toBe(false);

  // Revoked grant must fail closed even on an archived target session.
  await revokeAppGrant(m, { grantId: ownerGrant.grant.grantId });
  await expect(
    cancelControlMessage(m, { messageId: msg.id }, ownerPrincipal),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(loadAcks(m).has(msg.id)).toBe(false);
});

test('app-grant session scope prevents a narrower grant for the same appId from cancelling out-of-scope session mail', async () => {
  const { m } = setup();
  const s = makeNativeSession();
  s.appNamespace = 'app-ns';
  await seedCodexSession(m, s);
  const ownerGrant = await issueAppGrant(m, {
    appId: 'app-a',
    scope: 'owned-only',
    appNamespace: 'app-ns',
    allowedWorkspaces: [s.dir],
    operations: ['message.send', 'message.cancel'],
  });
  const narrowGrant = await issueAppGrant(m, {
    appId: 'app-a',
    scope: 'explicit-bindings',
    appNamespace: 'app-ns',
    allowedWorkspaces: [s.dir],
    operations: ['message.cancel'],
  });
  const senderPrincipal = appGrantPrincipal(
    m.rcPrefix,
    ownerGrant.grant.grantId,
    ownerGrant.grant.appId,
    ownerGrant.grant.appNamespace,
  );
  const narrowPrincipal = appGrantPrincipal(
    m.rcPrefix,
    narrowGrant.grant.grantId,
    narrowGrant.grant.appId,
    narrowGrant.grant.appNamespace,
  );
  const msg = letter(m, senderPrincipal, true, s);
  const key = managedPeerKey(managedPeer(m.rcPrefix, s));
  await saveRecipientCursor(m, key, {
    pickup: {
      messageId: msg.id,
      injectedAt: new Date().toISOString(),
      ledgerIndex: 0,
      conditional: true,
      native: { phase: 'intent', turnId: null },
    },
  });
  await writeRuntimeInput(m, s, {
    messageId: msg.id,
    nativeId: msg.id,
    text: 'text',
    phase: 'queued',
  });
  expect(
    (await cancelControlMessage(m, { messageId: msg.id }, narrowPrincipal)).outcome,
  ).toBe('not-yours');
  expect(readRuntimeInput(m, s)?.phase).toBe('queued');
  expect(loadCursors(m).pickups[key]?.messageId).toBe(msg.id);
  expect(loadAcks(m).has(msg.id)).toBe(false);

  // Meanwhile the in-scope grant cancels cleanly.
  expect(
    (await cancelControlMessage(m, { messageId: msg.id }, senderPrincipal)).outcome,
  ).toBe('cancelled');
});

test('deliverNativeRuntimePending crash-recovery reaps cancelled intent pickup even while runtime is unavailable and never recreates input.json', async () => {
  const { m } = setup();
  const s = makeNativeSession();
  await seedCodexSession(m, s);
  loadCursors(m);
  const me = cliPrincipal(m.rcPrefix);
  const cancelledMsg = letter(m, me, true, s);
  const key = managedPeerKey(managedPeer(m.rcPrefix, s));
  prepareMessageOperation(m, s, me, cancelledMsg.id, 'c'.repeat(64));
  advanceMessageOperation(m, s, cancelledMsg.id, 'uncertain');
  await writeChatHold(s.name, cancelledMsg.id, 'held by draft', 'input-busy');

  // Simulate crash when `appendAck('cancel')` landed BEFORE `clearRuntimeInput` and
  // `saveRecipientCursor` (both queued `input.json` and `intent` pickup remain on disk),
  // AND before `deliverPending` reloaded `acked` (stale `acked` passed in!).
  await writeRuntimeInput(m, s, {
    messageId: cancelledMsg.id,
    nativeId: cancelledMsg.id,
    text: 'cancelled body',
    phase: 'queued',
  });
  appendAck(m, cancelledMsg.id, 'cancel', cancelledMsg.to);
  const staleCursors = loadCursors(m);
  staleCursors.pickups[key] = {
    messageId: cancelledMsg.id,
    injectedAt: new Date().toISOString(),
    ledgerIndex: 0,
    conditional: true,
    native: { phase: 'intent', turnId: null },
  };
  await saveRecipientCursor(m, key, { pickup: staleCursors.pickups[key] });

  try {
    // Runtime status is NOT live (stopped/restarting): recovery must still reap the cancelled
    // pickup without recreating `input.json` or writing `'native runtime is unavailable'`.
    const delivered = await deliverNativeRuntimePending(
      m,
      s,
      loadLedger(m),
      staleCursors,
      new Set(), // stale empty acked set!
      false,
    );
    expect(delivered).toBe(0);
    expect(readRuntimeInput(m, s)).toBeNull();
    expect(loadCursors(m).pickups[key]).toBeUndefined();
    expect(readDeliveryHold(s.name)).toBeNull();
    const generation = s.registrationGeneration ?? '';
    expect(
      readMessageOperation(m, me, {
        target: managedPeer(m.rcPrefix, s),
        registrationGeneration: generation,
        messageId: cancelledMsg.id,
      }).outcome,
    ).toBe('unavailable');

    // Now runtime comes live and a second letter arrives -> dispatches cleanly.
    const nextMsg = letter(m, me, true, s);
    await new OwnedCodexStatusWriter(m, s.name).write(makeIdleSnapshot(m, s));
    const deliveredNext = await deliverNativeRuntimePending(
      m,
      s,
      loadLedger(m),
      loadCursors(m),
      new Set(loadAcks(m).keys()),
      false,
    );
    expect(deliveredNext).toBe(1);
    expect(readRuntimeInput(m, s)?.messageId).toBe(nextMsg.id);
  } finally {
    clearChatHold(s.name);
  }
});

test('deliverNativeRuntimePending catch path does not stamp a deliveryHold onto a letter cancelled before failure', async () => {
  const { m } = setup();
  const s = makeNativeSession('codex-catch-cancel');
  await seedCodexSession(m, s);
  loadCursors(m);
  await new OwnedCodexStatusWriter(m, s.name).write(makeIdleSnapshot(m, s));

  const me = cliPrincipal(m.rcPrefix);
  const msg = letter(m, me, true, s);
  const staleCursors = loadCursors(m);
  // Cancel the letter on disk, then invoke `deliverNativeRuntimePending` with stale empty `acked`
  // and a mismatched identity copy of `s` so `deliverLocked` throws after reading fresh acks —
  // or rather force a throw while the cancelled letter has no remaining pending work.
  await cancelControlMessage(m, { messageId: msg.id }, me);
  // Also create a second pending letter to make sure `deliverLocked` hits identity mismatch,
  // while verifying the cancelled message id NEVER gets a hold.
  const staleSession: Session = { ...s, registrationGeneration: crypto.randomUUID() };
  try {
    // Re-arm a stale pickup on `staleCursors` (simulating a pre-lock snapshot before cancellation).
    const key = managedPeerKey(managedPeer(m.rcPrefix, s));
    staleCursors.pickups[key] = {
      messageId: msg.id,
      injectedAt: new Date().toISOString(),
      ledgerIndex: 0,
      conditional: true,
      native: { phase: 'intent', turnId: null },
    };
    await expect(
      deliverNativeRuntimePending(
        m,
        staleSession,
        loadLedger(m),
        staleCursors,
        new Set(),
        false,
      ),
    ).rejects.toThrow(/Managed identity changed/);
    expect(readDeliveryHold(s.name)).toBeNull();
  } finally {
    clearChatHold(s.name);
  }
});

test('stale-snapshot cursor writers (deliverNativeRuntimePending, finishPickup, mirrorPending, settleUndeliverable) never resurrect a concurrently cancelled pickup', async () => {
  const { m } = setup();
  const sA = makeNativeSession('agent-a');
  const sB = makeNativeSession('agent-b');
  await seedCodexSession(m, sA);
  await seedCodexSession(m, sB);
  await new OwnedCodexStatusWriter(m, sA.name).write(makeIdleSnapshot(m, sA));
  await new OwnedCodexStatusWriter(m, sB.name).write(makeIdleSnapshot(m, sB));
  loadCursors(m);

  const me = cliPrincipal(m.rcPrefix);
  const keyA = managedPeerKey(managedPeer(m.rcPrefix, sA));
  const keyB = managedPeerKey(managedPeer(m.rcPrefix, sB));

  // 1. `deliverNativeRuntimePending` with stale `cursors` containing `keyA`:
  const msgA1 = letter(m, me, true, sA);
  await deliverNativeRuntimePending(
    m,
    sA,
    loadLedger(m),
    loadCursors(m),
    new Set(),
    false,
  );
  const msgB1 = letter(m, me, true, sB);
  const staleForNative = loadCursors(m);
  expect(staleForNative.pickups[keyA]?.messageId).toBe(msgA1.id);
  // Concurrent cancel deletes `keyA` on disk while `deliverNativeRuntimePending` still holds `staleForNative`.
  expect((await cancelControlMessage(m, { messageId: msgA1.id }, me)).outcome).toBe(
    'cancelled',
  );
  expect(
    await deliverNativeRuntimePending(
      m,
      sB,
      loadLedger(m),
      staleForNative,
      new Set(),
      false,
    ),
  ).toBe(1);
  expect(loadCursors(m).pickups[keyA]).toBeUndefined();
  expect(loadCursors(m).pickups[keyB]?.messageId).toBe(msgB1.id);

  // 2. `finishPickup` with stale `cursors` containing `keyA`:
  const msgA2 = letter(m, me, true, sA);
  await deliverNativeRuntimePending(
    m,
    sA,
    loadLedger(m),
    loadCursors(m),
    new Set(loadAcks(m).keys()),
    false,
  );
  const staleForFinish = loadCursors(m);
  expect(staleForFinish.pickups[keyA]?.messageId).toBe(msgA2.id);
  expect((await cancelControlMessage(m, { messageId: msgA2.id }, me)).outcome).toBe(
    'cancelled',
  );
  await finishPickup(m, staleForFinish, keyB, managedPeer(m.rcPrefix, sB));
  expect(loadCursors(m).pickups[keyA]).toBeUndefined();
  expect(loadCursors(m).pickups[keyB]).toBeUndefined();

  // 3. `mirrorPending` (`telegram.ts`) holds `cursors` across outbound `send()` while cancel clears `keyA`:
  const msgA3 = letter(m, me, true, sA);
  await deliverNativeRuntimePending(
    m,
    sA,
    loadLedger(m),
    loadCursors(m),
    new Set(loadAcks(m).keys()),
    false,
  );
  await saveCursors(m, { ...loadCursors(m), telegram: loadLedger(m).length });
  const ownerNotice: ChatMessage = {
    v: 2,
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    from: me,
    to: ownerTarget(),
    body: 'notice',
    task: null,
    defer: false,
    onBehalfOf: null,
    notBefore: null,
    notification: 'owner',
    origin: {
      ingress: 'cli',
      actor: 'human',
      assurance: 'runtime-identity',
      application: null,
    },
  };
  appendMessage(m, ownerNotice);
  const mTg: MachineConfig = {
    ...m,
    telegram: { botToken: 'test-token', chatId: '123' },
  };
  let cancelDuringSend = '';
  await mirrorPending(mTg, async () => {
    cancelDuringSend = (await cancelControlMessage(m, { messageId: msgA3.id }, me))
      .outcome;
    return 'ok';
  });
  expect(cancelDuringSend).toBe('cancelled');
  expect(loadCursors(m).pickups[keyA]).toBeUndefined();
  expect(loadCursors(m).telegram).toBe(loadLedger(m).length);

  // 4. `settleUndeliverable` (`undeliverable.ts`) advances only dead recipients without disturbing live pickups:
  const msgA4 = letter(m, me, true, sA);
  await deliverNativeRuntimePending(
    m,
    sA,
    loadLedger(m),
    loadCursors(m),
    new Set(loadAcks(m).keys()),
    false,
  );
  const deadSession = makeSession({ name: 'dead-recipient', uuid: crypto.randomUUID() });
  const deadMsg = letter(m, me, false, deadSession);
  const deadKey = chatTargetKey(deadMsg.to);
  expect(await settleUndeliverable(m)).toBe(1);
  expect(loadCursors(m).delivered[deadKey]).toBe(loadLedger(m).length);
  expect(loadCursors(m).pickups[keyA]?.messageId).toBe(msgA4.id);
});
