/** The own keys of an object, typed as its keys: `Object.keys` answers with plain strings. */
export function keysOf<T extends object>(of: T): Extract<keyof T, string>[] {
  const keys: Extract<keyof T, string>[] = [];
  for (const key in of) if (Object.hasOwn(of, key)) keys.push(key);
  return keys;
}
