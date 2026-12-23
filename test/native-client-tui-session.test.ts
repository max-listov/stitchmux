import { describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { render } from 'ink-testing-library';
import { createElement } from 'react';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import type { LogRow } from '../src/chat/feedSchema.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import type { ControlNativeSnapshot } from '../src/control/schema/native.ts';
import { refusals } from '../src/control/schema/refusals.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { appendSession } from '../src/session/registry.ts';
import { createLocalNativeTransport } from '../src/tui/native/clientTransport.ts';
import { NativeClientApp } from '../src/tui/native/NativeClientApp.tsx';
import {
  DEFAULT_TERMINAL_CLIENT_CONFIG,
  type NativeClientTransport,
  type NativePendingItem,
} from '../src/tui/native/types.ts';
import type { MachineConfig } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import {
  createMockTransport,
  makeEmptyTranscript,
  makeSnapshot,
  NOW,
  REG_1,
  TARGET,
  waitFor,
} from './helpers/nativeClientTuiFixture.ts';

describe('NativeClientApp session sync and local control socket E2E', () => {
  test('useNativeSession: retries omittedPending > 0 after transient readNative failure, removes failed optimistic send, echoes watchChatLog, and refreshes transcript on terminal', async () => {
    const snapHolder: { push?: (s: ControlNativeSnapshot) => void } = {};
    const chatHolder: { push?: (r: LogRow) => void } = {};
    let readNativeAttempts = 0;
    let transcriptCalls = 0;
    const approval: NativePendingItem = {
      requestId: 'req-retry-1',
      kind: 'approval',
      approvalKind: 'command',
      turnId: 'turn-1',
      itemId: 'item-1',
      reason: 'Approve after retry',
      decisions: ['accept', 'decline'],
      scope: null,
      questions: [],
      requestedAt: NOW,
    };

    const transport = createMockTransport({
      async *watchNative(_cursor, signal) {
        yield makeSnapshot({ sequence: 1, state: 'idle' });
        while (!signal.aborted) {
          const next = await new Promise<ControlNativeSnapshot | null>((resolve) => {
            snapHolder.push = resolve;
            signal.addEventListener('abort', () => resolve(null), { once: true });
          });
          if (next === null) break;
          yield next;
        }
      },
      async *watchChatLog(signal) {
        while (!signal.aborted) {
          const next = await new Promise<LogRow | null>((resolve) => {
            chatHolder.push = resolve;
            signal.addEventListener('abort', () => resolve(null), { once: true });
          });
          if (next === null) break;
          yield next;
        }
      },
      readNative: async (_cursor, signal) => {
        readNativeAttempts += 1;
        if (readNativeAttempts === 1) throw new Error('transient readNative failure');
        // Attempt #2 is deliberately slow (> COALESCE_MS) so a streaming omittedPending > 0
        // frame arriving mid-flight proves the in-flight fetch is NOT aborted.
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 140);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(new Error('readNative aborted mid-flight'));
            },
            { once: true },
          );
        });
        return makeSnapshot({
          sequence: 3,
          reset: null,
          state: 'waiting-approval',
          pending: [approval],
          omittedPending: 0,
        });
      },
      readTranscript: async () => {
        transcriptCalls += 1;
        if (transcriptCalls === 1) return makeEmptyTranscript();
        return {
          ...makeEmptyTranscript(),
          cursor: { opaque: null, line: 2, byteOffset: null, mtimeMs: null },
          messages: [
            {
              id: 'm-asst',
              seq: 2,
              createdAt: NOW,
              role: 'assistant',
              kind: 'message',
              text: 'Canonical refreshed reply',
              title: null,
              toolName: null,
              toolCallId: null,
              status: null,
              rawType: null,
              done: true,
              result: null,
              input: null,
              image: null,
              usage: null,
              resultText: null,
              doneAt: null,
              agent: null,
            },
          ],
        };
      },
      sendMessage: async () => {
        throw refusals.errors.FORBIDDEN({ message: 'origin blocked' });
      },
    });

    const screen = render(
      createElement(NativeClientApp, {
        transport,
        config: DEFAULT_TERMINAL_CLIENT_CONFIG,
        onDetach: () => {},
        columns: 80,
        rows: 24,
      }),
    );

    await waitFor(
      () => (screen.lastFrame() ?? '').includes('idle') && transcriptCalls >= 1,
    );

    // 1. Failed send removes optimistic entry instead of leaving it rendered as sent
    screen.stdin.write('doomed message');
    await waitFor(() => (screen.lastFrame() ?? '').includes('doomed message'));
    screen.stdin.write('\r');
    await waitFor(() => (screen.lastFrame() ?? '').includes('Send failed'));
    expect(screen.lastFrame() ?? '').not.toContain('doomed message');

    // 2. watchChatLog echoes incoming message immediately with badge
    chatHolder.push?.({
      messageId: '44444444-4444-4444-8444-444444444444',
      sender: {
        kind: 'service',
        source: 'stitchmux',
        machine: 'host-a',
        transport: 'local',
      },
      target: TARGET,
      origin: {
        ingress: 'local-control',
        actor: 'human',
        assurance: 'application-attested',
        application: {
          applicationId: 'web-ui',
          channelId: 'web',
          actor: 'human',
          revision: 'r1',
          digest: 'd1',
        },
      },
      notification: 'conversation',
      registrationGeneration: REG_1,
      machine: 'host-a',
      ts: NOW,
      kind: 'chat',
      from: 'host-a:web-ui',
      to: 'host-a:agent-a',
      task: null,
      body: 'Live echoed text',
      note: '',
    });
    await waitFor(() => (screen.lastFrame() ?? '').includes('Live echoed text'));
    expect(screen.lastFrame() ?? '').toContain('human via web-ui');

    // 3. omittedPending > 0 triggers readNative (#1 fails), next frame starts slow #2, and a
    //    streaming frame arriving mid-flight MUST NOT abort #2 before it resolves.
    snapHolder.push?.(
      makeSnapshot({ sequence: 2, reset: null, pending: [], omittedPending: 1 }),
    );
    await waitFor(() => readNativeAttempts === 1);
    snapHolder.push?.(
      makeSnapshot({ sequence: 3, reset: null, pending: [], omittedPending: 1 }),
    );
    await waitFor(() => readNativeAttempts === 2);
    snapHolder.push?.(
      makeSnapshot({ sequence: 4, reset: null, pending: [], omittedPending: 1 }),
    );
    await waitFor(() => (screen.lastFrame() ?? '').includes('Approve after retry'));
    expect(readNativeAttempts).toBe(2);

    // 4. Terminal record triggers debounced transcript refresh (needsTranscriptRefresh)
    snapHolder.push?.(
      makeSnapshot({
        sequence: 5,
        reset: null,
        state: 'idle',
        pending: [],
        omittedPending: 0,
        records: [
          {
            sequence: 5,
            at: NOW,
            turnId: 'turn-refresh',
            itemId: 'term-r',
            kind: 'terminal',
            operation: 'lifecycle',
            revision: 1,
            text: null,
            offsetBytes: 0,
            totalBytes: 0,
            omittedBytes: 0,
            prefixKnown: true,
            complete: true,
            status: 'completed',
            tool: null,
          },
        ],
      }),
    );
    await waitFor(() => (screen.lastFrame() ?? '').includes('Canonical refreshed reply'));
    expect(transcriptCalls).toBeGreaterThanOrEqual(2);
    screen.unmount();
  });

  test('E2E: createLocalNativeTransport talks to a real createControlServer (watchNative, message.send, session.chat, transcript.read, watchChatLog)', async () => {
    const f = antigravityFixture();
    const m: MachineConfig = { ...f.m, chatEnabled: false };
    const owner = new AntigravityOwner(m, f.session, async () => undefined);
    const publisher = new ControlPublisher(m);
    const owned = createControlServer(m, publisher);
    let transport: NativeClientTransport | null = null;
    try {
      await owner.open();
      const session = owner.identity;
      await appendSession(m, session);
      const target = managedPeer(m.rcPrefix, session);
      transport = createLocalNativeTransport({ m, target });

      // 1. watchNative receives real ControlNativeSnapshot over Unix socket
      const watchAbort = new AbortController();
      let firstSnap: ControlNativeSnapshot | null = null;
      for await (const snap of transport.watchNative(null, watchAbort.signal)) {
        firstSnap = snap;
        watchAbort.abort();
        break;
      }
      expect(firstSnap).not.toBeNull();
      expect(firstSnap?.state).toBe('idle');
      expect(firstSnap?.chatEnabled).toBe(false);
      expect(firstSnap?.driverCapabilities?.runtime).toBe('antigravity');

      // 2. session.chat toggles real registry override and returns SessionChatResponse
      const chatOn = await transport.setChatEnabled(true);
      expect(chatOn).toEqual({ target, override: true, chatEnabled: true });
      const chatOff = await transport.setChatEnabled(false);
      expect(chatOff).toEqual({ target, override: false, chatEnabled: false });
      const chatDefault = await transport.setChatEnabled(null);
      expect(chatDefault).toEqual({ target, override: null, chatEnabled: false });

      // 3. watchChatLog + message.send (admitted with chatEnabled:false via built-in local terminal origin!)
      const chatAbort = new AbortController();
      const echoedRows: LogRow[] = [];
      const watchChatPromise = (async () => {
        if (!transport?.watchChatLog) throw new Error('expected watchChatLog');
        for await (const row of transport.watchChatLog(chatAbort.signal)) {
          echoedRows.push(row);
          if (row.body === 'hello e2e socket') {
            chatAbort.abort();
            break;
          }
        }
      })();
      await Bun.sleep(60);
      const msgId = crypto.randomUUID();
      const sendReceipt = await transport.sendMessage({
        messageId: msgId,
        body: 'hello e2e socket',
        ...(session.registrationGeneration
          ? { registrationGeneration: session.registrationGeneration }
          : {}),
      });
      expect(sendReceipt.accepted).toBe(true);
      expect(sendReceipt.messageId).toBe(msgId);
      expect(sendReceipt.origin.actor).toBe('human');
      await Promise.race([
        watchChatPromise,
        Bun.sleep(4_000).then(() => {
          chatAbort.abort();
          throw new Error('Timed out waiting for watchChatLog echo');
        }),
      ]);
      expect(
        echoedRows.some((r) => r.messageId === msgId && r.body === 'hello e2e socket'),
      ).toBe(true);

      // 4. transcript.read over real Unix socket
      const tr = await transport.readTranscript({ tail: 10 });
      expect(tr.target).toEqual(target);
      expect(Array.isArray(tr.messages)).toBe(true);
    } finally {
      await transport?.close();
      await owned.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
