import {
  type BoundedAdmission,
  BoundedAdmissionRefusalError,
  type BoundedOperationRunContext,
  type BoundedOperationRunOptions,
} from 'stitchkit/application';

/**
 * A short, bounded wait for a slot in front of a no-queue admission.
 *
 * Reads are cheap and bursty: one client tab asking for four histories at once used to take every
 * read slot on the machine, and the next read from anyone — the same tab's list included — was
 * refused `BUSY`. Here a read that finds every slot taken waits, in arrival order, for one to free,
 * within its own caller budget. It is still refused when the wait is not worth having: when
 * `maxWaiting` reads already wait, when its budget runs out first, or when its caller goes away.
 * Admission itself — the concurrency ceiling, draining — stays the inner admission's, so a slow
 * read still holds a slot and a draining daemon still refuses.
 */
export function withWaitingQueue(
  inner: BoundedAdmission,
  options: { maxWaiting: number },
): BoundedAdmission {
  const waiting: Array<() => void> = [];

  const wakeNext = () => waiting.shift()?.();

  async function waitForTurn(
    deadline: number | undefined,
    signal: AbortSignal | undefined,
    front: boolean,
  ): Promise<void> {
    if (!front && waiting.length >= options.maxWaiting)
      throw new BoundedAdmissionRefusalError('global-concurrency');
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const leave = (error: Error) => {
        const at = waiting.indexOf(wake);
        if (at >= 0) waiting.splice(at, 1);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        reject(error);
      };
      const abort = () =>
        leave(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      const timer =
        deadline === undefined
          ? undefined
          : setTimeout(
              () => leave(new BoundedAdmissionRefusalError('global-concurrency')),
              Math.max(0, deadline - Date.now()),
            );
      if (front) waiting.unshift(wake);
      else waiting.push(wake);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  async function run<T>(
    key: string | undefined,
    work: (context: BoundedOperationRunContext) => T | Promise<T>,
    runOptions: BoundedOperationRunOptions = {},
  ): Promise<T> {
    const deadline =
      runOptions.timeoutMs === undefined ? undefined : Date.now() + runOptions.timeoutMs;
    // Arrival order: while anyone waits, a newcomer waits behind them instead of taking the slot.
    let wait: 'none' | 'back' | 'front' = waiting.length > 0 ? 'back' : 'none';
    for (;;) {
      if (wait !== 'none')
        await waitForTurn(deadline, runOptions.signal, wait === 'front');
      const timeoutMs =
        deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
      try {
        return await inner.run(key, (context) => settleThenWake(work, context), {
          ...(runOptions.signal ? { signal: runOptions.signal } : {}),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
      } catch (error) {
        if (
          !(error instanceof BoundedAdmissionRefusalError) ||
          error.reason !== 'global-concurrency'
        )
          throw error;
        // Refused for capacity. A first attempt joins the back of the queue. A caller that had
        // already waited its turn and lost the slot to a newcomer keeps its place at the head.
        // Either way it wakes nobody: it freed nothing.
        wait = wait === 'none' ? 'back' : 'front';
      }
    }
  }

  /**
   * The slot frees when the work settles, not when its caller stops waiting (a caller whose budget
   * ran out leaves the work running and holding its slot). The next waiter is woken after the inner
   * admission has released the lease — a macrotask later — so its attempt finds the slot free.
   */
  async function settleThenWake<T>(
    work: (context: BoundedOperationRunContext) => T | Promise<T>,
    context: BoundedOperationRunContext,
  ): Promise<T> {
    try {
      return await work(context);
    } finally {
      setImmediate(wakeNext);
    }
  }

  return {
    acquire: (key) => inner.acquire(key),
    run,
    stopAdmission: () => inner.stopAdmission(),
    drain: (drainOptions) => inner.drain(drainOptions),
    force: () => inner.force(),
    getSnapshot: () => inner.getSnapshot(),
  };
}
