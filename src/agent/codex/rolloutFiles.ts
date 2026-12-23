import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { settled, statStamp } from '../../util/fileStamp.ts';

/**
 * The files Codex keeps one thread's history in.
 *
 * A thread starts as `rollout-<time>-<thread>.jsonl`. Codex Desktop splits a long thread: each later
 * file is `rollout-<time>-<thread>_<segment>.jsonl`. Codex compresses finished or idle files to
 * `.jsonl.zst` (the Desktop's earlier segments; the CLI's idle threads). Every file begins with the
 * thread's own `session_meta`. Measured on two hosts on 2026-11-04: 4 split files and 2 compressed
 * on one, 39 compressed single-file threads on the other.
 *
 * This is the one reader of that naming: discovery, correlation, the managed supervisor and the
 * external readers all take it from here.
 */

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROLLOUT_NAME = new RegExp(
  `^rollout-.*?-(${UUID})(?:_(${UUID}))?\\.jsonl(\\.zst)?$`,
);

/** One file of a thread. `start` is the UUIDv7 time of the thread (first file) or of the segment,
 *  null when that id carries no time. */
export type CodexRolloutFile = {
  path: string;
  start: number | null;
  compressed: boolean;
};

export type RolloutName = { thread: string; segment: string | null; compressed: boolean };

export function parseRolloutName(name: string): RolloutName | null {
  const match = ROLLOUT_NAME.exec(name);
  if (!match?.[1]) return null;
  return {
    thread: match[1],
    segment: match[2] ?? null,
    compressed: match[3] !== undefined,
  };
}

/** Milliseconds since the epoch carried by a UUIDv7, or null for any other version. */
export function uuidV7Time(id: string): number | null {
  const hex = id.replaceAll('-', '');
  if (hex.length !== 32 || hex[12] !== '7') return null;
  return Number.parseInt(hex.slice(0, 12), 16);
}

export function rolloutFile(path: string, name: RolloutName): CodexRolloutFile {
  return {
    path,
    start: uuidV7Time(name.segment ?? name.thread),
    compressed: name.compressed,
  };
}

/** Oldest first; a file without a start time sorts by its name. */
export function sortRolloutFiles(files: CodexRolloutFile[]): CodexRolloutFile[] {
  return files.sort(
    (a, b) => (a.start ?? 0) - (b.start ?? 0) || a.path.localeCompare(b.path),
  );
}

interface Listing {
  /** The directory's own stamp: it moves when a name in it appears, goes or changes. */
  readonly stamp: string;
  readonly directories: readonly string[];
  readonly rollouts: readonly { readonly path: string; readonly name: RolloutName }[];
}

const listings = new Map<string, Listing>();

function listed(directory: string): Listing | null {
  const stat = statSync(directory, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) {
    listings.delete(directory);
    return null;
  }
  const stamp = statStamp(stat);
  const known = listings.get(directory);
  if (known?.stamp === stamp) return known;
  const directories: string[] = [];
  const rollouts: { path: string; name: RolloutName }[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) directories.push(path);
    const name = entry.isFile() ? parseRolloutName(entry.name) : null;
    if (name !== null) rollouts.push({ path, name });
  }
  const listing = { stamp, directories, rollouts };
  // Two files made in one clock tick leave one stamp: a listing that young is read again.
  if (settled(stat)) listings.set(directory, listing);
  else listings.delete(directory);
  return listing;
}

/**
 * Every file of one thread under `root`, oldest first; empty when there is none.
 *
 * Asked for every Codex session on every poll, so the names are kept and each directory is only
 * asked whether they still stand. A thread can gain a file on any later day, or have one compressed
 * years back, and either moves the stamp of the directory it happens in.
 */
export function codexRolloutFiles(
  root: string | undefined,
  thread: string,
): CodexRolloutFile[] {
  const files: CodexRolloutFile[] = [];
  const pending = root ? [root] : [];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const listing = listed(next);
    if (listing === null) continue;
    pending.push(...listing.directories);
    for (const { path, name } of listing.rollouts)
      if (name.thread === thread) files.push(rolloutFile(path, name));
  }
  return sortRolloutFiles(files);
}

/** The file Codex is writing now: the newest uncompressed one. Null when every file is compressed. */
export function currentRolloutFile(files: CodexRolloutFile[]): CodexRolloutFile | null {
  const newest = files.at(-1);
  return newest && !newest.compressed ? newest : null;
}
