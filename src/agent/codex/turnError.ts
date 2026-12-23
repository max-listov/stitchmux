import { z } from 'zod';
import {
  makeNativeTurnError,
  type NativeTurnError,
  type NativeTurnErrorCode,
} from '../../runtime/projectionSchema.ts';
import { sanitizeRuntimeErrorMessage } from '../../util/redactText.ts';

/**
 * `Turn.error` of an App Server `turn/completed`: the provider's message and, when Codex classified
 * it, `codexErrorInfo` — a name (`usageLimitExceeded`, `unauthorized`, …) or an object naming a
 * transport failure with its HTTP status. Everything else on it is not read.
 */
export const CodexTurnErrorSchema = z.looseObject({
  message: z.string(),
  codexErrorInfo: z.unknown().optional(),
});

/** Limits that lift with time or money: a turn refused on one of them is a rate limit. */
const LIMIT_INFOS = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
  'gatewaySpendLimitExceeded',
]);

function code(info: unknown): NativeTurnErrorCode {
  if (typeof info === 'string') {
    if (LIMIT_INFOS.has(info)) return 'rate_limit';
    return info === 'unauthorized' ? 'auth_required' : 'runtime_error';
  }
  // `{ httpConnectionFailed: { httpStatusCode } }` and its siblings: the status says which.
  if (typeof info === 'object' && info !== null) {
    const status = Object.values(info).find(
      (value): value is { httpStatusCode: unknown } =>
        typeof value === 'object' && value !== null && 'httpStatusCode' in value,
    )?.httpStatusCode;
    if (status === 401 || status === 403) return 'auth_required';
    if (status === 429) return 'rate_limit';
  }
  return 'runtime_error';
}

/** A failed turn's error, public-safe: the first line of Codex's own message, classified. */
export function codexTurnError(
  error: z.output<typeof CodexTurnErrorSchema>,
): NativeTurnError {
  return makeNativeTurnError(
    code(error.codexErrorInfo),
    sanitizeRuntimeErrorMessage(error.message),
  );
}

/** The error a `turn/completed` turn carries, only when it failed; completed and interrupted carry none. */
export function failedCodexTurnError(turn: {
  status: string;
  error?: z.output<typeof CodexTurnErrorSchema> | null | undefined;
}): NativeTurnError | undefined {
  if (turn.status !== 'failed') return undefined;
  return codexTurnError(turn.error ?? { message: 'Turn failed' });
}
