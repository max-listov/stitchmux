import { innerBudgetMs, type RemainingBudget } from '../../control/operations/refusal.ts';
import { refusals } from '../../control/schema/refusals.ts';
import type { MachineConfig } from '../../types.ts';

/**
 * How long a wake with no transport deadline over it — the CLI, attach, the daemon's delivery to a
 * sleeping session — waits for the agent to come up. A cold Claude start resumes its transcript and
 * starts its MCP servers before it draws anything: measured over 55 wakes on one machine, p50 10 s,
 * p95 28 s, max 48 s. The control-plane cap below cut roughly one in ten of those off while the
 * session was still coming up, and the CLI then reported a failed wake for a session that started.
 */
export const WAKE_READY_BUDGET_MS = 90_000;

/**
 * Headroom added to a ready-budget caller's outer AbortSignal so reconcile finishes and the inner
 * stage-specific `WAKE_PENDING` timer always fires before the outer signal aborts.
 */
export const WAKE_OUTER_HEADROOM_MS = 15_000;

/**
 * A remote `wake`/`start` forwarded over the fleet transport outlives the far side's whole wake: its
 * reconcile, its ready budget and the transport round trip. Shorter, the local CLI would cut the
 * connection and report an unknown outcome while the far machine is still waking the session.
 */
export const WAKE_COMMAND_TIMEOUT_MS = WAKE_READY_BUDGET_MS + 30_000;

export function wakeOuterSignal(readyBudgetMs: number): AbortSignal {
  return AbortSignal.timeout(readyBudgetMs + WAKE_OUTER_HEADROOM_MS);
}

/**
 * Inside a control-plane call the wake leaves its receipt room within the 30 s service deadline;
 * past it the caller gets `WAKE_PENDING` and retries the same operation.
 */
const TRANSPORT_WAKE_CAP_MS = 25_000;

export interface WakeBudgetOptions {
  /** The caller's remaining call deadline, when the wake runs inside a control-plane call. */
  readonly remainingTimeoutMs?: RemainingBudget | undefined;
  /** Ready budget for a caller with no transport deadline; `WAKE_READY_BUDGET_MS` in production. */
  readonly readyBudgetMs?: number | undefined;
}

/** What the wake is waiting for right now — the cause a timed-out wake reports. */
export interface WakeProgress {
  stage: string;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`;
}

function wakeBudgetMs(m: MachineConfig, options: WakeBudgetOptions): number {
  const baseMs =
    options.readyBudgetMs ?? Math.min(m.codexCorrelationTimeoutMs + 1000, TRANSPORT_WAKE_CAP_MS);
  return innerBudgetMs(baseMs, options.remainingTimeoutMs);
}

/**
 * One abortable budget covers admission, process release, launch and acknowledgement. The refusal
 * is built when the timer fires, so it names the stage the wake was actually stuck at, and it is
 * returned when the timer fires: the work notices the abort only at its next tmux call or file read,
 * and inside a control call the caller's own deadline — tens of milliseconds behind this one on a
 * nearly spent budget — got there first and answered TIMEOUT instead of a retryable WAKE_PENDING.
 * The aborted work unwinds after the refusal has been returned.
 */
export async function withinWakeBudget<T>(
  m: MachineConfig,
  name: string,
  caller: AbortSignal,
  options: WakeBudgetOptions,
  work: (signal: AbortSignal, progress: WakeProgress) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const progress: WakeProgress = { stage: 'waiting for the session lock' };
  const budgetMs = wakeBudgetMs(m, options);
  let expire: (refusal: unknown) => void = () => {};
  const expired = new Promise<never>((_, reject) => {
    expire = reject;
  });
  const timer = setTimeout(() => {
    const refusal = refusals.errors.WAKE_PENDING({
      message: `Session '${name}' did not become ready within ${seconds(budgetMs)}: ${progress.stage}; retry`,
    });
    controller.abort(refusal);
    expire(refusal);
  }, budgetMs);
  const signal = AbortSignal.any([caller, controller.signal]);
  try {
    return await Promise.race([work(signal, progress), expired]);
  } finally {
    clearTimeout(timer);
  }
}
