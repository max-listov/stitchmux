import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import type { z } from 'zod';
import { refusals } from '../control/schema/refusals.ts';
import { errnoCode } from '../util/errno.ts';
import { settled, statStamp } from '../util/fileStamp.ts';

const snapshots = new Map<string, { stamp: string; value: unknown }>();
export type PrivateJsonGenerationState =
  | { readonly status: 'missing' }
  | { readonly status: 'invalid' }
  | { readonly status: 'value'; readonly generation: string | null };
type CachedGenerationEntry = {
  readonly stamp: string;
  readonly state: Exclude<PrivateJsonGenerationState, { readonly status: 'missing' }>;
};
const generationSnapshots = new WeakMap<z.ZodType, Map<string, CachedGenerationEntry>>();
const GENERATION_CACHE_LIMIT = 1024;
const privateFile = (stat: BigIntStats, maxBytes: number) => {
  const uid = process.getuid?.();
  return (
    stat.isFile() &&
    uid !== undefined &&
    stat.uid === BigInt(uid) &&
    (stat.mode & 0o077n) === 0n &&
    stat.size <= BigInt(maxBytes)
  );
};

function generationCacheFor(schema: z.ZodType): Map<string, CachedGenerationEntry> {
  let cache = generationSnapshots.get(schema);
  if (cache === undefined) {
    cache = new Map();
    generationSnapshots.set(schema, cache);
  }
  return cache;
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function readVerifiedJson<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes: number,
):
  | {
      readonly status: 'value';
      readonly value: T;
      readonly stamp: string;
      readonly settled: boolean;
    }
  | { readonly status: 'invalid'; readonly stamp: string; readonly settled: boolean }
  | { readonly status: 'missing' }
  | { readonly status: 'unstable' } {
  let fd: number | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!privateFile(before, maxBytes)) {
      return { status: 'invalid', stamp: statStamp(before), settled: false };
    }
    const stamp = statStamp(before);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    if (!privateFile(stat, maxBytes)) {
      return { status: 'invalid', stamp, settled: false };
    }
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    if (size > maxBytes) {
      return { status: 'invalid', stamp, settled: false };
    }
    const raw: unknown = JSON.parse(bytes.toString('utf8', 0, size));
    const after = lstatSync(path, { bigint: true });
    const unchanged =
      statStamp(fstatSync(fd, { bigint: true })) === stamp && statStamp(after) === stamp;
    if (!unchanged) return { status: 'unstable' };
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return { status: 'invalid', stamp, settled: settled(after) };
    }
    return { status: 'value', value: parsed.data, stamp, settled: settled(after) };
  } catch (error) {
    return isEnoent(error)
      ? { status: 'missing' }
      : { status: 'invalid', stamp: '', settled: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Inspect only the registration generation of a private JSON journal, caching the validated result
 * by `statStamp` so periodic daemon sweeps (e.g. `healOnce`) do a single `lstatSync` per unchanged
 * file without re-reading, cloning, or re-validating large journals or evicting `snapshots`.
 */
export function readPrivateJsonGeneration<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes: number,
  extractGeneration: (value: T) => string | undefined,
): PrivateJsonGenerationState {
  const cache = generationCacheFor(schema);
  try {
    const before = lstatSync(path, { bigint: true });
    if (!privateFile(before, maxBytes)) {
      cache.delete(path);
      return { status: 'invalid' };
    }
    const stamp = statStamp(before);
    const cached = cache.get(path);
    if (cached?.stamp === stamp) return cached.state;
  } catch (error) {
    cache.delete(path);
    return isEnoent(error) ? { status: 'missing' } : { status: 'invalid' };
  }
  const verified = readVerifiedJson(path, schema, maxBytes);
  if (verified.status === 'missing') {
    cache.delete(path);
    return { status: 'missing' };
  }
  if (verified.status === 'unstable') {
    cache.delete(path);
    return { status: 'invalid' };
  }
  const state: Exclude<PrivateJsonGenerationState, { readonly status: 'missing' }> =
    verified.status === 'value'
      ? { status: 'value', generation: extractGeneration(verified.value) ?? null }
      : { status: 'invalid' };
  if (verified.settled) {
    if (cache.size >= GENERATION_CACHE_LIMIT && !cache.has(path)) cache.clear();
    cache.set(path, { stamp: verified.stamp, state });
  } else {
    cache.delete(path);
  }
  return state;
}

/**
 * Remove a private JSON file only if it parses against `schema`, satisfies `predicate`, and still
 * has the exact same `statStamp` (device, inode, size, mtime/ctime, mode, uid) at unlink time.
 * Prevents a stale cleanup running without the per-session admission lock from deleting a newer
 * file written concurrently via `atomicWrite`.
 */
export function removePrivateJsonIf<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes: number,
  predicate: (value: T) => boolean,
): { readonly removed: boolean; readonly value: T | null } {
  const verified = readVerifiedJson(path, schema, maxBytes);
  if (verified.status !== 'value' || !predicate(verified.value)) {
    return { removed: false, value: null };
  }
  try {
    const current = lstatSync(path, { bigint: true });
    if (statStamp(current) !== verified.stamp) {
      snapshots.delete(path);
      generationSnapshots.get(schema)?.delete(path);
      return { removed: false, value: null };
    }
    unlinkSync(path);
    snapshots.delete(path);
    generationSnapshots.get(schema)?.delete(path);
    return { removed: true, value: verified.value };
  } catch (error) {
    snapshots.delete(path);
    generationSnapshots.get(schema)?.delete(path);
    if (isEnoent(error)) return { removed: false, value: null };
    throw error;
  }
}

export type PrivateJsonState<T> =
  { status: 'value'; value: T } | { status: 'missing' } | { status: 'invalid' };

/** Private bounded state, never symlinks, devices or shared-writable files. */
export function readPrivateJsonState<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes = 128 * 1024,
): PrivateJsonState<T> {
  const read = readRaw(path, maxBytes);
  return read.status === 'value' ? parsedState(schema, read.value) : read;
}

/** The file's JSON as it is, the same object until the file changes: never handed out as it is. */
function readRaw(path: string, maxBytes: number): PrivateJsonState<unknown> {
  let fd: number | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!privateFile(before, maxBytes)) {
      snapshots.delete(path);
      return { status: 'invalid' };
    }
    const stamp = statStamp(before);
    const cached = snapshots.get(path);
    if (cached?.stamp === stamp) return { status: 'value', value: cached.value };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    if (!privateFile(stat, maxBytes)) return { status: 'invalid' };
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    if (size > maxBytes) return { status: 'invalid' };
    const value: unknown = JSON.parse(bytes.toString('utf8', 0, size));
    const after = lstatSync(path, { bigint: true });
    if (
      statStamp(fstatSync(fd, { bigint: true })) === stamp &&
      statStamp(after) === stamp &&
      settled(after)
    ) {
      if (snapshots.size >= 256 && !snapshots.has(path)) snapshots.clear();
      snapshots.set(path, { stamp, value });
    }
    return { status: 'value', value };
  } catch (error) {
    snapshots.delete(path);
    return {
      status: errnoCode(error) === 'ENOENT' ? 'missing' : 'invalid',
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parsedState<T>(
  schema: z.ZodType<T>,
  value: unknown,
): { status: 'value'; value: T } | { status: 'invalid' } {
  const parsed = schema.safeParse(structuredClone(value));
  return parsed.success ? { status: 'value', value: parsed.data } : { status: 'invalid' };
}

function frozen<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const part of Object.values(value)) frozen(part);
  return value;
}

/**
 * The same reading for a caller that only looks at it: one frozen object while the file stands.
 *
 * A status is asked for on every poll of every session, and most of them have not moved: copying and
 * validating an unchanged file again was a fifth of an idle screen's work.
 */
export function sharedPrivateJson<T>(
  schema: z.ZodType<T>,
  maxBytes = 128 * 1024,
): (path: string) => PrivateJsonState<T> {
  /** What a cached reading was made into, for as long as the reading stands. */
  const made = new WeakMap<object, PrivateJsonState<T>>();
  return (path) => {
    const read = readRaw(path, maxBytes);
    if (read.status !== 'value') return read;
    const key = read.value;
    if (key === null || typeof key !== 'object') return parsedState(schema, key);
    const held = made.get(key);
    if (held !== undefined) return held;
    const parsed = parsedState(schema, key);
    if (parsed.status === 'value') made.set(key, frozen(parsed));
    return parsed;
  };
}

export function readPrivateJson<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes = 128 * 1024,
): T | null {
  const result = readPrivateJsonState(path, schema, maxBytes);
  return result.status === 'value' ? result.value : null;
}
/** Missing and invalid are distinguished by the same read, without an exists-after-read race. */
export function readPrivateJournal<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes = 128 * 1024,
): T | null {
  const result = readPrivateJsonState(path, schema, maxBytes);
  if (result.status === 'invalid')
    throw refusals.errors.CORRUPT_STATE({ message: 'Private journal is unreadable' });
  return result.status === 'value' ? result.value : null;
}

/** Create (or accept) a runtime state directory only if it is private: a real directory, owned by the
 *  current user, with no group or world access. Every runtime's private state lives under one. */
export function privateRuntimeDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error(
      'Runtime directory must be a private directory owned by the current user',
    );
  }
}
