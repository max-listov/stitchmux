/** Link an external abort signal to one or more owned AbortControllers; returns an idempotent detach hook. */
export function linkAbortSignal(
  signal: AbortSignal | undefined,
  ...targets: AbortController[]
): () => void {
  if (signal === undefined) return () => {};
  const onAbort = () => {
    for (const target of targets) target.abort(signal.reason);
  };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener('abort', onAbort, { once: true });
  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    signal.removeEventListener('abort', onAbort);
  };
}

/** Race a promise against a cleared, unref'd deadline timer so shutdown never keeps an event loop alive. */
export async function raceUnrefTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
