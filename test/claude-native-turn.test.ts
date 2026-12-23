import { expect, test } from 'bun:test';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import {
  advanceTurn,
  initialTurn,
  type TurnEvent,
} from '../src/agent/claude/native/turn.ts';
import {
  makeNativeTurnError,
  NATIVE_TURN_ERROR_MAX_BYTES,
  NativeTurnErrorSchema,
} from '../src/runtime/projectionSchema.ts';
import { sanitizeRuntimeErrorMessage, utf8ByteLength } from '../src/util/redactText.ts';

const raw = (type: string) => ({ source: 'claude', type });
const run = (events: readonly TurnEvent[]) => events.reduce(advanceTurn, initialTurn);

const textDelta = (): TurnEvent => ({
  step: 'delta',
  delta: {
    type: 'text',
    turnId: 't1',
    itemId: 'i1',
    text: 'hi',
    raw: raw('stream_event'),
  },
});
const requestDelta = (kind: 'approval' | 'input' = 'approval'): TurnEvent => ({
  step: 'delta',
  delta: {
    type: 'request',
    turnId: 't1',
    itemId: 'req1',
    interactionId: 'int-1',
    kind,
    toolName: 'Bash',
    raw: raw('can_use_tool'),
  },
});
const endDelta = (
  outcome: 'completed' | 'failed' | 'interrupted' = 'completed',
): TurnEvent => ({
  step: 'delta',
  delta: { type: 'turn-end', turnId: 't1', itemId: 'end', outcome, raw: raw('result') },
});
const unhandledDelta = (name: string): TurnEvent => ({
  step: 'delta',
  delta: {
    type: 'error',
    turnId: 't1',
    itemId: `err-${name}`,
    kind: 'unhandled',
    message: name,
    raw: raw(name),
  },
});

test('output makes the session working, and turn-end makes it idle', () => {
  expect(run([textDelta()])).toMatchObject({ state: 'working', status: 'inProgress' });
  expect(run([textDelta(), endDelta()])).toMatchObject({
    state: 'idle',
    status: 'completed',
  });
});

test('a finished turn with an unanswered request is NOT idle', () => {
  const state = run([textDelta(), requestDelta('approval'), endDelta('completed')]);
  expect(state).toMatchObject({
    status: 'completed',
    state: 'waiting-approval',
    outstanding: 1,
  });
  expect(state.state).not.toBe('idle');
});

test('answering the last request releases the session, and only then', () => {
  const two = run([textDelta(), requestDelta('approval'), requestDelta('approval')]);
  expect(two.outstanding).toBe(2);
  const one = advanceTurn(two, { step: 'answered' });
  expect(one).toMatchObject({ outstanding: 1, state: 'waiting-approval' });
  const none = advanceTurn(one, { step: 'answered' });
  expect(none).toMatchObject({ outstanding: 0, state: 'working' });
});

test('answering after the turn already ended leaves it idle, not working', () => {
  const blocked = run([textDelta(), requestDelta('approval'), endDelta('completed')]);
  expect(advanceTurn(blocked, { step: 'answered' })).toMatchObject({
    outstanding: 0,
    state: 'idle',
    status: 'completed',
  });
});

test('an interrupt is a terminal state of its own, distinct from completion', () => {
  const state = advanceTurn(run([textDelta()]), { step: 'interrupted' });
  expect(state).toMatchObject({ status: 'interrupted', state: 'idle', outstanding: 0 });
});

test('an interrupt clears outstanding requests, because nobody will answer them now', () => {
  const blocked = run([textDelta(), requestDelta('approval')]);
  expect(advanceTurn(blocked, { step: 'interrupted' })).toMatchObject({
    outstanding: 0,
    state: 'idle',
  });
});

test('a failure is not a completion', () => {
  expect(
    advanceTurn(run([textDelta()]), { step: 'failed', error: 'transport' }),
  ).toMatchObject({
    status: 'failed',
    state: 'idle',
  });
});

test('unrecognised members are collected once each, and change nothing else', () => {
  const state = run([
    textDelta(),
    unhandledDelta('brand_new'),
    unhandledDelta('brand_new'),
    unhandledDelta('other_new'),
  ]);
  expect(state.unhandled).toEqual(['brand_new', 'other_new']);
  expect(state).toMatchObject({ state: 'working', status: 'inProgress' });
});

test('non-state deltas move nothing at all', () => {
  const before = run([textDelta()]);
  const usage: ExecutorDelta = {
    type: 'usage',
    turnId: 't1',
    itemId: 'u1',
    inputTokens: 10,
    raw: raw('result'),
  };
  const after = advanceTurn(before, { step: 'delta', delta: usage });
  expect(after).toEqual(before);
});

test('a terminal delta never overwrites a status the turn already reached', () => {
  const interrupted = advanceTurn(run([textDelta()]), { step: 'interrupted' });
  const after = advanceTurn(interrupted, endDelta('completed'));
  expect(after.status).toBe('interrupted');
});

test('a failed turn-end outcome marks the turn failed, not completed', () => {
  const failed = advanceTurn(run([textDelta()]), endDelta('failed'));
  expect(failed.status).toBe('failed');
});

test('error deltas record structured turn errors and clear on next turn or non-failed end', () => {
  const rateLimited: TurnEvent = {
    step: 'delta',
    delta: {
      type: 'error',
      turnId: 't1',
      itemId: 'failure',
      kind: 'rateLimited',
      message: "You've hit your weekly limit · resets Dec 14 at 2pm",
      raw: raw('result/success'),
    },
  };
  const failed = run([rateLimited, endDelta('failed')]);
  expect(failed.status).toBe('failed');
  expect(failed.error).toEqual({
    code: 'rate_limit',
    message: "You've hit your weekly limit · resets Dec 14 at 2pm",
  });

  // Negative control: starting the next turn clears prior turn error.
  const nextStarted = advanceTurn(failed, { step: 'started' });
  expect(nextStarted.status).toBe('inProgress');
  expect(nextStarted.error).toBeNull();

  // Negative control: a completed turn drops any stale error.
  const completed = advanceTurn(run([rateLimited]), endDelta('completed'));
  expect(completed.status).toBe('completed');
  expect(completed.error).toBeNull();

  // All non-unhandled ExecutorErrorKind variants map explicitly.
  expect(
    advanceTurn(initialTurn, {
      step: 'delta',
      delta: {
        type: 'error',
        turnId: 't2',
        itemId: 'f2',
        kind: 'authRequired',
        message: 'HTTP 401',
        raw: raw('result'),
      },
    }).error,
  ).toEqual({ code: 'auth_required', message: 'HTTP 401' });

  // Runtime step failure falls back to runtime_error, but preserves a typed rate_limit error.
  expect(
    advanceTurn(initialTurn, { step: 'failed', error: 'stream ended' }).error,
  ).toEqual({
    code: 'runtime_error',
    message: 'stream ended',
  });
  expect(
    advanceTurn(run([rateLimited]), { step: 'failed', error: 'exit 1' }).error,
  ).toEqual({
    code: 'rate_limit',
    message: "You've hit your weekly limit · resets Dec 14 at 2pm",
  });

  // Race guard: an interrupted turn ignores late error + turn-end(failed) deltas.
  const interrupted = advanceTurn(run([textDelta()]), { step: 'interrupted' });
  const afterLateError = advanceTurn(interrupted, rateLimited);
  expect(afterLateError.status).toBe('interrupted');
  expect(afterLateError.error).toBeNull();
  const afterLateEnd = advanceTurn(afterLateError, endDelta('failed'));
  expect(afterLateEnd.status).toBe('interrupted');
  expect(afterLateEnd.error).toBeNull();

  // Projection mirrors interrupted status on terminal item instead of raw delta.outcome.
  const proj = new ClaudeNativeProjection();
  proj.beginTurn('t-race', new Date().toISOString());
  proj.applyDelta({
    type: 'text',
    turnId: 't-race',
    itemId: 'i1',
    text: 'partial',
    raw: raw('stream_event'),
  });
  proj.turn = advanceTurn(proj.turn, { step: 'interrupted' });
  proj.applyDelta({
    type: 'error',
    turnId: 't-race',
    itemId: 'failure',
    kind: 'rateLimited',
    message: 'late error',
    raw: raw('result'),
  });
  proj.applyDelta({
    type: 'turn-end',
    turnId: 't-race',
    itemId: 'end',
    outcome: 'failed',
    raw: raw('result'),
  });
  const term = proj.items.find((it) => it.kind === 'terminal' && it.turnId === 't-race');
  expect(term).toMatchObject({ status: 'interrupted', text: null });
  expect(term?.error).toBeUndefined();
  const textItem = proj.items.find(
    (it) => it.kind === 'assistant' && it.turnId === 't-race',
  );
  // Partial assistant output on an interrupted turn stays `updated` (not finalized as complete).
  expect(textItem?.stage).toBe('updated');
});

test('makeNativeTurnError and sanitizeRuntimeErrorMessage redact secrets, strip paths, and enforce UTF-8 byte budget', () => {
  const redacted = makeNativeTurnError(
    'auth_required',
    'Invalid Authorization: Bearer sk-ant-api03-1234567890abcdef1234567890 and API_KEY=supersecretvalue',
  );
  expect(redacted.message).not.toContain('sk-ant-api03-');
  expect(redacted.message).not.toContain('supersecretvalue');
  expect(redacted.message).toContain('[REDACTED]');

  const multiByte = makeNativeTurnError('rate_limit', '🚀'.repeat(400));
  expect(utf8ByteLength(multiByte.message)).toBeLessThanOrEqual(
    NATIVE_TURN_ERROR_MAX_BYTES,
  );
  expect(NativeTurnErrorSchema.safeParse(multiByte).success).toBe(true);
  // Ensure no unpaired surrogate code units were left at the truncation boundary.
  expect(multiByte.message.isWellFormed()).toBe(true);

  const sanitized = sanitizeRuntimeErrorMessage(
    new Error(
      'ENOENT: open /Users/user/private/token.json failed with Bearer secret_token_12345678\n    at internal (/Users/user/app.ts:42:5)',
    ),
  );
  expect(sanitized).not.toContain('/Users/user');
  expect(sanitized).not.toContain('secret_token_12345678');
  expect(sanitized).not.toContain('\n');
  expect(sanitized).toContain('[path]');
  expect(sanitized).toContain('[REDACTED]');

  // URL paths must not be misclassified as local filesystem paths.
  const urlErr = sanitizeRuntimeErrorMessage(
    new Error('Upstream 503 from https://api.example.com/tmp/v1/messages'),
  );
  expect(urlErr).toBe('Upstream 503 from https://api.example.com/tmp/v1/messages');

  // Negative controls on NativeTurnErrorSchema.
  expect(
    NativeTurnErrorSchema.safeParse({ code: 'rate_limit', message: '' }).success,
  ).toBe(false);
  expect(
    NativeTurnErrorSchema.safeParse({ code: 'bogus', message: 'fail' }).success,
  ).toBe(false);
  expect(
    NativeTurnErrorSchema.safeParse({ code: 'rate_limit', message: 'é'.repeat(600) })
      .success,
  ).toBe(false);
});
