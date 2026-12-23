import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createZstdDecompress } from 'node:zlib';
import { refusals } from '../control/schema/refusals.ts';
import { WaitingSlots } from '../util/waitingSlots.ts';
import { projectContent } from './contentProjection.ts';
import {
  EXTERNAL_CONTENT_LIMITS,
  type ExternalContentEntry,
  type ExternalContentTarget,
} from './contentSchema.ts';

export interface ContentSnapshot {
  id: string;
  identity: string;
  fileIdentity: string;
  revision: string;
  size: number;
  start: number;
  stamp: string;
  expires: number;
  entries: ExternalContentEntry[];
  omitted: number;
  memory: number;
}

const snapshots = new Map<string, ContentSnapshot>();
let retainedBytes = 0;
/**
 * Builds and scans are memory-bound, so few run at once; the next ones wait their turn within their
 * caller's budget (`signal`) instead of being refused, and are refused only past `WAITING`.
 */
const WAITING = 64;
const builds = new WaitingSlots(EXTERNAL_CONTENT_LIMITS.concurrentBuilds, WAITING);
const scans = new WaitingSlots(EXTERNAL_CONTENT_LIMITS.concurrentBuilds, WAITING);
export const fileIdentity = (stat: Stats, path: string) =>
  JSON.stringify([path, stat.dev, stat.ino]);
const contentStamp = (stat: Stats) =>
  JSON.stringify([stat.size, stat.mtimeMs, stat.ctimeMs]);

function prune() {
  for (const [id, value] of snapshots)
    if (value.expires <= Date.now()) {
      snapshots.delete(id);
      retainedBytes -= value.memory;
    }
}

export function getContentSnapshot(id: string): ContentSnapshot | undefined {
  prune();
  return snapshots.get(id);
}

export function findContentSnapshot(identity: string, stat: Stats, path: string) {
  prune();
  return [...snapshots.values()].find(
    (value) =>
      value.identity === identity &&
      value.fileIdentity === fileIdentity(stat, path) &&
      value.size === stat.size &&
      value.stamp === contentStamp(stat),
  );
}

function retain(value: ContentSnapshot) {
  prune();
  if (snapshots.has(value.id)) return;
  while (
    snapshots.size >= EXTERNAL_CONTENT_LIMITS.snapshots ||
    retainedBytes + value.memory > EXTERNAL_CONTENT_LIMITS.cacheBytes
  ) {
    const first = snapshots.values().next().value;
    if (!first) break;
    snapshots.delete(first.id);
    retainedBytes -= first.memory;
  }
  snapshots.set(value.id, value);
  retainedBytes += value.memory;
}

/** The fixed byte range is hashed, never the newly appended tail. Memory stays one chunk. Shares the
 *  reader capacity with every other external scan. */
export async function scan(
  file: FileHandle,
  size: number,
  signal: AbortSignal,
  consume?: (chunk: Buffer, offset: number) => void,
  start = 0,
) {
  const release = await scans.acquire(signal);
  if (release === null)
    throw refusals.errors.RESOURCE_EXHAUSTED({
      message: 'External history reader capacity is busy',
    });
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(EXTERNAL_CONTENT_LIMITS.chunkBytes);
    for (let offset = start; offset < size; ) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, size - offset),
        offset,
      );
      if (!bytesRead) return null;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      consume?.(chunk, offset);
      offset += bytesRead;
    }
    signal.throwIfAborted();
    return hash.digest('hex');
  } finally {
    release();
  }
}

/**
 * Stream a zstd-compressed source in constant memory, hashing the DECOMPRESSED bytes. Null when the
 * output passes `maxBytes` (the read is refused, never cut). Shares the reader capacity with `scan`.
 */
export async function scanCompressed(
  file: FileHandle,
  maxBytes: number,
  signal: AbortSignal,
  consume: (chunk: Buffer) => void,
): Promise<string | null> {
  const release = await scans.acquire(signal);
  if (release === null)
    throw refusals.errors.RESOURCE_EXHAUSTED({
      message: 'External history reader capacity is busy',
    });
  const stream = file
    .createReadStream({
      start: 0,
      highWaterMark: EXTERNAL_CONTENT_LIMITS.chunkBytes,
      autoClose: false,
    })
    .pipe(createZstdDecompress());
  try {
    const hash = createHash('sha256');
    let total = 0;
    const chunks: AsyncIterable<Buffer> = stream;
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      total += chunk.length;
      if (total > maxBytes) return null;
      hash.update(chunk);
      consume(chunk);
    }
    signal.throwIfAborted();
    return hash.digest('hex');
  } finally {
    stream.destroy();
    release();
  }
}

/** A retained projection owns its text, never pointers into a mutable provider buffer. */
export async function buildContentSnapshot(
  file: FileHandle,
  stat: Stats,
  path: string,
  identity: string,
  target: ExternalContentTarget,
  signal: AbortSignal,
) {
  const release = await builds.acquire(signal);
  if (release === null)
    throw refusals.errors.RESOURCE_EXHAUSTED({
      message: 'External history snapshot capacity is busy',
    });
  try {
    const entries: ExternalContentEntry[] = [];
    const start = Math.max(0, stat.size - EXTERNAL_CONTENT_LIMITS.sourceBytes);
    let pending = Buffer.alloc(0);
    // A window boundary may land in a UTF-8 sequence or native JSON record. Never project it.
    let skipping = start > 0;
    let rowStart = start;
    let omitted = 0;
    let memory = 0;
    const revision = await scan(
      file,
      stat.size,
      signal,
      (chunk, offset) => {
        for (let position = 0; position < chunk.length; ) {
          const newline = chunk.indexOf(10, position);
          const end = newline < 0 ? chunk.length : newline;
          if (!skipping) {
            if (pending.length + end - position > EXTERNAL_CONTENT_LIMITS.recordBytes) {
              pending = Buffer.alloc(0);
              skipping = true;
            } else pending = Buffer.concat([pending, chunk.subarray(position, end)]);
          }
          if (newline < 0) break;
          const entry = skipping
            ? null
            : projectContent(pending.toString('utf8'), target, rowStart);
          if (entry) {
            memory += entry.text.length * 2 + 256;
            if (memory > EXTERNAL_CONTENT_LIMITS.snapshotBytes)
              throw refusals.errors.TOO_LARGE({
                message: 'External history projection exceeds the snapshot budget',
              });
            entries.push(entry);
          } else omitted++;
          pending = Buffer.alloc(0);
          skipping = false;
          position = newline + 1;
          rowStart = offset + position;
        }
      },
      start,
    );
    if (pending.length || skipping) omitted++;
    if (revision === null) return null;
    const snapshot: ContentSnapshot = {
      id: randomUUID(),
      identity,
      fileIdentity: fileIdentity(stat, path),
      size: stat.size,
      start,
      stamp: contentStamp(stat),
      revision,
      expires: Date.now() + EXTERNAL_CONTENT_LIMITS.snapshotTtlMs,
      entries,
      omitted,
      memory,
    };
    return snapshot;
  } finally {
    release();
  }
}

/** Stat is only a fast path. A changed source must prove the entire pinned window. */
export async function validateContentSnapshot(
  snapshot: ContentSnapshot,
  file: FileHandle,
  path: string,
  signal: AbortSignal,
) {
  const before = await file.stat();
  if (fileIdentity(before, path) !== snapshot.fileIdentity || before.size < snapshot.size)
    return false;
  if (contentStamp(before) === snapshot.stamp) return true;
  if (
    (await scan(file, snapshot.size, signal, undefined, snapshot.start)) !==
    snapshot.revision
  )
    return false;
  const after = await file.stat();
  if (fileIdentity(after, path) !== snapshot.fileIdentity || after.size < snapshot.size)
    return false;
  // Concurrent changes cannot be cached as validated. The immutable projection still cannot mix generations.
  if (contentStamp(before) === contentStamp(after)) snapshot.stamp = contentStamp(after);
  return true;
}

export function publishContentSnapshot(snapshot: ContentSnapshot) {
  retain(snapshot);
}
