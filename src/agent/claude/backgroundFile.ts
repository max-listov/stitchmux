import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';
import { isSqliteBusy } from '../../usage/sqliteBusy.ts';
import { UsageStore } from '../../usage/store.ts';
import { rec } from '../transcript/normalize.ts';
import { transcriptIndexPath } from '../transcript/transcriptIndex.ts';
import {
  type ClaudeBackground,
  ClaudeBackgroundSchema,
  followClaudeBackground,
  noClaudeBackground,
} from './background.ts';

/*
 * One pass over a conversation, continued where the last one ended. The place it reached is kept
 * beside the conversation's index, in a record of its own: the index is one strict record that
 * readers of other versions share, and a field added to it would have each of them rebuild it from
 * the start, in turns, for as long as both run.
 */

const KEY = 'claude-background';
const ReachedSchema = z.object({
  identity: z.string(),
  offset: z.number().int().nonnegative(),
  state: ClaudeBackgroundSchema,
});
type Reached = z.infer<typeof ReachedSchema>;

/** Bytes one asking reads: the daemon asks in its loop, and a first look may have 300 MB before it. */
const SLICE = 16 * 1024 * 1024;
/** Lines read past the kept record before it is written again. A process starting later reads them. */
const KEEP_EVERY = 1024 * 1024;
/** What a line that says anything about background work has in it. Most lines are never decoded. */
const TELLS = ['"tool_use', '<task-notification>'].map((text) => Buffer.from(text));
/** Sessions of one machine; a conversation left behind by `/clear` need not be remembered. */
const REMEMBERED = 256;

const known = new Map<string, { reached: Reached; kept: number }>();

/** What the conversation in `path` left running, or null while it has not been read to its end. */
export function readClaudeBackground(path: string): ClaudeBackground | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const identity = `${stat.dev}:${stat.ino}`;
    let entry = known.get(path) ?? stored(path);
    if (
      entry === null ||
      entry.reached.identity !== identity ||
      entry.reached.offset > stat.size
    )
      entry = { reached: { identity, offset: 0, state: noClaudeBackground() }, kept: 0 };
    const { reached } = entry;
    const whole = advance(fd, reached, stat.size);
    remember(path, entry);
    if (reached.offset - entry.kept > KEEP_EVERY) keep(path, entry);
    return whole ? reached.state : null;
  } finally {
    closeSync(fd);
  }
}

/** Read on from where it stopped, whole lines only. True once there is nothing more to read. */
function advance(fd: number, reached: Reached, size: number): boolean {
  const length = Math.min(SLICE, size - reached.offset);
  if (length <= 0) return true;
  const buffer = Buffer.allocUnsafe(length);
  const bytes = buffer.subarray(0, readSync(fd, buffer, 0, length, reached.offset));
  const end = bytes.lastIndexOf(0x0a) + 1;
  if (end === 0) {
    // A line longer than a slice is a picture; what is left of it is no entry and is passed over.
    if (bytes.length < SLICE) return true;
    reached.offset += bytes.length;
    return false;
  }
  for (let from = 0; from < end; ) {
    const to = bytes.indexOf(0x0a, from);
    const line = bytes.subarray(from, to);
    from = to + 1;
    if (!TELLS.some((text) => line.includes(text))) continue;
    try {
      const entry = rec(JSON.parse(line.toString('utf8')));
      if (entry !== null) followClaudeBackground(reached.state, entry);
    } catch {
      // Not an entry: the transcript index counts those.
    }
  }
  reached.offset += end;
  return length < SLICE;
}

function remember(path: string, entry: { reached: Reached; kept: number }): void {
  known.delete(path);
  known.set(path, entry);
  const oldest = known.size > REMEMBERED ? known.keys().next().value : undefined;
  if (oldest !== undefined) known.delete(oldest);
}

function stored(path: string): { reached: Reached; kept: number } | null {
  return withStore(path, (store) => {
    const { data } = ReachedSchema.safeParse(store.read(KEY, z.unknown()));
    return data === undefined ? null : { reached: data, kept: data.offset };
  });
}

function keep(path: string, entry: { reached: Reached; kept: number }): void {
  withStore(path, (store) => {
    // Whoever holds the lock keeps it; this is written next time instead of waited for.
    store.db.exec('PRAGMA busy_timeout=0');
    store.write(KEY, entry.reached);
    entry.kept = entry.reached.offset;
    return null;
  });
}

function withStore<T>(path: string, use: (store: UsageStore) => T): T | null {
  let store: UsageStore | undefined;
  try {
    store = new UsageStore(transcriptIndexPath(path, 'claude'));
    return use(store);
  } catch (error) {
    if (!isSqliteBusy(error)) throw error;
    return null;
  } finally {
    store?.close();
  }
}
