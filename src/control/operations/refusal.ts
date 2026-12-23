import {
  BoundedAdmissionRefusalError,
  BoundedOperationWaitError,
} from 'stitchkit/application';
import { ExclusiveLockError } from 'stitchkit/files';
import { refusals } from '../schema/refusals.ts';

/** Monotonic remaining call deadline reader provided by `stitchkit/server`. */
export type RemainingBudget = (reserveMs?: number) => number | undefined;

/**
 * Derive an admission wait budget from the caller's remaining call deadline.
 * Fails fast with definite `TIMEOUT` before starting work when the remaining budget is exhausted.
 */
export function admissionTimeoutMs(
  defaultMs: number,
  remainingTimeoutMs?: RemainingBudget,
): number {
  const remaining = remainingTimeoutMs?.();
  if (remaining === undefined) return defaultMs;
  const reserve = Math.min(1_000, Math.max(25, Math.floor(remaining * 0.15)));
  const bounded = Math.min(defaultMs, remaining - reserve);
  if (bounded < 1) {
    throw refusals.errors.TIMEOUT({
      message: 'Remaining call budget expired before admission',
    });
  }
  return bounded;
}

/** Create a remaining-budget reader bounded by an already-computed outer deadline. */
export function innerBudget(outerDeadlineMs: number): RemainingBudget {
  return (reserveMs = 0) => Math.max(0, outerDeadlineMs - Date.now() - reserveMs);
}

/**
 * Derive an inner operation timer strictly shorter than the outer admission deadline so
 * idempotent pending refusals (`SLEEP_PENDING`, `WAKE_PENDING`) always fire before `TIMEOUT`.
 */
export function innerBudgetMs(
  baseMs: number,
  remainingTimeoutMs?: RemainingBudget,
): number {
  const remaining = remainingTimeoutMs?.();
  if (remaining === undefined) return baseMs;
  const margin = Math.min(500, Math.max(25, Math.floor(remaining * 0.2)));
  return Math.max(1, Math.min(baseMs, remaining - margin));
}

/** Bound `session.sleep-idle` without inflating above a small remaining caller deadline. */
export function sleepIdleBudgetMs(remainingTimeoutMs?: RemainingBudget): number {
  const remaining = remainingTimeoutMs?.();
  if (remaining === undefined) return 22_000;
  const reserve = Math.min(2_000, Math.max(25, Math.floor(remaining * 0.15)));
  if (remaining - reserve < 1) {
    throw refusals.errors.TIMEOUT({
      message: 'Remaining call budget expired before sleep-idle',
    });
  }
  return Math.min(22_000, remaining - reserve);
}

/** A refusal by admission or a missed caller budget, as the control plane reports it. */
export function controlRefusal(error: unknown): never {
  if (error instanceof BoundedAdmissionRefusalError) {
    const draining = error.reason === 'not-accepting' || error.reason === 'upstream';
    throw draining
      ? refusals.errors.UNAVAILABLE({ message: 'Control is draining' })
      : refusals.errors.BUSY({ message: 'Control capacity reached' });
  }
  if (error instanceof BoundedOperationWaitError) {
    throw refusals.errors[error.reason === 'timed-out' ? 'TIMEOUT' : 'CANCELLED']({
      message: 'Control call did not finish within its caller budget',
    });
  }
  if (error instanceof ExclusiveLockError && error.code === 'LOCK_TIMEOUT') {
    throw refusals.errors.BUSY({
      message: 'Control resource lock timed out',
    });
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    throw refusals.errors.TIMEOUT({
      message: 'Control call did not finish within its caller budget',
    });
  }
  throw error;
}
