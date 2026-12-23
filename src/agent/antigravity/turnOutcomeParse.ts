import type {
  ExecutorErrorKind,
  ExecutorThreadDisposition,
} from 'stitchkit/agent-executor';
import type { AcpPromptOutcomeOverride } from 'stitchkit/agent-executor/acp';
import { z } from 'zod';

const ERROR_STEP_TYPE = 17; // CORTEX_STEP_TYPE_ERROR_MESSAGE
const MAX_VALIDATION_URL_LENGTH = 2_048;

const API_ERROR_RE =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
const STATUS_ERROR_RE = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const ERROR_JSON_START_RE = /\{\s*"error"\s*:/g;
const QUOTA_EXHAUSTED_RE = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
const INVALID_THINKING_SIGNATURE_RE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP_RE = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const RESET_DELAY_RE =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RETRY_DELAY_RE =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RESETS_IN_RE =
  /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const CONTROL_CHAR_RE = /\p{Cc}/u;

const VerificationErrorResponseSchema = z.object({
  error: z.object({
    code: z.literal(403),
    status: z.literal('PERMISSION_DENIED'),
    details: z.array(z.unknown()),
  }),
});

const VerificationErrorInfoSchema = z.object({
  '@type': z.literal('type.googleapis.com/google.rpc.ErrorInfo'),
  domain: z.literal('cloudcode-pa.googleapis.com'),
  reason: z.literal('VALIDATION_REQUIRED'),
  metadata: z.object({ validation_url: z.unknown().optional() }).nullish(),
});

const TRUSTED_VALIDATION_HOSTS = new Set<string>([
  'accounts.google.com',
  'myaccount.google.com',
]);

export type AntigravityTurnOutcomeCode =
  | 'quota-exhausted'
  | 'invalid-thinking-signature'
  | 'validation-required'
  | 'rate-limit'
  | 'transient-404'
  | 'upstream-5xx'
  | 'api-error';

export interface AntigravityTurnOutcomeResult {
  readonly override: AcpPromptOutcomeOverride;
  readonly code: AntigravityTurnOutcomeCode;
  readonly resetsAt?: string;
  readonly validationUrl?: string;
  readonly transientResume?: boolean;
  readonly retryable?: boolean;
}

export interface AntigravityLastStep {
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | string | null;
  readonly reachedModel: boolean;
}

export interface InspectAntigravityTurnOutcomeInput {
  readonly stopReason: string;
  readonly step?: AntigravityLastStep | null | undefined;
  readonly nowMs?: number | undefined;
}

function buildOutcome(params: {
  readonly code: AntigravityTurnOutcomeCode;
  readonly errorKind: ExecutorErrorKind;
  readonly message: string;
  readonly threadDisposition: ExecutorThreadDisposition;
  readonly retryable: boolean;
  readonly resetsAt?: string | undefined;
  readonly validationUrl?: string | undefined;
  readonly transientResume?: boolean | undefined;
}): AntigravityTurnOutcomeResult {
  const safeMessage =
    params.message.trim() || 'Antigravity stopped this turn because of an error.';
  // Strictly construct only the keys allowed by StitchKit's AcpPromptOutcomeOverrideSchema.
  const override: AcpPromptOutcomeOverride = {
    outcome: 'failed',
    errorKind: params.errorKind,
    message: safeMessage,
    threadDisposition: params.threadDisposition,
  };
  return {
    override,
    code: params.code,
    ...(params.resetsAt !== undefined ? { resetsAt: params.resetsAt } : {}),
    ...(params.validationUrl !== undefined
      ? { validationUrl: params.validationUrl }
      : {}),
    ...(params.transientResume !== undefined
      ? { transientResume: params.transientResume }
      : {}),
    retryable: params.retryable,
  };
}

function decodePayload(payload: Uint8Array | string | null | undefined): string {
  if (typeof payload === 'string') return payload;
  if (payload instanceof Uint8Array) return new TextDecoder().decode(payload);
  return '';
}

function parseApiError(text: string): readonly [string, string, string, string] | null {
  const apiMatch = API_ERROR_RE.exec(text);
  if (apiMatch !== null) {
    return [
      apiMatch[0],
      apiMatch[1] ?? '',
      apiMatch[2] ?? '',
      apiMatch[3] ?? '',
    ] as const;
  }
  const statusMatch = STATUS_ERROR_RE.exec(text);
  if (statusMatch !== null) {
    return [
      statusMatch[0],
      statusMatch[2] ?? '',
      statusMatch[3] ?? '',
      statusMatch[1] ?? '',
    ] as const;
  }
  return null;
}

function parseGoDurationMs(duration: string): number {
  let totalMs = 0;
  for (const match of duration.matchAll(GO_DURATION_PART_RE)) {
    const amount = Number(match[1]);
    const unit = match[2];
    const factor = unit !== undefined ? GO_DURATION_UNIT_MS[unit] : undefined;
    if (!Number.isFinite(amount) || factor === undefined) return 0;
    totalMs += amount * factor;
  }
  return totalMs;
}

function extractResetsAt(text: string, nowMs: number | undefined): string | undefined {
  const rawTimestamp = RESET_TIMESTAMP_RE.exec(text)?.[1];
  if (
    rawTimestamp !== undefined &&
    ISO_TIMESTAMP_RE.test(rawTimestamp) &&
    Number.isFinite(Date.parse(rawTimestamp))
  ) {
    return rawTimestamp;
  }
  const delay =
    RESET_DELAY_RE.exec(text)?.[1] ??
    RETRY_DELAY_RE.exec(text)?.[1] ??
    RESETS_IN_RE.exec(text)?.[1];
  if (delay === undefined || nowMs === undefined || !Number.isFinite(nowMs))
    return undefined;
  const delayMs = parseGoDurationMs(delay);
  if (delayMs <= 0 || !Number.isFinite(delayMs)) return undefined;
  return new Date(nowMs + delayMs).toISOString();
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function sanitizeValidationUrl(raw: unknown): string | undefined {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_VALIDATION_URL_LENGTH
  ) {
    return undefined;
  }
  if (CONTROL_CHAR_RE.test(raw) || /\s/.test(raw)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '')
    return undefined;
  if (!TRUSTED_VALIDATION_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  return raw;
}

function extractVerificationErrorInfo(
  text: string,
): { readonly validationUrl: string | undefined } | undefined {
  for (const match of text.matchAll(ERROR_JSON_START_RE)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(json);
    } catch {
      continue;
    }
    const response = VerificationErrorResponseSchema.safeParse(parsedJson);
    if (!response.success) continue;
    for (const detail of response.data.error.details) {
      const info = VerificationErrorInfoSchema.safeParse(detail);
      if (info.success) {
        return {
          validationUrl: sanitizeValidationUrl(info.data.metadata?.validation_url),
        };
      }
    }
  }
  return undefined;
}

/**
 * Pure classifier for Antigravity ACP turn outcomes.
 *
 * Inspects `stopReason` and the trailing `steps` record produced during the prompt to uncover
 * upstream API failures masked behind `stopReason: "end_turn"`, returning both a strict
 * `AcpPromptOutcomeOverride` and structured host-side metadata.
 */
export function inspectAntigravityTurnOutcome(
  input: InspectAntigravityTurnOutcomeInput,
): AntigravityTurnOutcomeResult | null {
  const { stopReason, step, nowMs } = input;
  const hasErrorStep = step?.type === ERROR_STEP_TYPE;
  if (!hasErrorStep && stopReason !== 'refusal') return null;

  const text = hasErrorStep ? decodePayload(step.payload) : '';
  const apiError = parseApiError(text);
  const resetsAt = extractResetsAt(text, nowMs);

  if (stopReason === 'refusal' || QUOTA_EXHAUSTED_RE.test(text)) {
    return buildOutcome({
      code: 'quota-exhausted',
      errorKind: 'rateLimited',
      message: 'You have reached your Antigravity quota for this period.',
      threadDisposition: 'reusable',
      retryable: true,
      resetsAt,
    });
  }

  if (INVALID_THINKING_SIGNATURE_RE.test(text)) {
    return buildOutcome({
      code: 'invalid-thinking-signature',
      errorKind: 'restartRecommended',
      message:
        "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
      threadDisposition: 'broken',
      retryable: true,
    });
  }

  const verification = extractVerificationErrorInfo(text);
  if (verification !== undefined) {
    return buildOutcome({
      code: 'validation-required',
      errorKind: 'authRequired',
      message: 'Verify your Google account, then retry this turn.',
      threadDisposition: 'reusable',
      retryable: false,
      validationUrl: verification.validationUrl,
    });
  }

  if (apiError === null) {
    return buildOutcome({
      code: 'api-error',
      errorKind: 'unhandled',
      message: 'Antigravity stopped this turn because of an error.',
      threadDisposition: 'reusable',
      retryable: false,
      resetsAt,
    });
  }

  const [, httpStatus, rawMessage, status] = apiError;
  const message = rawMessage.trim();
  const statusCode = Number(httpStatus);

  if (httpStatus === '429' || status === 'RESOURCE_EXHAUSTED') {
    return buildOutcome({
      code: 'rate-limit',
      errorKind: 'rateLimited',
      message: message || 'Antigravity rate limit exceeded.',
      threadDisposition: 'reusable',
      retryable: true,
      resetsAt,
    });
  }

  // A 404 after the model answered in this turn is transient; before, an unknown/unentitled model.
  if (httpStatus === '404' && step?.reachedModel === true) {
    return buildOutcome({
      code: 'transient-404',
      errorKind: 'restartRecommended',
      message: message || 'Antigravity hit a transient 404 after model output.',
      threadDisposition: 'reusable',
      retryable: true,
      transientResume: true,
      resetsAt,
    });
  }

  if (Number.isInteger(statusCode) && statusCode >= 500 && statusCode < 600) {
    return buildOutcome({
      code: 'upstream-5xx',
      errorKind: 'restartRecommended',
      message: message || 'Antigravity upstream server error.',
      threadDisposition: 'reusable',
      retryable: true,
      resetsAt,
    });
  }

  return buildOutcome({
    code: 'api-error',
    errorKind: 'unhandled',
    message: message || 'Antigravity stopped this turn because of an error.',
    threadDisposition: 'reusable',
    retryable: false,
    resetsAt,
  });
}
