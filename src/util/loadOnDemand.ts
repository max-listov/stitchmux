/**
 * Load a module at the moment an operation needs it, not when the process starts.
 *
 * Only for a module whose evaluation is measured to cost something (tens of milliseconds, on a path
 * that runs on every turn) or whose path is known only at run time. Everything else is a plain
 * `import`.
 */
export function loadOnDemand<T>(load: () => Promise<T>): Promise<T> {
  return load();
}
