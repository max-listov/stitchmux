/**
 * A fixed number of slots with a bounded first-come wait for them.
 *
 * `acquire` takes a free slot at once, or waits in arrival order until one is released. It refuses
 * (returns `null`) only when `maxWaiting` callers already wait; a caller whose `signal` aborts
 * leaves the queue with the signal's reason. Every acquired slot must be released exactly once.
 */
export class WaitingSlots {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly slots: number,
    private readonly maxWaiting: number,
  ) {}

  async acquire(signal: AbortSignal): Promise<(() => void) | null> {
    signal.throwIfAborted();
    if (this.active < this.slots && this.waiting.length === 0) return this.lease();
    if (this.waiting.length >= this.maxWaiting) return null;
    await new Promise<void>((resolve, reject) => {
      const turn = () => {
        signal.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        const at = this.waiting.indexOf(turn);
        if (at >= 0) this.waiting.splice(at, 1);
        reject(signal.reason);
      };
      this.waiting.push(turn);
      signal.addEventListener('abort', abort, { once: true });
    });
    // The releasing caller handed its slot over: `active` already counts this one.
    return this.handOver();
  }

  private lease(): () => void {
    this.active++;
    return this.handOver();
  }

  private handOver(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    };
  }
}
