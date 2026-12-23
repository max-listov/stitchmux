import { z } from 'zod';
import {
  makeNativeTurnError,
  type NativeTurnError,
  type NativeTurnErrorCode,
} from '../../runtime/projectionSchema.ts';
import { sanitizeRuntimeErrorMessage } from '../../util/redactText.ts';

/**
 * The reason OpenCode gave for a failed turn, as the driver's message record carries it: 1.x names
 * the error (`ProviderAuthError`, `APIError` with `statusCode`, `UnknownError`); the 2.x adapter
 * carries `Session.StructuredError` the same way (`provider.transport` with the HTTP `status`).
 */
const ErrorDataSchema = z
  .object({
    message: z.string().optional(),
    statusCode: z.number().int().optional(),
    retryAfterMs: z.number().nonnegative().optional(),
  })
  .loose();

function code(
  name: string,
  status: number | undefined,
  retry: boolean,
): NativeTurnErrorCode {
  if (
    name === 'ProviderAuthError' ||
    /auth/i.test(name) ||
    status === 401 ||
    status === 403
  )
    return 'auth_required';
  if (status === 429 || retry || /rate.?limit/i.test(name)) return 'rate_limit';
  return 'runtime_error';
}

/** A failed turn's error, public-safe: `<native name>: <first line of its message>`. */
export function openCodeTurnError(error: {
  name: string;
  data: unknown;
}): NativeTurnError {
  const data = ErrorDataSchema.safeParse(error.data ?? {});
  const message = data.success ? data.data.message?.trim() : undefined;
  const status = data.success ? data.data.statusCode : undefined;
  const retry = data.success && data.data.retryAfterMs !== undefined;
  const text = message ? `${error.name}: ${message}` : error.name;
  return makeNativeTurnError(
    code(error.name, status, retry),
    sanitizeRuntimeErrorMessage(text),
  );
}
