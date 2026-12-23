import { expect, test } from 'bun:test';
import { observeCodexContent } from '../src/agent/codex/content.ts';
import { OwnedCodexProjection } from '../src/agent/codex/owned/projection.ts';
import { codexTurnError } from '../src/agent/codex/turnError.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import {
  NATIVE_TURN_ERROR_MAX_BYTES,
  NativeTurnErrorSchema,
} from '../src/runtime/projectionSchema.ts';
import { makeMachine, makeSession, UUID } from './helpers.ts';

const session = makeSession({
  agent: 'codex',
  runtime: 'app-server',
  registrationGeneration: crypto.randomUUID(),
});
const machine = makeMachine({ codexBin: '/bin/codex', rcPrefix: 'host-a' });

// The `turn.error` codex-cli 0.178.0 sent with `turn/completed` when its plan was used up.
const USAGE_LIMIT = {
  message:
    'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 22nd, 2026 4:30 AM.',
  codexErrorInfo: 'usageLimitExceeded',
  additionalDetails: null,
  misalignment: null,
};

const completed = (id: string, status: string, error: unknown = null) => ({
  method: 'turn/completed',
  params: { threadId: UUID, turn: { id, status, items: [], error } },
});

test('a failed Codex turn carries its reason on the turn, its native terminal and its content record', () => {
  const p = new OwnedCodexProjection(machine, session, process.pid);
  const buffer = new ContentBuffer(machine, session, crypto.randomUUID());
  const observe = (event: { method: string; params: unknown }) => {
    p.event(event);
    observeCodexContent(buffer, UUID, event);
  };
  const terminal = () =>
    p.snapshot().nativeItems.findLast((item) => item.kind === 'terminal');
  const record = (turnId: string) =>
    buffer
      .snapshot()
      .records.findLast((row) => row.kind === 'terminal' && row.turnId === turnId);
  const expected = { code: 'rate_limit' as const, message: USAGE_LIMIT.message };

  observe({
    method: 'turn/started',
    params: { threadId: UUID, turn: { id: 'a', status: 'inProgress' } },
  });
  observe(completed('a', 'failed', USAGE_LIMIT));
  expect(p.snapshot()).toMatchObject({ state: 'unknown', reason: 'turn-failed' });
  expect(p.snapshot().turn?.error).toEqual(expected);
  expect(terminal()).toMatchObject({
    status: 'failed',
    text: expected.message,
    error: expected,
  });
  expect(record('a')).toMatchObject({
    status: 'failed',
    text: expected.message,
    error: expected,
  });

  // The next turn starts without the previous one's reason.
  observe({
    method: 'turn/started',
    params: { threadId: UUID, turn: { id: 'b', status: 'inProgress' } },
  });
  expect(p.snapshot().turn).not.toHaveProperty('error');
  // Codex may attach an error to an interrupted turn; only a failed one reports it.
  observe(completed('b', 'interrupted', USAGE_LIMIT));
  expect(p.snapshot().turn).not.toHaveProperty('error');
  expect(terminal()).toMatchObject({ status: 'interrupted', text: null });
  expect(terminal()).not.toHaveProperty('error');
  expect(record('b')).toMatchObject({ status: 'interrupted', text: null });
  expect(record('b')).not.toHaveProperty('error');

  observe({
    method: 'turn/started',
    params: { threadId: UUID, turn: { id: 'c', status: 'inProgress' } },
  });
  observe(completed('c', 'completed'));
  expect(p.snapshot().turn).not.toHaveProperty('error');
  expect(terminal()).toMatchObject({ status: 'completed', text: null });
  expect(terminal()).not.toHaveProperty('error');

  // A failed turn Codex gave no reason for still says it failed.
  observe({
    method: 'turn/started',
    params: { threadId: UUID, turn: { id: 'd', status: 'inProgress' } },
  });
  observe(completed('d', 'failed'));
  expect(p.snapshot().turn?.error).toEqual({
    code: 'runtime_error',
    message: 'Turn failed',
  });
});

test('a Codex turn error is classified by what Codex says it is, and is public-safe', () => {
  const classify = (codexErrorInfo: unknown) =>
    codexTurnError({ message: 'refused', codexErrorInfo }).code;
  expect(classify('usageLimitExceeded')).toBe('rate_limit');
  expect(classify('rateLimitExceeded')).toBe('rate_limit');
  expect(classify('organizationSpendLimitExceeded')).toBe('rate_limit');
  expect(classify('unauthorized')).toBe('auth_required');
  expect(classify({ httpConnectionFailed: { httpStatusCode: 401 } })).toBe(
    'auth_required',
  );
  expect(classify({ responseTooManyFailedAttempts: { httpStatusCode: 429 } })).toBe(
    'rate_limit',
  );
  expect(classify({ responseStreamDisconnected: { httpStatusCode: 502 } })).toBe(
    'runtime_error',
  );
  expect(classify('sandboxError')).toBe('runtime_error');
  expect(classify(null)).toBe('runtime_error');
  expect(classify(undefined)).toBe('runtime_error');

  const error = codexTurnError({
    message: `token sk-proj-${'a'.repeat(40)} rejected for /Users/user/project/file.ts\nstack line`,
    codexErrorInfo: 'unauthorized',
  });
  expect(error.message).not.toContain('sk-proj-');
  expect(error.message).not.toContain('/Users/user/');
  expect(error.message).not.toContain('stack line');
  const long = codexTurnError({ message: 'x'.repeat(5_000) });
  expect(Buffer.byteLength(long.message)).toBeLessThanOrEqual(
    NATIVE_TURN_ERROR_MAX_BYTES,
  );
  expect(NativeTurnErrorSchema.parse(long)).toEqual(long);
});
