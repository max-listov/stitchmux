import { isRecord } from '../../src/util/record.ts';

/** A value the test cannot go on without; its absence fails the test by name, not as a `null` read. */
export function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}`);
  return value;
}

type Class<T> = (abstract new (...args: never[]) => unknown) & { readonly prototype: T };

/** A value of the class a test expects, an error it caught most often; anything else is named. */
export function instance<T>(value: unknown, type: Class<T>): T {
  if (value instanceof type) return value;
  throw new Error(`expected ${type.name}, got ${Bun.inspect(value)}`, { cause: value });
}

/** An answer read field by field, once it is known to have fields. */
export function record(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  throw new Error(`expected an object, got ${Bun.inspect(value)}`);
}

/**
 * A type with nothing required of it, six levels down: what a test gives is still checked by name and
 * type. The depth is bounded because a JSON value has none.
 */
type Given<T, Depth extends readonly unknown[] = []> = Depth['length'] extends 6
  ? T
  : T extends (...args: infer A) => infer R
    ? (...args: A) => Given<R, [...Depth, 0]>
    : T extends Promise<infer V>
      ? Promise<Given<V, [...Depth, 0]>>
      : T extends readonly (infer V)[]
        ? readonly Given<V, [...Depth, 0]>[]
        : T extends AsyncIterable<infer V>
          ? AsyncIterable<Given<V, [...Depth, 0]>> | Fields<T, Depth>
          : T extends object
            ? Fields<T, Depth>
            : T;
type Fields<T, Depth extends readonly unknown[]> = {
  readonly [K in keyof T]?: Given<T[K], [...Depth, 0]> | undefined;
};

/**
 * The part of a collaborator a test gives. What is given is checked against the real type, and a read
 * of a field that was not given fails by name instead of handing `undefined` to the code under test.
 */
export function standIn<T extends object>(given: NoInfer<Given<T>>): T {
  const strict = new Proxy(Object(given), {
    get(target, key) {
      if (typeof key === 'string' && !(key in target) && !PROBED.has(key))
        throw new Error(`the test gave no '${key}'`);
      return Reflect.get(target, key);
    },
  });
  if (!isStandInFor<T>(strict)) throw new Error('a stand-in is an object');
  return strict;
}

/** Fields a runtime asks any object for: a promise's, a serialiser's, a matcher's. */
const PROBED = new Set(['then', 'toJSON', 'asymmetricMatch', 'constructor']);

function isStandInFor<T extends object>(given: unknown): given is T {
  return typeof given === 'object' && given !== null;
}

/** An answer to every request, in the place of the network. */
export function fetchStub(
  answer: (...request: Parameters<typeof fetch>) => Promise<Response>,
): typeof fetch {
  return Object.assign(answer, { preconnect: fetch.preconnect });
}

/** An answer as a wire hands it over: JSON, whose type nobody has vouched for yet. */
export const offTheWire = (answer: unknown) =>
  answer === undefined ? undefined : JSON.parse(JSON.stringify(answer));
