import type {
  MessageOperationEvidence,
  MessageOperationRead,
  MessageOperationResult,
} from '../../chat/messageOperationSchema.ts';
import type { ControlUnaryClient } from '../transport/boundary.ts';
import {
  type ControlFailureClassification,
  classifyControlFailure,
  isNonRetryableControlFailure,
} from './errors.ts';

/** Minimal typed client surface required to reconcile an uncertain message delivery. */
export type MessageOperationClient = Pick<ControlUnaryClient, 'message.operation'>;

/** Bounded polling options for `reconcileUnknownDelivery`. */
export interface ReconcileUnknownDeliveryOptions {
  /** Maximum number of `message.operation` probes. Defaults to 6. */
  readonly maxAttempts?: number;
  /** Maximum wall-clock budget (ms) before returning `pending` or `unknown`. Defaults to 10_000. */
  readonly deadlineMs?: number;
  /** Delay (ms) between consecutive probes. Defaults to 250. */
  readonly pollIntervalMs?: number;
  /** Optional cancellation signal shared with in-flight requests and poll sleeps. */
  readonly signal?: AbortSignal;
  /** Optional clock source (epoch ms) for deterministic testing. */
  readonly now?: () => number;
  /** Optional sleep function for deterministic testing. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Terminal or budget-bounded outcome of reconciling a `delivery: 'unknown'` send. */
export type UnknownDeliveryOutcome =
  | {
      readonly status: 'delivered';
      readonly attempts: number;
      readonly result: MessageOperationResult;
      readonly evidence: MessageOperationEvidence;
      readonly turnId: string | null;
    }
  | {
      readonly status: 'rejected';
      readonly attempts: number;
      readonly result: MessageOperationResult;
      readonly evidence: MessageOperationEvidence;
      readonly turnId: string | null;
      readonly reason: string;
    }
  | {
      readonly status: 'pending';
      readonly attempts: number;
      readonly result: MessageOperationResult;
      readonly evidence: MessageOperationEvidence;
      readonly aborted?: boolean;
      readonly classification?: ControlFailureClassification;
      readonly error?: unknown;
      readonly reason?: string;
    }
  | {
      readonly status: 'unknown';
      readonly attempts: number;
      readonly result?: MessageOperationResult;
      readonly aborted?: boolean;
      readonly classification?: ControlFailureClassification;
      readonly error?: unknown;
      readonly reason: string;
    }
  | {
      readonly status: 'not-found';
      readonly attempts: number;
      readonly classification: ControlFailureClassification;
      readonly error: unknown;
      readonly reason: string;
    }
  | {
      readonly status: 'failed';
      readonly attempts: number;
      readonly classification: ControlFailureClassification;
      readonly error?: unknown;
      readonly reason: string;
    };

const DEFAULT_MAX_ATTEMPTS = 6;
const DEFAULT_DEADLINE_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

const NOT_FOUND_CODES = new Set(['NOT_FOUND', 'IDENTITY_MISMATCH', 'STREAM_UNAVAILABLE']);

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sameIdentity(
  expected: MessageOperationRead,
  actual: MessageOperationResult,
): boolean {
  return (
    actual.messageId === expected.messageId &&
    actual.registrationGeneration === expected.registrationGeneration &&
    actual.target.kind === expected.target.kind &&
    actual.target.source === expected.target.source &&
    actual.target.machine === expected.target.machine &&
    actual.target.agent === expected.target.agent &&
    actual.target.session === expected.target.session &&
    actual.target.threadId === expected.target.threadId
  );
}

function isNotFoundClassification(classification: ControlFailureClassification): boolean {
  return (
    classification.status === 404 ||
    (classification.code !== null && NOT_FOUND_CODES.has(classification.code))
  );
}

/**
 * Reconcile an uncertain (`delivery: 'unknown'`) message send by polling `message.operation`
 * without ever resubmitting the message.
 *
 * Short-circuits immediately on non-retryable failures (`not-found` or `failed`), settles as soon
 * as durable evidence confirms admission/delivery (`delivered`) or terminal failure (`rejected`),
 * and stops cleanly on `maxAttempts`, `deadlineMs`, or `AbortSignal`.
 */
export async function reconcileUnknownDelivery(
  client: MessageOperationClient,
  input: MessageOperationRead,
  options?: ReconcileUnknownDeliveryOptions,
): Promise<UnknownDeliveryOutcome> {
  const maxAttempts = Math.max(
    1,
    Math.floor(options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
  );
  const deadlineMs = Math.max(0, options?.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const pollIntervalMs = Math.max(0, options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const signal = options?.signal;
  const now = options?.now ?? Date.now;
  const sleep = options?.sleep ?? sleepWithSignal;

  if (signal?.aborted) {
    return {
      status: 'unknown',
      attempts: 0,
      aborted: true,
      ...(signal.reason !== undefined ? { error: signal.reason } : {}),
      reason: 'Reconciliation aborted',
    };
  }

  const deadlineAt = now() + deadlineMs;
  let attempts = 0;
  let lastResult: MessageOperationResult | undefined;
  let lastPending: {
    result: MessageOperationResult;
    evidence: MessageOperationEvidence;
  } | null = null;
  let lastError: unknown;
  let lastClassification: ControlFailureClassification | undefined;

  while (attempts < maxAttempts) {
    if (signal?.aborted) break;
    attempts += 1;

    try {
      const endpoint = client['message.operation'];
      const result =
        signal !== undefined && typeof endpoint.withOptions === 'function'
          ? await endpoint.withOptions(input, { signal })
          : await endpoint(input);

      if (!sameIdentity(input, result)) {
        const classification: ControlFailureClassification = {
          retryable: false,
          code: 'IDENTITY_MISMATCH',
          status: null,
          channel: 'http',
          reason: 'Message operation reply changed identity',
        };
        return {
          status: 'failed',
          attempts,
          classification,
          reason: classification.reason,
        };
      }

      lastResult = result;

      if (result.outcome === 'expired') {
        return {
          status: 'unknown',
          attempts,
          result,
          reason: 'Message operation evidence expired',
        };
      }

      if (result.outcome === 'available' && result.evidence !== null) {
        const { evidence } = result;
        if (
          evidence.state === 'admitted' ||
          evidence.state === 'completed' ||
          evidence.state === 'interrupted'
        ) {
          return {
            status: 'delivered',
            attempts,
            result,
            evidence,
            turnId: evidence.turnId,
          };
        }
        if (evidence.state === 'failed') {
          return {
            status: 'rejected',
            attempts,
            result,
            evidence,
            turnId: evidence.turnId,
            reason: 'Message operation ended in failed state',
          };
        }
        lastPending = { result, evidence };
      }
    } catch (error) {
      lastError = error;
      if (signal?.aborted) break;

      const classification = classifyControlFailure(error);
      lastClassification = classification;
      if (isNonRetryableControlFailure(error)) {
        if (isNotFoundClassification(classification)) {
          return {
            status: 'not-found',
            attempts,
            classification,
            error,
            reason: classification.reason,
          };
        }
        return {
          status: 'failed',
          attempts,
          classification,
          error,
          reason: classification.reason,
        };
      }
    }

    if (attempts >= maxAttempts) break;
    const remainingBudgetMs = deadlineAt - now();
    if (remainingBudgetMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingBudgetMs), signal);
    if (signal?.aborted) break;
    if (now() >= deadlineAt) break;
  }

  const aborted = signal?.aborted === true;
  if (lastPending !== null) {
    return {
      status: 'pending',
      attempts,
      result: lastPending.result,
      evidence: lastPending.evidence,
      ...(aborted ? { aborted: true } : {}),
      ...(lastClassification !== undefined ? { classification: lastClassification } : {}),
      ...(lastError !== undefined ? { error: lastError } : {}),
      ...(aborted
        ? { reason: 'Reconciliation aborted' }
        : lastClassification !== undefined
          ? { reason: lastClassification.reason }
          : {}),
    };
  }

  return {
    status: 'unknown',
    attempts,
    ...(lastResult !== undefined ? { result: lastResult } : {}),
    ...(aborted ? { aborted: true } : {}),
    ...(lastClassification !== undefined ? { classification: lastClassification } : {}),
    ...(lastError !== undefined ? { error: lastError } : {}),
    reason: aborted
      ? 'Reconciliation aborted'
      : (lastClassification?.reason ?? 'Message operation evidence is unavailable'),
  };
}
