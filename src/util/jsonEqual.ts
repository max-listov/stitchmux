import { isJsonObject } from './record.ts';

/**
 * Whether two JSON values are the same: equal primitives, arrays equal element by element, objects
 * with the same keys and equal values, key order ignored.
 *
 * For values that came out of `JSON.parse` or a schema over it. It runs anywhere — the client package
 * root uses it and loads in a browser, where `node:util`'s `isDeepStrictEqual` does not exist.
 */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a))
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => jsonEqual(item, b[index]))
    );
  if (!isJsonObject(a) || !isJsonObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
}
