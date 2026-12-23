import { describe, expect, test } from 'bun:test';
import type { LogRow } from '../src/chat/feedSchema.ts';
import {
  applyChatLogRow,
  applyNativeSnapshot,
  applyOptimisticSend,
  applyTranscriptResult,
  applyTranscriptUnsupported,
  createInitialNativeClientState,
} from '../src/tui/native/state.ts';
import {
  MSG_UUID_1,
  makeAssistantMsg,
  makePendingApproval,
  makeRecord,
  makeSnapshot,
  makeTerminalRecord,
  makeTranscript,
  makeTranscriptMsg,
  NOW,
  REG_1,
  shownEntries,
  TARGET,
} from './helpers/nativeClientStateFixture.ts';

describe('transcript & live reconciliation (src/tui/native/state.ts)', () => {
  test('omittedPending > 0 retains existing pending list and increments pendingRefreshNonce on every frame', () => {
    let state = createInitialNativeClientState({ target: TARGET, isRemote: false });
    const req1 = makePendingApproval('req-1');
    state = applyNativeSnapshot(
      state,
      makeSnapshot({ pending: [req1], omittedPending: 0 }),
    );
    expect(state.pending).toHaveLength(1);
    expect(state.pendingRefreshNonce).toBe(0);

    state = applyNativeSnapshot(
      state,
      makeSnapshot({ sequence: 2, pending: [], omittedPending: 2 }),
    );
    expect(state.pending.map((p) => p.requestId)).toEqual(['req-1']);
    expect(state.omittedPending).toBe(2);
    expect(state.pendingRefreshNonce).toBe(1);

    // Consecutive frame with omittedPending > 0 bumps pendingRefreshNonce again so transient failures retry
    state = applyNativeSnapshot(
      state,
      makeSnapshot({ sequence: 3, pending: [], omittedPending: 2 }),
    );
    expect(state.pendingRefreshNonce).toBe(2);

    state = applyNativeSnapshot(
      state,
      makeSnapshot({ sequence: 4, pending: [], omittedPending: 0 }),
    );
    expect(state.pending).toEqual([]);
    expect(state.omittedPending).toBe(0);
    expect(state.pendingRefreshNonce).toBe(2);
  });

  test('idle attach Case A: transcript loads first, then idle baseline deduplicates completed reply, reasoning, and terminal', () => {
    let state = createInitialNativeClientState({
      target: TARGET,
      isRemote: false,
      showReasoning: true,
    });
    state = applyTranscriptResult(
      state,
      makeTranscript(
        [
          makeTranscriptMsg({ id: 'u1', role: 'user', kind: 'message', text: 'Hi' }),
          makeAssistantMsg('a1', 'Final answer!'),
        ],
        2,
      ),
    );
    expect(state.transcriptLoaded).toBe(true);

    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        reset: 'initial',
        sequence: 5,
        state: 'idle',
        turn: null,
        baseline: [
          makeRecord({
            sequence: 3,
            itemId: 'r1',
            kind: 'reasoning-summary',
            operation: 'replace',
            text: 'Brief summary',
            complete: true,
          }),
          makeRecord({
            sequence: 4,
            itemId: 'asst-1',
            kind: 'assistant',
            operation: 'replace',
            text: 'Final answer!',
            complete: true,
          }),
          makeTerminalRecord({ sequence: 5, itemId: 'term-1' }),
        ],
      }),
    );
    expect(state.live.items.size).toBe(0);
    expect(state.needsTranscriptRefresh).toBe(false);
    const entriesA = shownEntries(state);
    expect(entriesA.filter((e) => e.kind === 'assistant')).toHaveLength(1);
    expect(entriesA.filter((e) => e.kind === 'reasoning')).toHaveLength(0);
  });

  test('idle attach Case B: baseline arrives first, then transcript loads with null cursor and deduplicates cleanly', () => {
    let stateB = createInitialNativeClientState({ target: TARGET, isRemote: false });
    stateB = applyNativeSnapshot(
      stateB,
      makeSnapshot({
        reset: 'initial',
        sequence: 5,
        state: 'idle',
        turn: null,
        baseline: [
          makeRecord({
            sequence: 4,
            itemId: 'asst-1',
            kind: 'assistant',
            operation: 'replace',
            text: 'Final answer!',
            complete: true,
          }),
        ],
      }),
    );
    expect(stateB.live.items.size).toBe(1);
    stateB = applyTranscriptResult(
      stateB,
      makeTranscript([makeAssistantMsg('a1', 'Final answer!')], null),
    );
    expect(stateB.live.items.size).toBe(0);
    expect(shownEntries(stateB).filter((e) => e.kind === 'assistant')).toHaveLength(1);
  });

  test('idle attach Case C: newer reply in baseline not yet flushed to transcript stays visible until transcript catches up', () => {
    let stateC = applyTranscriptResult(
      createInitialNativeClientState({ target: TARGET, isRemote: false }),
      makeTranscript([makeAssistantMsg('a1', 'Old answer')], 1),
    );
    stateC = applyNativeSnapshot(
      stateC,
      makeSnapshot({
        reset: 'initial',
        sequence: 9,
        state: 'idle',
        turn: null,
        baseline: [
          makeRecord({
            sequence: 8,
            turnId: 'turn-2',
            itemId: 'asst-2',
            kind: 'assistant',
            operation: 'replace',
            text: 'Brand new answer',
            complete: true,
          }),
          makeTerminalRecord({ sequence: 9, turnId: 'turn-2', itemId: 'term-2' }),
        ],
      }),
    );
    expect(stateC.needsTranscriptRefresh).toBe(true);
    expect(
      shownEntries(stateC)
        .filter((e) => e.kind === 'assistant')
        .map((e) => e.text),
    ).toEqual(['Old answer', 'Brand new answer']);
  });

  test('idle attach Case D (Order 2): baseline before stale transcript stays visible and retires once transcript advances', () => {
    let stateD = createInitialNativeClientState({ target: TARGET, isRemote: false });
    stateD = applyNativeSnapshot(
      stateD,
      makeSnapshot({
        reset: 'initial',
        sequence: 9,
        state: 'idle',
        turn: null,
        baseline: [
          makeRecord({
            sequence: 8,
            turnId: 'turn-2',
            itemId: 'asst-2',
            kind: 'assistant',
            operation: 'replace',
            text: 'Brand new answer',
            complete: true,
          }),
          makeTerminalRecord({ sequence: 9, turnId: 'turn-2', itemId: 'term-2' }),
        ],
      }),
    );
    stateD = applyTranscriptResult(
      stateD,
      makeTranscript([makeAssistantMsg('a1', 'Old answer')], 1),
    );
    expect(
      shownEntries(stateD)
        .filter((e) => e.kind === 'assistant')
        .map((e) => e.text),
    ).toEqual(['Old answer', 'Brand new answer']);
    // Once transcript advances to line 2 with the flushed reply, the live copy retires cleanly.
    stateD = applyTranscriptResult(
      stateD,
      makeTranscript(
        [
          makeAssistantMsg('a1', 'Old answer'),
          makeAssistantMsg('a2', 'Brand new answer'),
        ],
        2,
      ),
    );
    expect(
      shownEntries(stateD)
        .filter((e) => e.kind === 'assistant')
        .map((e) => e.text),
    ).toEqual(['Old answer', 'Brand new answer']);
    expect(stateD.live.items.size).toBe(0);
  });

  test('idle attach Case E (Multi-block turn): deduplicates preamble without dropping unmatched final reply', () => {
    let stateE = applyTranscriptResult(
      createInitialNativeClientState({ target: TARGET, isRemote: false }),
      makeTranscript([makeAssistantMsg('a1', 'Let me check')], 1),
    );
    stateE = applyNativeSnapshot(
      stateE,
      makeSnapshot({
        reset: 'initial',
        sequence: 12,
        state: 'idle',
        turn: null,
        baseline: [
          makeRecord({
            sequence: 10,
            turnId: 'turn-multi',
            itemId: 'asst-pre',
            kind: 'assistant',
            operation: 'replace',
            text: 'Let me check',
            complete: true,
          }),
          makeRecord({
            sequence: 11,
            turnId: 'turn-multi',
            itemId: 'asst-final',
            kind: 'assistant',
            operation: 'replace',
            text: 'Final answer',
            complete: true,
          }),
          makeTerminalRecord({
            sequence: 12,
            turnId: 'turn-multi',
            itemId: 'term-multi',
          }),
        ],
      }),
    );
    expect(
      shownEntries(stateE)
        .filter((e) => e.kind === 'assistant')
        .map((e) => e.text),
    ).toEqual(['Let me check', 'Final answer']);
  });

  test('idle attach Case F (Multi-turn reconnect): deduplicates all earlier turns already in transcript', () => {
    let stateF = applyTranscriptResult(
      createInitialNativeClientState({ target: TARGET, isRemote: false }),
      makeTranscript(
        [
          makeTranscriptMsg({ id: 'u1', role: 'user', kind: 'message', text: 'first' }),
          makeAssistantMsg('a1', 'Turn 1 ok'),
          makeTranscriptMsg({ id: 'u2', role: 'user', kind: 'message', text: 'second' }),
          makeAssistantMsg('a2', 'Turn 2 ok'),
        ],
        4,
      ),
    );
    stateF = applyNativeSnapshot(
      stateF,
      makeSnapshot({
        reset: 'initial',
        sequence: 20,
        state: 'idle',
        turn: null,
        baseline: [
          makeRecord({
            sequence: 10,
            turnId: 'turn-1',
            itemId: 'asst-1',
            kind: 'assistant',
            operation: 'replace',
            text: 'Turn 1 ok',
            complete: true,
          }),
          makeTerminalRecord({ sequence: 11, turnId: 'turn-1', itemId: 'term-1' }),
          makeRecord({
            sequence: 18,
            turnId: 'turn-2',
            itemId: 'asst-2',
            kind: 'assistant',
            operation: 'replace',
            text: 'Turn 2 ok',
            complete: true,
          }),
          makeTerminalRecord({ sequence: 19, turnId: 'turn-2', itemId: 'term-2' }),
        ],
      }),
    );
    expect(stateF.live.items.size).toBe(0);
    expect(
      shownEntries(stateF)
        .filter((e) => e.kind === 'assistant')
        .map((e) => e.text),
    ).toEqual(['Turn 1 ok', 'Turn 2 ok']);
  });

  test('deduplicates transcript + live overlay + optimistic sends and retains live items on UNSUPPORTED', () => {
    let state = createInitialNativeClientState({ target: TARGET, isRemote: false });
    state = applyOptimisticSend(state, { messageId: MSG_UUID_1, body: 'Hello', at: NOW });

    const chatRow: LogRow = {
      messageId: MSG_UUID_1,
      sender: { kind: 'cli', source: 'stitchmux', machine: 'host-a' },
      target: TARGET,
      origin: {
        ingress: 'cli',
        actor: 'human',
        assurance: 'application-attested',
        application: {
          applicationId: 'stitchmux-terminal',
          channelId: 'attach',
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
      from: 'host-a:terminal',
      to: 'host-a:agent-a',
      task: null,
      body: 'Hello',
      note: '',
    };
    state = applyChatLogRow(state, chatRow);
    expect(state.optimisticMessages).toHaveLength(1);

    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 5,
        records: [
          makeRecord({ itemId: 'a1', kind: 'assistant', text: 'Done!', complete: false }),
          makeRecord({
            sequence: 2,
            itemId: 't1',
            kind: 'tool',
            operation: 'lifecycle',
            complete: true,
            tool: {
              callId: 'call-99',
              name: 'read',
              lifecycle: 'completed',
              outcome: 'succeeded',
              exitCode: null,
            },
          }),
          makeTerminalRecord({ sequence: 3, itemId: 'end-1' }),
        ],
      }),
    );

    const unsupported = applyTranscriptUnsupported(state);
    expect(unsupported.transcriptSupported).toBe(false);
    expect(unsupported.live.items.size).toBe(3);

    const framedUser = `[application input via stitchmux/cli@host-a · application: stitchmux-terminal · channel: attach · attributed author: human (application-attested) · id: ${MSG_UUID_1}] Hello`;
    const reconciled = applyTranscriptResult(
      state,
      makeTranscript(
        [
          makeTranscriptMsg({
            id: 'm1',
            role: 'user',
            kind: 'message',
            text: framedUser,
          }),
          makeTranscriptMsg({
            id: 'm2',
            role: 'assistant',
            kind: 'tool_call',
            title: 'read',
            toolName: 'read',
            toolCallId: 'call-99',
            result: 'ok',
          }),
          makeAssistantMsg('m3', 'Done!'),
        ],
        10,
      ),
    );

    expect(reconciled.optimisticMessages).toEqual([]);
    expect(reconciled.live.items.size).toBe(0);
    const entries = shownEntries(reconciled);
    expect(entries.filter((e) => e.kind === 'user')).toHaveLength(1);
    expect(entries.filter((e) => e.kind === 'tool')).toHaveLength(1);
    expect(entries.filter((e) => e.kind === 'assistant')).toHaveLength(1);
  });

  test('applyTranscriptResult retains failed terminal notices when transcript cursor advances while retiring completed ones', () => {
    let state = applyTranscriptResult(
      createInitialNativeClientState({ target: TARGET, isRemote: false }),
      makeTranscript(
        [makeTranscriptMsg({ id: 'u1', role: 'user', kind: 'message', text: 'go' })],
        1,
      ),
    );
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 2,
        state: 'idle',
        turn: {
          id: 'turn-fail',
          status: 'failed',
          startedAt: NOW,
          error: { code: 'rate_limit', message: "You've hit your weekly limit" },
        },
        records: [
          makeTerminalRecord({
            sequence: 2,
            turnId: 'turn-fail',
            itemId: 'turn-fail:end',
            status: 'failed',
            text: "You've hit your weekly limit",
          }),
        ],
      }),
    );

    // Transcript cursor advances (e.g. next user message or synthetic log line): failed terminal survives.
    state = applyTranscriptResult(
      state,
      makeTranscript(
        [
          makeTranscriptMsg({ id: 'u1', role: 'user', kind: 'message', text: 'go' }),
          makeTranscriptMsg({ id: 'u2', role: 'user', kind: 'message', text: 'retry' }),
        ],
        2,
      ),
    );
    const notices = shownEntries(state).filter((e) => e.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      level: 'error',
      text: "You've hit your weekly limit",
    });

    // Negative control: a completed terminal record for a newer turn is still retired once cursor advances.
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 3,
        state: 'idle',
        turn: { id: 'turn-ok', status: 'completed', startedAt: NOW },
        records: [
          makeTerminalRecord({
            sequence: 3,
            turnId: 'turn-ok',
            itemId: 'turn-ok:end',
            status: 'completed',
            text: null,
          }),
        ],
      }),
    );
    state = applyTranscriptResult(
      state,
      makeTranscript(
        [
          makeTranscriptMsg({ id: 'u1', role: 'user', kind: 'message', text: 'go' }),
          makeTranscriptMsg({ id: 'u2', role: 'user', kind: 'message', text: 'retry' }),
          makeAssistantMsg('a2', 'Recovered'),
        ],
        3,
      ),
    );
    expect([...state.live.items.values()].some((it) => it.turnId === 'turn-ok')).toBe(
      false,
    );
    expect(
      [...state.live.items.values()].some(
        (it) =>
          it.turnId === 'turn-fail' && it.kind === 'terminal' && it.status === 'failed',
      ),
    ).toBe(true);
  });
});
