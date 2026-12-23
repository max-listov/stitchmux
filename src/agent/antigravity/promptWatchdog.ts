export const DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_PROMPT_WATCHDOG_SLICE_MS = 60_000;
export const DEFAULT_PROMPT_WATCHDOG_SLEEP_SLACK_MS = 10_000;

export interface AntigravityPromptWatchdogOptions {
  readonly inactivityTimeoutMs?: number;
  readonly sliceMs?: number;
  readonly sleepSlackMs?: number;
  readonly now?: () => number;
}

export type PromptWatchdogEvaluation =
  | { readonly status: 'disarmed' }
  | {
      readonly status: 'sleep-adjusted';
      readonly turnId: string;
      readonly elapsedSliceMs: number;
    }
  | { readonly status: 'paused'; readonly turnId: string }
  | { readonly status: 'ok'; readonly turnId: string; readonly remainingMs: number }
  | { readonly status: 'timed-out'; readonly turnId: string; readonly idleMs: number };

/**
 * Inactivity watchdog for an active Antigravity `session/prompt` turn.
 *
 * Uses periodic slices (`sliceMs`) so OS host sleep is distinguishable from a genuinely wedged
 * backend: if wall-clock time jumps past `sliceMs + sleepSlackMs` between consecutive checks,
 * the progress timestamp is shifted forward rather than falsely cancelling the turn on wake.
 *
 * The watchdog is explicitly disarmed whenever no active foreground turn is running (including
 * when a turn parks in background wait), and paused while foreground tools, approval prompts,
 * compaction, or active background work hold the turn legitimately open.
 */
export class AntigravityPromptWatchdog {
  readonly inactivityTimeoutMs: number;
  readonly sliceMs: number;
  readonly sleepSlackMs: number;
  private readonly clock: () => number;
  private activeTurnId: string | null = null;
  private lastProgressAt = 0;
  private lastSliceAt = 0;

  constructor(options: AntigravityPromptWatchdogOptions = {}) {
    this.inactivityTimeoutMs =
      options.inactivityTimeoutMs ?? DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS;
    this.sliceMs = options.sliceMs ?? DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
    this.sleepSlackMs = options.sleepSlackMs ?? DEFAULT_PROMPT_WATCHDOG_SLEEP_SLACK_MS;
    this.clock = options.now ?? Date.now;
  }

  get armed(): boolean {
    return this.activeTurnId !== null;
  }

  get turnId(): string | null {
    return this.activeTurnId;
  }

  arm(turnId: string, now = this.clock()): void {
    this.activeTurnId = turnId;
    this.lastProgressAt = now;
    this.lastSliceAt = now;
  }

  resetProgress(now = this.clock()): void {
    if (this.activeTurnId === null) return;
    this.lastProgressAt = now;
  }

  disarm(): void {
    this.activeTurnId = null;
    this.lastProgressAt = 0;
    this.lastSliceAt = 0;
  }

  evaluate(input: {
    readonly now?: number;
    readonly paused: boolean;
  }): PromptWatchdogEvaluation {
    if (this.activeTurnId === null) return { status: 'disarmed' };
    const now = input.now ?? this.clock();
    const turnId = this.activeTurnId;
    const elapsedSliceMs = now - this.lastSliceAt;

    if (elapsedSliceMs > this.sliceMs + this.sleepSlackMs) {
      this.lastProgressAt = now;
      this.lastSliceAt = now;
      return { status: 'sleep-adjusted', turnId, elapsedSliceMs };
    }

    this.lastSliceAt = now;
    if (now < this.lastProgressAt) {
      this.lastProgressAt = now;
    }

    if (input.paused) {
      this.lastProgressAt = now;
      return { status: 'paused', turnId };
    }

    const idleMs = Math.max(0, now - this.lastProgressAt);
    if (idleMs >= this.inactivityTimeoutMs) {
      return { status: 'timed-out', turnId, idleMs };
    }
    return {
      status: 'ok',
      turnId,
      remainingMs: this.inactivityTimeoutMs - idleMs,
    };
  }
}
