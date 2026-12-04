import { describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { loadAckedIds } from '../src/chat/ackLog.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { isHeadlessHumanMessage } from '../src/chat/headlessHuman.ts';
import {
  cliPrincipal,
  managedPeer,
  managedPeerKey,
  servicePrincipal,
} from '../src/chat/identity.ts';
import { blockingInbound } from '../src/chat/inboundHold.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { pickPendingDelivery } from '../src/chat/settlement.ts';
import { chatEnabledFor } from '../src/config/chat.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import {
  appendSession,
  loadSessions,
  setSessionChatEnabled,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import type { ChatMessage, MachineConfig } from '../src/types.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import {
  createBackendTestScope,
  makeHeadlessHumanMsg,
  TERMINAL_ATTR,
  waitForNativeInputIdle,
} from './helpers/nativeClientBackendFixture.ts';
import { makeChatMessage, makePeer, makeSession } from './helpers.ts';

createBackendTestScope();

describe('2. Headless human admission, delivery, cursor safety and pending selection when chatEnabled is false', () => {
  test('acceptControlMessage admits headless human input when chatEnabled is false, refuses peers and non-headless sessions', async () => {
    const f = antigravityFixture();
    const m: MachineConfig = { ...f.m, chatEnabled: false };
    const owner = new AntigravityOwner(m, f.session, async () => undefined);
    try {
      await owner.open();
      const headless = owner.identity;
      const codex = makeSession({
        name: 'codex-a',
        agent: 'codex',
        runtime: 'app-server',
        dir: f.workspace,
        registrationGeneration: crypto.randomUUID(),
      });
      const tui = makeSession({
        name: 'claude-tui',
        agent: 'claude',
        runtime: 'tui',
        dir: f.workspace,
        registrationGeneration: crypto.randomUUID(),
      });
      await writeSessionsUnlocked(m, [headless, codex, tui]);

      const localService = servicePrincipal(m.rcPrefix, 'local');
      const signal = new AbortController().signal;

      // Positive: headless native session admits stitchmux-terminal human input even with chatEnabled: false
      const receipt = await acceptControlMessage(
        m,
        localService,
        {
          target: managedPeer(m.rcPrefix, headless),
          registrationGeneration: headless.registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'hello from terminal',
          communicationAuthorization: null,
          origin: TERMINAL_ATTR,
        },
        signal,
      );
      expect(receipt.accepted).toBe(true);
      expect(receipt.origin.actor).toBe('human');

      // Negative: peer / cli message to headless session still refused with CHAT_DISABLED
      await expect(
        acceptControlMessage(
          m,
          cliPrincipal(m.rcPrefix),
          {
            target: managedPeer(m.rcPrefix, headless),
            registrationGeneration: headless.registrationGeneration,
            messageId: crypto.randomUUID(),
            body: 'peer message',
            communicationAuthorization,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'CHAT_DISABLED' });

      // Negative: codex app-server (keepsTerminal: true) still refused with CHAT_DISABLED
      await expect(
        acceptControlMessage(
          m,
          localService,
          {
            target: managedPeer(m.rcPrefix, codex),
            registrationGeneration: codex.registrationGeneration,
            messageId: crypto.randomUUID(),
            body: 'human to codex',
            communicationAuthorization: null,
            origin: TERMINAL_ATTR,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'CHAT_DISABLED' });

      // Negative: claude tui still refused with CHAT_DISABLED
      await expect(
        acceptControlMessage(
          m,
          localService,
          {
            target: managedPeer(m.rcPrefix, tui),
            registrationGeneration: tui.registrationGeneration,
            messageId: crypto.randomUUID(),
            body: 'human to tui',
            communicationAuthorization: null,
            origin: TERMINAL_ATTR,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'CHAT_DISABLED' });
    } finally {
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  test('cursor safety: delivering headless human messages with chat off never drops earlier undelivered immediate peer mail and never re-delivers human mail after chat on', async () => {
    const f = antigravityFixture();
    const m: MachineConfig = { ...f.m, chatEnabled: false };
    const owner = new AntigravityOwner(m, f.session, async () => undefined);
    try {
      await owner.open();
      const session = owner.identity;
      await appendSession(m, session);
      const target = managedPeer(m.rcPrefix, session);
      const key = managedPeerKey(target);

      const p0 = makeChatMessage({
        id: crypto.randomUUID(),
        from: makePeer({ machine: m.rcPrefix, session: 'agent-b' }),
        to: target,
        body: 'PEER_IMMEDIATE_P0',
        defer: false,
        notBefore: null,
      });
      const p1 = makeChatMessage({
        id: crypto.randomUUID(),
        from: makePeer({ machine: m.rcPrefix, session: 'agent-b' }),
        to: target,
        body: 'PEER_DEFERRED_P1',
        defer: true,
        notBefore: null,
      });
      const h2 = makeHeadlessHumanMsg(m, session, 'HUMAN_IMMEDIATE_H2', {
        defer: false,
        notBefore: null,
      });
      const h3 = makeHeadlessHumanMsg(m, session, 'HUMAN_DEFERRED_H3', {
        defer: true,
        notBefore: null,
      });
      appendMessage(m, p0);
      appendMessage(m, p1);
      appendMessage(m, h2);
      appendMessage(m, h3);

      // Pass 1 (chatEnabled: false): delivers H2 (skipping P0/P1), cursor MUST stay 0 (not jump to 3!)
      const d1 = await deliverNativeRuntimePending(
        m,
        session,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(d1).toBe(1);
      expect(readRuntimeInput(m, session)?.messageId).toBe(h2.id);
      expect(loadCursors(m).delivered[key] ?? 0).toBe(0);

      await waitForNativeInputIdle(owner, m, session, h2.id);

      // Pass 2 (chatEnabled: false): settles H2 (acks H2), dispatches H3, cursor STILL 0!
      const d2 = await deliverNativeRuntimePending(
        m,
        session,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(d2).toBe(1);
      expect(loadAckedIds(m).has(h2.id)).toBe(true);
      expect(readRuntimeInput(m, session)?.messageId).toBe(h3.id);
      expect(loadCursors(m).delivered[key] ?? 0).toBe(0);

      await waitForNativeInputIdle(owner, m, session, h3.id);

      // Pass 3 (chatEnabled: false): settles H3 (acks H3), does NOT deliver P0/P1, cursor STILL 0!
      const d3 = await deliverNativeRuntimePending(
        m,
        session,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(d3).toBe(0);
      expect(loadAckedIds(m).has(h3.id)).toBe(true);
      expect(loadCursors(m).delivered[key] ?? 0).toBe(0);

      // Pass 4 (chatEnabled: false): repeated pass delivers 0 (no re-delivery of H2 or H3)
      const d4 = await deliverNativeRuntimePending(
        m,
        session,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(d4).toBe(0);

      // Turn /chat on: P0 MUST be delivered next, then P1, and H2/H3 MUST NOT be re-delivered!
      await setSessionChatEnabled(m, session.name, true);
      const updated = loadSessions(m).find((row) => row.name === session.name);
      if (updated === undefined) throw new Error('expected updated session');
      expect(chatEnabledFor(updated, m)).toBe(true);

      const d5 = await deliverNativeRuntimePending(
        m,
        updated,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(d5).toBe(1);
      expect(readRuntimeInput(m, updated)?.messageId).toBe(p0.id);
      await waitForNativeInputIdle(owner, m, updated, p0.id);

      const d6 = await deliverNativeRuntimePending(
        m,
        updated,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(d6).toBe(1);
      expect(readRuntimeInput(m, updated)?.messageId).toBe(p1.id);
      await waitForNativeInputIdle(owner, m, updated, p1.id);

      // Final settlement: H2 and H3 are skipped (already acked), cursor catches up to ledger.length (4)
      const d7 = await deliverNativeRuntimePending(
        m,
        updated,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(d7).toBe(0);
      expect(loadCursors(m).delivered[key]).toBe(4);
      expect(blockingInbound(m, updated, Date.now())).toEqual([]);
    } finally {
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  test('pickPendingDelivery with allow predicate never advances cursor past earlier skipped immediate mail', () => {
    const target = makePeer({ machine: 'host-a', session: 'agent-a' });
    const key = managedPeerKey(target);
    const now = Date.parse('2026-12-04T08:00:00.000Z');
    const p0 = makeChatMessage({ id: crypto.randomUUID(), to: target, defer: false });
    const h1 = makeChatMessage({
      id: crypto.randomUUID(),
      to: target,
      defer: false,
      origin: {
        ingress: 'local-control',
        actor: 'human',
        assurance: 'application-attested',
        application: {
          applicationId: 'stitchmux-terminal',
          channelId: 'attach',
          actor: 'human',
          revision: 'builtin',
          digest: 'a'.repeat(64),
        },
      },
    });
    const allowHuman = (msg: ChatMessage) => msg.origin?.actor === 'human';
    const picked = pickPendingDelivery([p0, h1], key, 0, new Set(), now, allowHuman);
    expect(picked.pick?.msg.id).toBe(h1.id);
    expect(picked.cursor).toBe(0);

    // Direct isHeadlessHumanMessage matrix across runtimes and origin shapes
    const agy = { agent: 'antigravity' as const, runtime: 'native' as const };
    const claudeNative = { agent: 'claude' as const, runtime: 'native' as const };
    const opencode = { agent: 'opencode' as const, runtime: 'native' as const };
    const custom = { agent: 'custom' as const, runtime: 'native' as const };
    const codexApp = { agent: 'codex' as const, runtime: 'app-server' as const };
    const claudeTui = { agent: 'claude' as const, runtime: 'tui' as const };
    expect(isHeadlessHumanMessage(agy, h1)).toBe(true);
    expect(isHeadlessHumanMessage(claudeNative, h1)).toBe(true);
    expect(isHeadlessHumanMessage(opencode, h1)).toBe(true);
    expect(isHeadlessHumanMessage(custom, h1)).toBe(true);
    expect(isHeadlessHumanMessage(codexApp, h1)).toBe(false);
    expect(isHeadlessHumanMessage(claudeTui, h1)).toBe(false);
    expect(isHeadlessHumanMessage(agy, p0)).toBe(false);
    expect(isHeadlessHumanMessage(agy, { origin: undefined })).toBe(false);
    expect(
      isHeadlessHumanMessage(agy, {
        origin: {
          ingress: 'local-control',
          actor: 'agent',
          assurance: 'application-attested',
          application: h1.origin?.application ?? null,
        },
      }),
    ).toBe(false);
    expect(
      isHeadlessHumanMessage(agy, {
        origin: {
          ingress: 'local-control',
          actor: 'human',
          assurance: 'unknown',
          application: null,
        },
      }),
    ).toBe(false);
  });
});
