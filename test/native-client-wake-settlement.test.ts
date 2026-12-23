import { describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { appendAck, loadAckedIds, loadAcks } from '../src/chat/ackLog.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { deliverPending } from '../src/chat/deliver.ts';
import { holdReason, STALLED_HOLD_MS } from '../src/chat/holdReason.ts';
import { managedPeer, managedPeerKey } from '../src/chat/identity.ts';
import { blockingInbound, mailHold } from '../src/chat/inboundHold.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { letterState } from '../src/chat/settlement.ts';
import { pendingImmediate } from '../src/chat/store.ts';
import { selectSleepingWakeMessage } from '../src/chat/wakeDelivery.ts';
import { stalledMail } from '../src/commands/doctorChecks.ts';
import { STATUS_DIR } from '../src/config/paths.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import { readRuntimeOwnership } from '../src/runtime/ownership.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import {
  startDirectSupervisor,
  stopDirectSupervisor,
} from '../src/session/directHost.ts';
import { appendSession, writeSessionsUnlocked } from '../src/session/registry.ts';
import { idleProof } from '../src/session/sleep/proof.ts';
import { writeSleep } from '../src/session/sleep/store.ts';
import { readChatHold, writeChatHold } from '../src/session/status.ts';
import type { MachineConfig } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import {
  createBackendTestScope,
  fakeSleepRecord,
  makeHeadlessHumanMsg,
  waitForNativeInputIdle,
} from './helpers/nativeClientBackendFixture.ts';
import { makeChatMessage, makeMachine, makePeer, makeSession } from './helpers.ts';

const { mkRoot, trackHold } = createBackendTestScope();

describe('2b. Sleeping wake and inbound hold when chatEnabled is false', () => {
  test('selectSleepingWakeMessage and deliverPending wake sleeping headless sessions for human input with chat off, never for peer mail', async () => {
    const root = mkRoot('stitchmux-native-wake-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      chatEnabled: false,
    });
    const headless = makeSession({
      name: `agy-wake-${crypto.randomUUID().slice(0, 8)}`,
      agent: 'antigravity',
      runtime: 'native',
      nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1' },
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });
    trackHold(headless.name);
    const codex = makeSession({
      name: 'codex-wake',
      agent: 'codex',
      runtime: 'app-server',
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });
    const peerMsg = makeChatMessage({
      id: crypto.randomUUID(),
      to: managedPeer(m.rcPrefix, headless),
      body: 'peer wake attempt',
    });
    const humanMsg = makeHeadlessHumanMsg(m, headless, 'human wake');

    // Pure selection: headless human wakes with chatEnabled: false; peer and codex do not
    expect(
      selectSleepingWakeMessage({
        session: headless,
        chatEnabled: false,
        supportsManagedInput: true,
        delegationEnded: false,
        blocked: false,
        sleepPhase: 'sleeping',
        rateLimited: false,
        duePick: { msg: humanMsg },
      }),
    ).toEqual({ action: 'wake', msg: humanMsg });

    expect(
      selectSleepingWakeMessage({
        session: headless,
        chatEnabled: false,
        supportsManagedInput: true,
        delegationEnded: false,
        blocked: false,
        sleepPhase: 'sleeping',
        rateLimited: false,
        duePick: { msg: peerMsg },
      }),
    ).toEqual({ action: 'skip' });

    expect(
      selectSleepingWakeMessage({
        session: codex,
        chatEnabled: false,
        supportsManagedInput: true,
        delegationEnded: false,
        blocked: false,
        sleepPhase: 'sleeping',
        rateLimited: false,
        duePick: { msg: makeHeadlessHumanMsg(m, codex, 'human to codex') },
      }),
    ).toEqual({ action: 'skip' });

    // deliverPending sleeping path: peer mail alone does not trigger wake; adding human mail behind peer mail wakes for humanMsg!
    await writeSessionsUnlocked(m, [headless]);
    await seedNativeSelection(m, headless, {
      runtime: 'antigravity',
      model: { provider: 'antigravity', model: 'gemini-4-neon' },
      effort: 'high',
    });
    await writeSleep(m, headless, fakeSleepRecord(m, headless, 'sleeping'));
    appendMessage(m, peerMsg);
    const aborted = new AbortController();
    aborted.abort();
    await deliverPending(m, aborted.signal);
    expect(readChatHold(headless.name)).toBeNull();

    appendMessage(m, humanMsg);
    await deliverPending(m, aborted.signal);
    expect(readChatHold(headless.name)).toMatchObject({
      msgId: humanMsg.id,
      reason: 'waking sleeping session…',
    });
  });

  test('blockingInbound, holdReason, and mailHold honor headless human messages when chatEnabled is false', async () => {
    const root = mkRoot('stitchmux-native-hold-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      chatEnabled: false,
    });
    const headless = makeSession({
      name: `agy-hold-${crypto.randomUUID().slice(0, 8)}`,
      agent: 'antigravity',
      runtime: 'native',
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });
    trackHold(headless.name);
    const codex = makeSession({
      name: 'codex-hold',
      agent: 'codex',
      runtime: 'app-server',
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });
    const peerMsg = makeChatMessage({
      id: crypto.randomUUID(),
      to: managedPeer(m.rcPrefix, headless),
      body: 'peer blocked',
    });
    const humanMsg = makeHeadlessHumanMsg(m, headless, 'human pending');

    // blockingInbound: peer mail ignored, human mail included; codex ignores both when chat off
    appendMessage(m, peerMsg);
    expect(blockingInbound(m, headless, Date.now())).toEqual([]);
    appendMessage(m, humanMsg);
    expect(blockingInbound(m, headless, Date.now()).map((row) => row.id)).toEqual([
      humanMsg.id,
    ]);
    const codexHuman = makeHeadlessHumanMsg(m, codex, 'human codex');
    appendMessage(m, codexHuman);
    expect(blockingInbound(m, codex, Date.now())).toEqual([]);

    // holdReason: peer gets chat-off; headless human gets true reason (pending / sleeping / live)
    const now = Date.now();
    expect(
      holdReason(peerMsg, {
        recipient: headless,
        chatEnabled: false,
        running: true,
        nowMs: now,
      }).kind,
    ).toBe('chat-off');
    expect(
      holdReason(humanMsg, {
        recipient: headless,
        chatEnabled: false,
        running: true,
        nowMs: now,
      }).kind,
    ).toBe('pending');
    expect(
      holdReason(humanMsg, {
        recipient: headless,
        chatEnabled: false,
        running: false,
        sleeping: true,
        nowMs: now,
      }).kind,
    ).toBe('recipient-sleeping');
    expect(
      holdReason(codexHuman, {
        recipient: codex,
        chatEnabled: false,
        running: true,
        nowMs: now,
      }).kind,
    ).toBe('chat-off');

    // mailHold: reports live native hold instead of chat-off or agent-unsupported
    await writeChatHold(headless.name, humanMsg.id, 'native runtime is working');
    expect(mailHold(m, headless, [humanMsg], now)).toBe('native runtime is working');
  });
});

describe('6. Off-cursor settlement (letterState/idleProof/pendingImmediate/stalledMail) and live deliverPending', () => {
  test('letterState, pendingImmediate, idleProof, and stalledMail stay truthful after off-cursor immediate headless human delivery with chatEnabled:false', async () => {
    const f = antigravityFixture();
    const m: MachineConfig = { ...f.m, chatEnabled: false };
    const owner = new AntigravityOwner(m, f.session, async () => undefined);
    try {
      await owner.open();
      const session = owner.identity;
      trackHold(session.name);
      await appendSession(m, session);
      const target = managedPeer(m.rcPrefix, session);
      const key = managedPeerKey(target);

      const p0 = makeChatMessage({
        id: crypto.randomUUID(),
        from: makePeer({ machine: m.rcPrefix, session: 'agent-b' }),
        to: target,
        body: 'PEER_IMMEDIATE_BLOCKED',
        defer: false,
        notBefore: null,
      });
      const h1 = makeHeadlessHumanMsg(m, session, 'HUMAN_IMMEDIATE_OFF_CURSOR', {
        defer: false,
        notBefore: null,
      });
      appendMessage(m, p0);
      appendMessage(m, h1);

      // Deliver h1 off-cursor while p0 stays held at index 0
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
      await waitForNativeInputIdle(owner, m, session, h1.id);
      // Settle h1 into ack log while cursor stays 0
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
      const cursors = loadCursors(m);
      const acks = loadAcks(m);
      const ledger = loadLedger(m);
      expect(cursors.delivered[key] ?? 0).toBe(0);
      expect(letterState(h1, 1, acks, cursors)).toBe('delivered');
      expect(letterState(p0, 0, acks, cursors)).toBe('pending');
      expect(pendingImmediate(ledger, cursors, { from: h1.from }, acks)).toEqual([]);
      expect(
        pendingImmediate(ledger, cursors, { from: p0.from }, acks).map((r) => r.id),
      ).toEqual([p0.id]);

      // Construct exact process snapshot matching ownership so idleProof checks queue only
      const ownership = readRuntimeOwnership(m, session);
      if (ownership === null) throw new Error('expected ownership');
      const rows = [
        {
          pid: ownership.owner.pid,
          ppid: 1,
          processGroup: ownership.owner.processGroup,
          startTime: ownership.owner.startTime,
          command: 'bun stitchmux-owner',
        },
        ...(ownership.provider.pid === ownership.owner.pid
          ? []
          : [
              {
                pid: ownership.provider.pid,
                ppid: ownership.owner.pid,
                processGroup: ownership.provider.processGroup,
                startTime: ownership.provider.startTime,
                command: 'antigravity-server',
              },
            ]),
      ];
      // With p0 still pending, only p0 (count=1, NOT h1) is in queue
      const proofWithP0 = await idleProof(m, session, { rows });
      expect(proofWithP0.queue).toBe(1);
      // Cancel p0 -> cursor is STILL 0, yet h1 is acked as delivered so idleProof is ELIGIBLE (sleep NOT blocked!)
      appendAck(m, p0.id, 'cancel', target);
      const proofAfterCancel = await idleProof(m, session, { rows });
      expect(loadCursors(m).delivered[key] ?? 0).toBe(0);
      expect(proofAfterCancel.queue).toBe(0);
      expect(proofAfterCancel.eligible).toBe(true);
      expect(proofAfterCancel.reason).toBeNull();

      // stalledMail with chatEnabled:false: peer mail alone is ignored; human mail behind peer mail reports real hold reason, NOT chat-off
      const p2 = makeChatMessage({
        id: crypto.randomUUID(),
        from: makePeer({ machine: m.rcPrefix, session: 'agent-b' }),
        to: target,
        body: 'PEER_STILL_OFF',
        defer: false,
      });
      const h2 = makeHeadlessHumanMsg(m, session, 'HUMAN_HELD', { defer: true });
      appendMessage(m, p2);
      const holdFile = join(
        STATUS_DIR,
        `${session.name.replace(/[^\w.-]/g, '_')}.chathold.json`,
      );
      await writeChatHold(session.name, p2.id, 'native runtime is working', 'other');
      writeFileSync(
        holdFile,
        JSON.stringify({
          reason: 'native runtime is working',
          kind: 'other',
          ts: Date.now(),
          since: Date.now() - STALLED_HOLD_MS - 5_000,
          msgId: p2.id,
        }),
      );
      expect(stalledMail(m)).toEqual([]);

      appendMessage(m, h2);
      writeFileSync(
        holdFile,
        JSON.stringify({
          reason: 'native runtime is working',
          kind: 'other',
          ts: Date.now(),
          since: Date.now() - STALLED_HOLD_MS - 5_000,
          msgId: h2.id,
        }),
      );
      const stalled = stalledMail(m);
      expect(stalled).toHaveLength(1);
      expect(stalled[0]?.session).toBe(session.name);
      expect(stalled[0]?.reason).toContain('native runtime is working');
      expect(stalled[0]?.reason).not.toContain('chat is off');
    } finally {
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  test('deliverPending delivers headless human input to a live running headless native session when chatEnabled:false', async () => {
    const f = antigravityFixture();
    const m: MachineConfig = { ...f.m, chatEnabled: false, pluginMode: true };
    const owner = new AntigravityOwner(m, f.session, async () => undefined);
    try {
      await owner.open();
      const session = owner.identity;
      trackHold(session.name);
      await appendSession(m, session);
      await startDirectSupervisor(m, {
        name: session.name,
        dir: f.workspace,
        sessionId: session.uuid,
        cmd: ['/bin/sleep', '30'],
      });
      const target = managedPeer(m.rcPrefix, session);
      const peerMsg = makeChatMessage({
        id: crypto.randomUUID(),
        from: makePeer({ machine: m.rcPrefix, session: 'agent-b' }),
        to: target,
        body: 'peer blocked on live session',
        defer: false,
      });
      const humanMsg = makeHeadlessHumanMsg(m, session, 'human live deliverPending', {
        defer: false,
      });
      appendMessage(m, peerMsg);
      appendMessage(m, humanMsg);

      await deliverPending(m);
      expect(readRuntimeInput(m, session)?.messageId).toBe(humanMsg.id);
      expect(loadCursors(m).delivered[managedPeerKey(target)] ?? 0).toBe(0);
    } finally {
      await stopDirectSupervisor(m, f.session.name).catch(() => undefined);
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
