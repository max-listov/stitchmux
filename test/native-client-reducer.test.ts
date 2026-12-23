import { describe, expect, test } from 'bun:test';
import {
  contentItemKey,
  sliceUtf8FromByteOffset,
} from '../src/conversation/liveContent.ts';
import {
  applyConnectionFailure,
  applyNativeSnapshot,
  applyOptimisticSend,
  createInitialNativeClientState,
  removeOptimisticSend,
} from '../src/tui/native/state.ts';
import { utf8ByteLength } from '../src/util/redactText.ts';
import {
  MSG_UUID_1,
  MSG_UUID_2,
  makeRecord,
  makeSnapshot,
  NOW,
  TARGET,
} from './helpers/nativeClientStateFixture.ts';

describe('state reducer (src/tui/native/state.ts)', () => {
  test('reassembles multibyte UTF-8 append, overlapping replay, and gaps using UTF-8 bytes', () => {
    const part1 = 'Café ';
    const part2 = 'mondé 🚀🎉';
    const part1Bytes = utf8ByteLength(part1);
    const overlapPrefix = 'fé ';
    const overlapStart = utf8ByteLength('Ca');
    expect(part1Bytes).toBeGreaterThan(part1.length);

    let state = createInitialNativeClientState({ target: TARGET, isRemote: false });
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        reset: 'initial',
        sequence: 1,
        records: [
          makeRecord({
            sequence: 1,
            text: part1,
            offsetBytes: 0,
            totalBytes: part1Bytes,
          }),
        ],
      }),
    );

    const overlapChunk = overlapPrefix + part2;
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 2,
        records: [
          makeRecord({
            sequence: 2,
            text: overlapChunk,
            offsetBytes: overlapStart,
            totalBytes: part1Bytes + utf8ByteLength(part2),
          }),
        ],
      }),
    );

    const key = contentItemKey('turn-1', 'item-1');
    const item = state.live.items.get(key);
    expect(item?.text).toBe('Café mondé 🚀🎉');
    expect(item?.endBytes).toBe(utf8ByteLength('Café mondé 🚀🎉'));
    expect(item?.omittedBytes).toBe(0);

    const gapTail = ' fin';
    const gapOffset = (item?.endBytes ?? 0) + 12;
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 3,
        records: [
          makeRecord({
            sequence: 3,
            text: gapTail,
            offsetBytes: gapOffset,
            totalBytes: gapOffset + utf8ByteLength(gapTail),
          }),
        ],
      }),
    );
    const afterGap = state.live.items.get(key);
    expect(afterGap?.omittedBytes).toBe(12);
    expect(afterGap?.text).toBe('Café mondé 🚀🎉 fin');
    expect(sliceUtf8FromByteOffset('🚀mondé', 4)).toBe('mondé');
  });

  test('paginated reset:gap preserves page 1 and protects known complete items at same revision', () => {
    let state = createInitialNativeClientState({ target: TARGET, isRemote: false });
    const fullText = 'Complete baseline item from page 1';
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        reset: 'initial',
        sequence: 1,
        baseline: [
          makeRecord({
            itemId: 'item-a',
            operation: 'replace',
            revision: 2,
            text: fullText,
            offsetBytes: 0,
            prefixKnown: true,
            complete: false,
          }),
        ],
      }),
    );

    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        reset: 'gap',
        sequence: 2,
        baseline: [
          makeRecord({
            itemId: 'item-a',
            operation: 'replace',
            revision: 2,
            text: 'truncated tail',
            offsetBytes: 20,
            omittedBytes: 20,
            prefixKnown: false,
            complete: true,
          }),
          makeRecord({
            itemId: 'item-b',
            operation: 'replace',
            revision: 1,
            text: 'Second item from page 2',
            offsetBytes: 0,
            prefixKnown: true,
            complete: true,
          }),
        ],
      }),
    );

    const itemA = state.live.items.get(contentItemKey('turn-1', 'item-a'));
    const itemB = state.live.items.get(contentItemKey('turn-1', 'item-b'));
    expect(itemA?.text).toBe(fullText);
    expect(itemA?.complete).toBe(true);
    expect(itemB?.text).toBe('Second item from page 2');

    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        reset: null,
        sequence: 3,
        records: [
          makeRecord({
            itemId: 'item-a',
            operation: 'replace',
            revision: 3,
            text: 'New revision content',
            offsetBytes: 10,
            omittedBytes: 10,
            prefixKnown: false,
          }),
        ],
      }),
    );
    expect(state.live.items.get(contentItemKey('turn-1', 'item-a'))?.text).toBe(
      'New revision content',
    );
  });

  test('handles append, replace, and lifecycle records (tool merge + terminal turn closure)', () => {
    let state = createInitialNativeClientState({ target: TARGET, isRemote: false });
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        reset: 'initial',
        sequence: 1,
        records: [
          makeRecord({
            itemId: 'asst-1',
            kind: 'assistant',
            operation: 'append',
            text: 'Running checks',
            complete: false,
          }),
          makeRecord({
            sequence: 2,
            itemId: 'tool-1',
            kind: 'tool',
            operation: 'lifecycle',
            text: null,
            complete: false,
            tool: {
              callId: 'call-42',
              name: 'bash',
              title: 'bun test',
              input: 'bun test',
              lifecycle: 'running',
              outcome: 'unknown',
              exitCode: null,
            },
          }),
        ],
      }),
    );
    expect(state.sessionState).toBe('working');

    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 4,
        records: [
          makeRecord({
            sequence: 3,
            itemId: 'tool-1',
            kind: 'tool',
            operation: 'lifecycle',
            revision: 2,
            text: null,
            complete: true,
            tool: {
              callId: 'call-42',
              name: 'bash',
              lifecycle: 'completed',
              outcome: 'succeeded',
              exitCode: 0,
              output: 'ok',
            },
          }),
          makeRecord({
            sequence: 4,
            itemId: 'term-1',
            kind: 'terminal',
            operation: 'lifecycle',
            text: null,
            complete: true,
            status: 'completed',
          }),
        ],
      }),
    );

    const toolItem = state.live.items.get(contentItemKey('turn-1', 'tool-1'));
    expect(toolItem?.tool?.title).toBe('bun test');
    expect(toolItem?.tool?.input).toBe('bun test');
    expect(toolItem?.tool?.output).toBe('ok');
    expect(toolItem?.tool?.exitCode).toBe(0);
    expect(state.live.items.get(contentItemKey('turn-1', 'asst-1'))?.complete).toBe(true);
    expect(state.needsTranscriptRefresh).toBe(true);
  });

  test('liveFromRecord tracks exact endBytes on partial initial chunk and operation:lifecycle preserves truncation metadata when text is null', () => {
    let state = createInitialNativeClientState({ target: TARGET, isRemote: false });
    // Partial initial record where totalBytes > offsetBytes + text bytes
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        reset: 'initial',
        sequence: 1,
        records: [
          makeRecord({
            sequence: 1,
            itemId: 'partial-1',
            operation: 'append',
            text: 'hello',
            offsetBytes: 0,
            totalBytes: 100,
            complete: false,
          }),
        ],
      }),
    );
    const key1 = contentItemKey('turn-1', 'partial-1');
    expect(state.live.items.get(key1)?.endBytes).toBe(5);
    expect(state.live.items.get(key1)?.totalBytes).toBe(100);

    // Next append at offsetBytes: 5 must append cleanly instead of being dropped!
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 2,
        records: [
          makeRecord({
            sequence: 2,
            itemId: 'partial-1',
            operation: 'append',
            text: ' world',
            offsetBytes: 5,
            totalBytes: 100,
            complete: false,
          }),
        ],
      }),
    );
    expect(state.live.items.get(key1)?.text).toBe('hello world');
    expect(state.live.items.get(key1)?.endBytes).toBe(11);

    // Truncated item receiving lifecycle completion with text:null MUST preserve offsetBytes, omittedBytes, prefixKnown
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 3,
        records: [
          makeRecord({
            sequence: 3,
            itemId: 'trunc-1',
            operation: 'replace',
            text: 'tail only',
            offsetBytes: 40,
            totalBytes: 49,
            omittedBytes: 40,
            prefixKnown: false,
            complete: false,
          }),
        ],
      }),
    );
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 4,
        records: [
          makeRecord({
            sequence: 4,
            itemId: 'trunc-1',
            operation: 'lifecycle',
            text: null,
            offsetBytes: 0,
            totalBytes: 0,
            omittedBytes: 0,
            prefixKnown: true,
            complete: true,
            status: 'completed',
          }),
        ],
      }),
    );
    const trunc = state.live.items.get(contentItemKey('turn-1', 'trunc-1'));
    expect(trunc?.text).toBe('tail only');
    expect(trunc?.offsetBytes).toBe(40);
    expect(trunc?.endBytes).toBe(49);
    expect(trunc?.omittedBytes).toBe(40);
    expect(trunc?.prefixKnown).toBe(false);
    expect(trunc?.complete).toBe(true);

    // removeOptimisticSend removes only the failed id
    let optState = applyOptimisticSend(state, {
      messageId: MSG_UUID_1,
      body: 'keep',
      at: NOW,
    });
    optState = applyOptimisticSend(optState, {
      messageId: MSG_UUID_2,
      body: 'drop',
      at: NOW,
    });
    optState = removeOptimisticSend(optState, MSG_UUID_2);
    expect(optState.optimisticMessages.map((m) => m.messageId)).toEqual([MSG_UUID_1]);
  });

  test('maps connection failure codes cleanly to sleeping/archived/blocked/error/reconnecting', () => {
    const base = createInitialNativeClientState({ target: TARGET, isRemote: false });
    expect(
      applyConnectionFailure(base, {
        code: 'SESSION_SLEEPING',
        message: 'sleep',
        retryable: false,
      }).connectionStatus,
    ).toBe('sleeping');
    expect(
      applyConnectionFailure(base, {
        code: 'ARCHIVED',
        message: 'archived',
        retryable: false,
      }).connectionStatus,
    ).toBe('archived');
    expect(
      applyConnectionFailure(base, {
        code: 'SESSION_BLOCKED',
        message: 'blocked',
        retryable: false,
      }).connectionStatus,
    ).toBe('blocked');
    expect(
      applyConnectionFailure(base, {
        code: 'FORBIDDEN',
        message: 'denied',
        retryable: false,
      }).connectionStatus,
    ).toBe('error');
    expect(
      applyConnectionFailure(base, {
        code: 'UNAVAILABLE',
        message: 'down',
        retryable: true,
      }).connectionStatus,
    ).toBe('reconnecting');
  });
});
