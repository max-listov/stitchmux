import { describe, expect, test } from 'bun:test';
import { openCodeTurnError } from '../src/agent/opencode/turnError.ts';

describe('openCodeTurnError', () => {
  test('1.x error records map to the turn error codes', () => {
    expect(
      openCodeTurnError({
        name: 'ProviderAuthError',
        data: { providerID: 'anthropic', message: 'No credentials' },
      }),
    ).toEqual({ code: 'auth_required', message: 'ProviderAuthError: No credentials' });
    expect(
      openCodeTurnError({
        name: 'APIError',
        data: { message: 'Rate limited', statusCode: 429, isRetryable: true },
      }).code,
    ).toBe('rate_limit');
    expect(
      openCodeTurnError({ name: 'UnknownError', data: { message: 'boom' } }),
    ).toEqual({
      code: 'runtime_error',
      message: 'UnknownError: boom',
    });
  });

  test('a cause without a message keeps its name, and secrets and paths do not leak', () => {
    expect(openCodeTurnError({ name: 'MessageOutputLengthError', data: {} })).toEqual({
      code: 'runtime_error',
      message: 'MessageOutputLengthError',
    });
    const leaked = openCodeTurnError({
      name: 'UnknownError',
      data: { message: 'failed reading /Users/user/secret/key.txt\n    at stack frame' },
    });
    expect(leaked.message).not.toContain('/Users/user');
    expect(leaked.message).not.toContain('stack frame');
  });
});
