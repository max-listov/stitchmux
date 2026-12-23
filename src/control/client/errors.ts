import { AppError, isRetryableStatus } from 'stitchkit/contract';
import { ApiError, StreamLineLimitError, StreamTruncatedLineError } from 'stitchkit/http';
import { isRecord } from '../../util/record.ts';
import { refusals } from '../schema/refusals.ts';

/** Transport surface that produced a control failure. */
export type ControlFailureChannel = 'http' | 'stream' | 'transport' | 'unknown';

/** Normalized classification of a control-plane or stream failure. */
export interface ControlFailureClassification {
  readonly retryable: boolean;
  readonly code: string | null;
  readonly status: number | null;
  readonly channel: ControlFailureChannel;
  readonly reason: string;
}

const REFUSAL_NON_RETRYABLE_CODES = Object.entries(refusals.definitions)
  .filter(([, definition]) => definition.retryable === false)
  .map(([code]) => code);

const TRANSPORT_NON_RETRYABLE_CODES = [
  'BAD_REQUEST',
  'FRAME_UNREPRESENTABLE',
  'INPUT_TOO_LARGE',
  'METHOD_NOT_ALLOWED',
  'RESPONSE_CONTRACT_MISMATCH',
  'STREAM_FRAME_TOO_LARGE',
  'STREAM_ITEM_INVALID',
  'STREAM_PROTOCOL_ERROR',
  'STREAM_UNAVAILABLE',
  'UNKNOWN_OPERATION',
  'UNPROCESSABLE_ENTITY',
] as const;

/**
 * Codes that will not succeed on blind retry across HTTP refusals, contract streams, and CLI
 * stream producers. Derived directly from the refusal catalog plus deterministic stream/protocol
 * codes.
 */
export const NON_RETRYABLE_CONTROL_CODES: ReadonlySet<string> = new Set([
  ...REFUSAL_NON_RETRYABLE_CODES,
  ...TRANSPORT_NON_RETRYABLE_CODES,
]);

const STREAM_CODES = new Set([
  'FRAME_UNREPRESENTABLE',
  'INPUT_TOO_LARGE',
  'STREAM_FRAME_TOO_LARGE',
  'STREAM_ITEM_INVALID',
  'STREAM_LIFETIME_EXCEEDED',
  'STREAM_PROTOCOL_ERROR',
  'STREAM_TERMINAL_MISSING',
  'STREAM_TRUNCATED',
  'STREAM_UNAVAILABLE',
]);

const TRANSIENT_CODES = new Set([
  ...Object.entries(refusals.definitions)
    .filter(([, definition]) => definition.retryable === true)
    .map(([code]) => code),
  'CONNECTION_REQUEST_FAILED',
  'CONNECTION_TIMEOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'RATE_LIMITED',
  'REQUEST_ABORTED',
  'REQUEST_TIMEOUT',
  'STREAM_LIFETIME_EXCEEDED',
  'STREAM_TERMINAL_MISSING',
  'STREAM_TRUNCATED',
  'UND_ERR_SOCKET',
]);

const NON_RETRYABLE_HTTP_STATUSES = new Set([
  400, 401, 403, 404, 405, 410, 413, 415, 422,
]);

const NON_RETRYABLE_TEXT_MARKERS: ReadonlyArray<{
  readonly marker: string;
  readonly code: string;
  readonly channel: ControlFailureChannel;
}> = [
  { marker: 'FRAME_UNREPRESENTABLE', code: 'FRAME_UNREPRESENTABLE', channel: 'stream' },
  {
    marker: 'exceeds the bounded parser buffer',
    code: 'FRAME_UNREPRESENTABLE',
    channel: 'stream',
  },
  {
    marker: 'native stream frame exceeds the line budget',
    code: 'FRAME_UNREPRESENTABLE',
    channel: 'stream',
  },
  {
    marker: 'native stream payload exceeds the chunk budget',
    code: 'FRAME_UNREPRESENTABLE',
    channel: 'stream',
  },
  { marker: 'INPUT_TOO_LARGE', code: 'INPUT_TOO_LARGE', channel: 'stream' },
  {
    marker: 'The exact managed session is unavailable',
    code: 'IDENTITY_MISMATCH',
    channel: 'stream',
  },
  { marker: 'STREAM_UNAVAILABLE', code: 'STREAM_UNAVAILABLE', channel: 'stream' },
];

const TRANSIENT_TEXT_MARKERS: ReadonlyArray<{
  readonly marker: string;
  readonly code: string;
}> = [
  { marker: 'ECONNRESET', code: 'ECONNRESET' },
  { marker: 'ECONNREFUSED', code: 'ECONNREFUSED' },
  { marker: 'ETIMEDOUT', code: 'ETIMEDOUT' },
  { marker: 'EPIPE', code: 'EPIPE' },
  { marker: 'UND_ERR_SOCKET', code: 'UND_ERR_SOCKET' },
  { marker: 'socket hang up', code: 'ECONNRESET' },
  { marker: 'unexpected EOF', code: 'EOF' },
  { marker: 'EOF', code: 'EOF' },
];

function channelForCode(
  code: string | null,
  status: number | null,
  fallbackChannel: ControlFailureChannel = 'http',
): ControlFailureChannel {
  if (code !== null && STREAM_CODES.has(code)) return 'stream';
  if (status !== null && status > 0) return 'http';
  if (code === 'REQUEST_ABORTED' || code === 'REQUEST_TIMEOUT') return 'transport';
  return fallbackChannel;
}

function classifyCodeAndStatus(
  code: string | null,
  status: number | null,
  explicitRetryable: boolean | undefined,
  message: string | undefined,
  fallbackChannel: ControlFailureChannel,
): ControlFailureClassification | null {
  const normalizedStatus = status !== null && status > 0 ? status : null;
  const channel =
    code !== null || normalizedStatus !== null
      ? channelForCode(code, normalizedStatus, fallbackChannel)
      : fallbackChannel;
  const reason =
    message && message.length > 0 ? message : (code ?? 'Control request failed');

  // Structured owner policy wins over substring heuristics (e.g. `{ error, retryable }`).
  if (explicitRetryable === false) {
    return { retryable: false, code, status: normalizedStatus, channel, reason };
  }
  if (explicitRetryable === true) {
    return { retryable: true, code, status: normalizedStatus, channel, reason };
  }

  if (code !== null && NON_RETRYABLE_CONTROL_CODES.has(code)) {
    return { retryable: false, code, status: normalizedStatus, channel, reason };
  }
  if (code === 'REQUEST_ABORTED') {
    return {
      retryable: true,
      code: 'REQUEST_ABORTED',
      status: normalizedStatus,
      channel: 'transport',
      reason: 'aborted',
    };
  }
  if (code !== null && TRANSIENT_CODES.has(code)) {
    return { retryable: true, code, status: normalizedStatus, channel, reason };
  }
  if (normalizedStatus !== null) {
    if (NON_RETRYABLE_HTTP_STATUSES.has(normalizedStatus)) {
      return {
        retryable: false,
        code,
        status: normalizedStatus,
        channel: 'http',
        reason,
      };
    }
    if (isRetryableStatus(normalizedStatus) || normalizedStatus >= 500) {
      return { retryable: true, code, status: normalizedStatus, channel: 'http', reason };
    }
  }
  return null;
}

function classifyStructuredPayload(
  payload: unknown,
  fallbackChannel: ControlFailureChannel = 'http',
): ControlFailureClassification | null {
  if (!isRecord(payload)) return null;

  // Contract NDJSON error frame: `{ type: 'error', error: { code, message?, retryable? } }`.
  if (payload.type === 'error' && isRecord(payload.error)) {
    return classifyStructuredPayload(payload.error, 'stream');
  }

  // HTTP error envelope: `{ error: { code, message?, retryable? } }`.
  if (isRecord(payload.error) && typeof payload.error.code === 'string') {
    return classifyStructuredPayload(payload.error, fallbackChannel);
  }

  // CLI stream refusal frame: `{ error: string, retryable?: boolean }`.
  if (typeof payload.error === 'string') {
    const explicit =
      typeof payload.retryable === 'boolean' ? payload.retryable : undefined;
    const message = typeof payload.message === 'string' ? payload.message : payload.error;
    if (explicit !== undefined) {
      return {
        retryable: explicit,
        code: payload.error,
        status: null,
        channel: 'stream',
        reason: message,
      };
    }
    const classified = classifyCodeAndStatus(
      payload.error,
      null,
      undefined,
      message,
      'stream',
    );
    if (classified !== null) return classified;
  }

  // Generic `{ code, status?, retryable?, message? }` error shape.
  if (typeof payload.code === 'string' || typeof payload.status === 'number') {
    const code = typeof payload.code === 'string' ? payload.code : null;
    const status = typeof payload.status === 'number' ? payload.status : null;
    const explicit =
      typeof payload.retryable === 'boolean' ? payload.retryable : undefined;
    const message = typeof payload.message === 'string' ? payload.message : undefined;
    return classifyCodeAndStatus(code, status, explicit, message, fallbackChannel);
  }

  return null;
}

const MAX_JSON_CANDIDATES = 16;

function classifyJsonLine(trimmed: string): ControlFailureClassification | null {
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const structured = classifyStructuredPayload(parsed);
      if (structured !== null) return structured;
    } catch {
      // Non-JSON or prefixed `{...}` lines fall through to bounded suffix scanning.
    }
  }
  const end = trimmed.lastIndexOf('}');
  if (end <= 0) return null;
  let cursor = 0;
  for (let attempts = 0; attempts < MAX_JSON_CANDIDATES; attempts++) {
    const start = trimmed.indexOf('{', cursor);
    if (start < 0 || start >= end) break;
    cursor = start + 1;
    if (start === 0 && end === trimmed.length - 1) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
      const structured = classifyStructuredPayload(parsed);
      if (structured !== null) return structured;
    } catch {
      // Continue scanning left-to-right for the outermost valid JSON refusal object.
    }
  }
  return null;
}

function classifyText(text: string): ControlFailureClassification | null {
  let retryableCandidate: ControlFailureClassification | null = null;
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;

    const structured = classifyJsonLine(trimmed);
    if (structured !== null) {
      if (!structured.retryable) return structured;
      retryableCandidate ??= structured;
      continue;
    }

    if (NON_RETRYABLE_CONTROL_CODES.has(trimmed)) {
      return {
        retryable: false,
        code: trimmed,
        status: null,
        channel: channelForCode(trimmed, null),
        reason: trimmed,
      };
    }

    for (const entry of NON_RETRYABLE_TEXT_MARKERS) {
      if (rawLine.includes(entry.marker)) {
        return {
          retryable: false,
          code: entry.code,
          status: null,
          channel: entry.channel,
          reason: entry.marker,
        };
      }
    }

    for (const entry of TRANSIENT_TEXT_MARKERS) {
      if (rawLine.includes(entry.marker)) {
        retryableCandidate ??= {
          retryable: true,
          code: entry.code,
          status: null,
          channel: 'transport',
          reason: trimmed,
        };
      }
    }
  }
  return retryableCandidate;
}

function classifyWithDepth(value: unknown, depth: number): ControlFailureClassification {
  if (typeof value === 'string') {
    const fromText = classifyText(value);
    if (fromText !== null) return fromText;
    return {
      retryable: true,
      code: null,
      status: null,
      channel: 'unknown',
      reason: value.trim() || 'Unknown control failure',
    };
  }

  if (
    value instanceof StreamLineLimitError ||
    (value instanceof Error && value.name === 'StreamLineLimitError')
  ) {
    return {
      retryable: false,
      code: 'FRAME_UNREPRESENTABLE',
      status: null,
      channel: 'stream',
      reason: value.message || 'Stream frame exceeds its byte limit',
    };
  }

  if (
    value instanceof StreamTruncatedLineError ||
    (value instanceof Error && value.name === 'StreamTruncatedLineError')
  ) {
    return {
      retryable: true,
      code: 'STREAM_TRUNCATED',
      status: null,
      channel: 'stream',
      reason: value.message || 'Stream ended mid-frame',
    };
  }

  if (ApiError.is(value) || AppError.is(value)) {
    const fromApi = classifyCodeAndStatus(
      value.code,
      value.status,
      value.retryable,
      value.message,
      'http',
    );
    if (fromApi !== null) {
      // Unknown transport wrappers (`UNKNOWN_ERROR`) may carry a definitive cause underneath.
      if (
        fromApi.retryable &&
        value.code === 'UNKNOWN_ERROR' &&
        depth < 4 &&
        value.cause
      ) {
        const inner = classifyWithDepth(value.cause, depth + 1);
        if (!inner.retryable || inner.code !== null) return inner;
      }
      return fromApi;
    }
    if (depth < 4 && value.cause !== undefined) {
      const inner = classifyWithDepth(value.cause, depth + 1);
      if (!inner.retryable || inner.code !== null) return inner;
    }
    const fromMessage = classifyText(value.message);
    if (fromMessage !== null) return fromMessage;
    return {
      retryable: true,
      code: value.code,
      status: value.status > 0 ? value.status : null,
      channel: channelForCode(value.code, value.status > 0 ? value.status : null),
      reason: value.message || value.code,
    };
  }

  if (value instanceof Error) {
    if (value.name === 'AbortError') {
      return {
        retryable: true,
        code: 'REQUEST_ABORTED',
        status: null,
        channel: 'transport',
        reason: 'aborted',
      };
    }
    if (value.name === 'TimeoutError') {
      return {
        retryable: true,
        code: 'REQUEST_TIMEOUT',
        status: null,
        channel: 'transport',
        reason: value.message || 'timeout',
      };
    }
    const fromFields = classifyStructuredPayload(value);
    if (fromFields !== null) return fromFields;
    const fromMessage = classifyText(value.message);
    if (fromMessage !== null && !fromMessage.retryable) return fromMessage;
    if (depth < 4 && value.cause !== undefined) {
      const inner = classifyWithDepth(value.cause, depth + 1);
      if (!inner.retryable) return inner;
      if (fromMessage === null && inner.code !== null) return inner;
    }
    if (fromMessage !== null) return fromMessage;
    return {
      retryable: true,
      code: null,
      status: null,
      channel: 'transport',
      reason: value.message || value.name || 'Control transport failure',
    };
  }

  if (isRecord(value)) {
    const fromObject = classifyStructuredPayload(value);
    if (fromObject !== null) return fromObject;
    if (typeof value.message === 'string') {
      const fromMessage = classifyText(value.message);
      if (fromMessage !== null) return fromMessage;
    }
  }

  return {
    retryable: true,
    code: null,
    status: null,
    channel: 'unknown',
    reason: 'Unknown control failure',
  };
}

/**
 * Classify an HTTP `ApiError`, contract stream error, CLI NDJSON error frame, stderr line, or
 * transport failure into a unified retryability verdict.
 */
export function classifyControlFailure(
  errorOrLine: unknown,
): ControlFailureClassification {
  return classifyWithDepth(errorOrLine, 0);
}

/**
 * Return `true` when retrying the same control call or stream subscription cannot succeed and the
 * caller should stop rather than reconnect in a loop.
 */
export function isNonRetryableControlFailure(errorOrLine: unknown): boolean {
  return !classifyControlFailure(errorOrLine).retryable;
}
