/** Whether a value read from outside is one of a closed list. */
export function isOneOf<T>(values: readonly T[], value: unknown): value is T {
  return values.some((each) => each === value);
}
