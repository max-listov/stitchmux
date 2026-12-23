import { describe, expect, test } from 'bun:test';
import { render } from 'ink-testing-library';
import { createElement } from 'react';
import type { ControlNativeSnapshot } from '../src/control/schema/native.ts';
import { refusals } from '../src/control/schema/refusals.ts';
import { NativeClientApp } from '../src/tui/native/NativeClientApp.tsx';
import { DEFAULT_TERMINAL_CLIENT_CONFIG } from '../src/tui/native/types.ts';
import { utf8ByteLength } from '../src/util/redactText.ts';
import {
  createMockTransport,
  makeMessageReceipt,
  makeSnapshot,
  NOW,
  REG_1,
  SUB_1,
  TARGET,
  waitFor,
} from './helpers/nativeClientTuiFixture.ts';

describe('NativeClientApp UI, controls, and viewport integration', () => {
  test('strictly bounds rendered height <= rows even with 65-line streaming output, and stays idle with zero extra frames', async () => {
    const longText = Array.from({ length: 65 }, (_, i) => `Stream row ${i + 1}`).join(
      '\n',
    );
    const transport = createMockTransport({
      async *watchNative(_cursor, signal) {
        yield makeSnapshot({
          state: 'idle',
          records: [
            {
              sequence: 1,
              at: NOW,
              turnId: 'turn-1',
              itemId: 'asst-long',
              kind: 'assistant',
              operation: 'append',
              revision: 1,
              text: longText,
              offsetBytes: 0,
              totalBytes: utf8ByteLength(longText),
              omittedBytes: 0,
              prefixKnown: true,
              complete: true,
              status: null,
              tool: null,
            },
          ],
        });
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });

    const screen = render(
      createElement(NativeClientApp, {
        transport,
        config: DEFAULT_TERMINAL_CLIENT_CONFIG,
        onDetach: () => {},
        columns: 72,
        rows: 16,
      }),
    );

    await waitFor(() => (screen.lastFrame() ?? '').includes('Stream row 65'));
    const frame = screen.lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(16);

    // Idle invariant: once settled in 'idle', zero spinner ticks should fire
    await Bun.sleep(80);
    const settledFrames = screen.frames.length;
    await Bun.sleep(260);
    expect(screen.frames.length).toBe(settledFrames);

    screen.unmount();
  });

  test('Ctrl+C interrupts working turn / clears draft / double-press detaches, and Ctrl+D detaches immediately', async () => {
    let interrupts = 0;
    let detaches = 0;
    const snapHolder: { push?: (s: ControlNativeSnapshot) => void } = {};
    const transport = createMockTransport({
      async *watchNative(_cursor, signal) {
        yield makeSnapshot({
          state: 'working',
          turn: { id: 'turn-live', status: 'inProgress', startedAt: NOW },
        });
        while (!signal.aborted) {
          const next = await new Promise<ControlNativeSnapshot | null>((resolve) => {
            snapHolder.push = resolve;
            signal.addEventListener('abort', () => resolve(null), { once: true });
          });
          if (next === null) break;
          yield next;
        }
      },
      interruptTurn: async () => {
        interrupts += 1;
      },
    });

    const screen = render(
      createElement(NativeClientApp, {
        transport,
        config: DEFAULT_TERMINAL_CLIENT_CONFIG,
        onDetach: () => {
          detaches += 1;
        },
        columns: 80,
        rows: 20,
      }),
    );

    await waitFor(() => (screen.lastFrame() ?? '').includes('working'));
    // Ctrl+C while working -> interrupts turn, does NOT detach
    screen.stdin.write('\x03');
    await waitFor(() => interrupts === 1);
    expect(detaches).toBe(0);

    // Transition to idle
    snapHolder.push?.(
      makeSnapshot({ sequence: 2, reset: null, state: 'idle', turn: null }),
    );
    await waitFor(() => (screen.lastFrame() ?? '').includes('idle'));

    // Type draft, single Ctrl+C clears draft without detaching
    screen.stdin.write('hello draft');
    await waitFor(() => (screen.lastFrame() ?? '').includes('hello draft'));
    screen.stdin.write('\x03');
    await waitFor(() => !(screen.lastFrame() ?? '').includes('hello draft'));
    expect(detaches).toBe(0);

    // Empty draft: first Ctrl+C asks confirmation, second Ctrl+C detaches
    screen.stdin.write('\x03');
    await waitFor(() => (screen.lastFrame() ?? '').includes('Press Ctrl+C again'));
    expect(detaches).toBe(0);
    screen.stdin.write('\x03');
    await waitFor(() => detaches === 1);

    // Ctrl+D always detaches cleanly
    screen.stdin.write('\x04');
    await waitFor(() => detaches === 2);

    screen.unmount();
  });

  test('SESSION_SLEEPING with autoWake:false stops reconnecting (no storm) and wakes cleanly on send', async () => {
    let watchCalls = 0;
    let wakeCalls = 0;
    const sentBodies: string[] = [];
    let awake = false;

    const transport = createMockTransport({
      getSession: async () => {
        throw new Error('offline');
      },
      async *watchNative(_cursor, signal) {
        watchCalls += 1;
        if (!awake) {
          throw refusals.errors.SESSION_SLEEPING();
        }
        yield makeSnapshot({ state: 'idle' });
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      wakeSession: async (inp) => {
        wakeCalls += 1;
        awake = true;
        return {
          target: TARGET,
          registrationGeneration: inp.registrationGeneration,
          operationId: inp.operationId,
          state: 'awake',
          release: 'processReleased',
          nativeId: 'native-1',
          duplicate: false,
        };
      },
      sendMessage: async (inp) => {
        sentBodies.push(inp.body);
        return makeMessageReceipt(inp.messageId);
      },
    });

    let allowGetSession = false;
    transport.getSession = async () => {
      if (!allowGetSession) throw new Error('wait');
      return {
        identity: TARGET,
        registrationGeneration: REG_1,
        runtime: 'native',
        pinned: false,
        state: 'stopped',
        availability: 'unavailable',
        reason: null,
        observedAt: NOW,
        expiresAt: NOW,
        turn: null,
        model: null,
        selection: null,
        nativeSelection: null,
        capabilities: { message: true, start: true, interrupt: true, wait: true },
      };
    };

    const screen = render(
      createElement(NativeClientApp, {
        transport,
        config: { ...DEFAULT_TERMINAL_CLIENT_CONFIG, autoWake: false },
        onDetach: () => {},
        columns: 80,
        rows: 20,
      }),
    );

    await waitFor(() => (screen.lastFrame() ?? '').includes('Session is sleeping'));
    await Bun.sleep(220);
    // Zero reconnect storm: watchNative was invoked exactly once
    expect(watchCalls).toBe(1);

    // Typing and pressing Enter triggers wakeSession + sendMessage + fresh watchNative subscription
    allowGetSession = true;
    screen.stdin.write('wake up');
    await waitFor(() => (screen.lastFrame() ?? '').includes('wake up'));
    screen.stdin.write('\r');

    await waitFor(
      () => wakeCalls === 1 && sentBodies.includes('wake up') && watchCalls === 2,
    );
    await waitFor(() => (screen.lastFrame() ?? '').includes('idle'));

    screen.unmount();
  });

  test('ComposerBox shows truthful disabledHint for archived/blocked sessions and tiny terminal clamps frame height <= rows', async () => {
    for (const [errCode, expectedHint] of [
      ['ARCHIVED', 'Session archived · Ctrl+D detach'],
      ['SESSION_BLOCKED', 'Session blocked · Ctrl+D detach'],
    ] as const) {
      const transport = createMockTransport({
        watchNative() {
          const failure =
            errCode === 'ARCHIVED'
              ? refusals.errors.ARCHIVED({ message: 'archived' })
              : refusals.errors.SESSION_BLOCKED({ message: 'blocked' });
          return {
            [Symbol.asyncIterator]: () => ({
              next: () => Promise.reject(failure),
            }),
          };
        },
      });
      const screen = render(
        createElement(NativeClientApp, {
          transport,
          config: DEFAULT_TERMINAL_CLIENT_CONFIG,
          onDetach: () => {},
          columns: 80,
          rows: 16,
        }),
      );
      await waitFor(() => (screen.lastFrame() ?? '').includes(expectedHint));
      const frame = screen.lastFrame() ?? '';
      expect(frame).toContain(expectedHint);
      expect(frame).not.toContain('Answer pending prompt above');
      screen.unmount();
    }

    // Tiny terminal (rows: 10) with plan + subagents + approval prompt MUST stay strictly <= 10 lines
    const busySnap = makeSnapshot({
      state: 'waiting-approval',
      plan: {
        steps: [
          { title: 'Step 1', status: 'completed' },
          { title: 'Step 2', status: 'in_progress' },
          { title: 'Step 3', status: 'pending' },
          { title: 'Step 4', status: 'pending' },
        ],
      },
      subagents: [
        {
          conversationId: SUB_1,
          parentSessionId: TARGET.threadId,
          role: 'Worker',
          typeName: 'worker',
          agentName: null,
          state: 'working',
          stepCount: 1,
          nestingDepth: 1,
          directInput: false,
          activeStep: null,
        },
      ],
      pending: [
        {
          requestId: 'req-tiny',
          kind: 'approval',
          approvalKind: 'command',
          turnId: 'turn-1',
          itemId: 'item-1',
          reason: 'Execute command',
          decisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
          scope: null,
          questions: [],
          requestedAt: NOW,
        },
      ],
    });
    const tinyTransport = createMockTransport({
      async *watchNative(_cursor, signal) {
        yield busySnap;
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });
    const tinyScreen = render(
      createElement(NativeClientApp, {
        transport: tinyTransport,
        config: DEFAULT_TERMINAL_CLIENT_CONFIG,
        onDetach: () => {},
        columns: 60,
        rows: 10,
      }),
    );
    await waitFor(() => (tinyScreen.lastFrame() ?? '').includes('Approval required'));
    expect((tinyScreen.lastFrame() ?? '').split('\n').length).toBeLessThanOrEqual(10);
    tinyScreen.unmount();
  });

  test('NativeClientApp handles bracketed paste via Ink usePaste preserving multiline text as one message', async () => {
    const sent: string[] = [];
    const transport = createMockTransport({
      sendMessage: async (inp) => {
        sent.push(inp.body);
        return makeMessageReceipt(inp.messageId);
      },
    });
    const screen = render(
      createElement(NativeClientApp, {
        transport,
        config: DEFAULT_TERMINAL_CLIENT_CONFIG,
        onDetach: () => {},
        columns: 80,
        rows: 20,
      }),
    );

    await waitFor(() => (screen.lastFrame() ?? '').includes('idle'));
    // Send real bracketed paste sequence with CRLF; Ink's usePaste routes it as one paste event (not Enter submit!)
    screen.stdin.write('\x1b[200~first pasted line\r\nsecond pasted line\x1b[201~');
    await waitFor(
      () =>
        (screen.lastFrame() ?? '').includes('first pasted line') &&
        (screen.lastFrame() ?? '').includes('second pasted line'),
    );
    expect(sent).toEqual([]);

    // Plain Enter now submits the entire multiline pasted body as one message
    screen.stdin.write('\r');
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toBe('first pasted line\nsecond pasted line');
    screen.unmount();
  });
});
