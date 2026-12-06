/**
 * Wait for every named concurrent task to settle before reporting any rejection.
 * Ensures sibling child processes or builds exit cleanly before callers run cleanup.
 */
export async function settleNamedTasks<T extends readonly (readonly [string, Promise<unknown>])[]>(
  label: string,
  tasks: T,
): Promise<{ [K in keyof T]: T[K] extends readonly [string, Promise<infer R>] ? R : never }> {
  const settled = await Promise.allSettled(tasks.map(([, promise]) => promise));
  const failures: { name: string; reason: unknown }[] = [];
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    const task = tasks[i];
    if (outcome?.status === 'rejected') {
      failures.push({ name: task?.[0] ?? `task-${i}`, reason: outcome.reason });
    }
  }
  if (failures.length > 0) {
    const detail = failures
      .map(
        ({ name, reason }) =>
          `${name}: ${reason instanceof Error ? reason.message : String(reason)}`,
      )
      .join('; ');
    throw new Error(`${label} (${detail})`, { cause: failures[0]?.reason });
  }
  return settled.map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value) as {
    [K in keyof T]: T[K] extends readonly [string, Promise<infer R>] ? R : never;
  };
}
