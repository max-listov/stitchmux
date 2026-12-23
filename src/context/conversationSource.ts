import { existsSync, watch } from 'node:fs';
import { antigravityTranscriptPath } from '../agent/antigravity/transcript.ts';
import { subagentFile } from '../agent/claude/subagent.ts';
import { providerFor } from '../agent/index.ts';
import { indexTranscript } from '../agent/transcript/transcriptIndex.ts';
import { countStats } from '../agent/transcript/transcriptRead.ts';
import {
  type ConversationSource,
  ConversationUnavailable,
} from '../conversation/reader.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { MachineConfig, Session } from '../types.ts';
import { fileStamp } from '../util/fileStamp.ts';
import { nativeTranscriptPath } from './claude.ts';
import { transcriptJson } from './transcriptJson.ts';
import { fileReaderOf } from './transcriptWindow.ts';

/** A conversation stored on this machine, which can also say that it has changed. */
export interface LocalSource extends ConversationSource {
  /** Differs whenever there is something new to read; null for a runtime that keeps no file. */
  stamp(): string | null;
  /** Call back when the file is written to; null while there is no file to watch. A miss is made up
   *  for by asking `stamp` now and then. */
  watch(changed: () => void): (() => void) | null;
}

export interface LocalSourceOptions {
  /** Lines one page asks for. */
  readonly pageLines?: number;
  /** A long answer in full; a pasted book is cut. */
  readonly textLimit?: number;
  /** A spawned agent's own conversation. */
  readonly agent?: string;
}

const PAGE_LINES = 300;
const TEXT_LIMIT = 20_000;
/** Bytes of a file seen for the first time that are indexed between two keystrokes. */
const INDEX_SLICE = 16 * 1024 * 1024;

/** The file a conversation is written to — the session's, or that of an agent it spawned — or null
 *  for a runtime that keeps none. */
export function conversationFile(
  m: MachineConfig,
  session: Session,
  agent?: string,
): string | null {
  const path = sessionFile(m, session);
  if (agent === undefined || path === null) return path;
  return session.agent === 'claude' ? subagentFile(path, agent) : null;
}

function sessionFile(m: MachineConfig, session: Session): string | null {
  const path = providerFor(session).historyFile(session, m);
  if (path !== null) return path;
  if (session.agent === 'antigravity') return antigravityTranscriptPath(session, m);
  return session.agent === 'claude' &&
    hasNativeRuntime(session) &&
    session.nativeSession?.id !== undefined
    ? nativeTranscriptPath(session, m)
    : null;
}

/** Index a large file a slice at a time, so that the first look at it does not hold anything up. */
async function warmIndex(
  session: Session,
  path: string,
  signal: AbortSignal,
): Promise<void> {
  const provider = fileReaderOf(session);
  let done = -1;
  for (;;) {
    signal.throwIfAborted();
    const index = indexTranscript(
      path,
      provider.id,
      (lines) => countStats(provider, lines),
      INDEX_SLICE,
    );
    if (
      index === null ||
      index.indexedBytes >= index.sourceBytes ||
      index.indexedBytes === done
    )
      return;
    done = index.indexedBytes;
    await Bun.sleep(0);
  }
}

export function localSource(
  m: MachineConfig,
  /** The registry's row, or how to find it: a conversation may move to another file while it is read. */
  of: Session | (() => Session),
  { pageLines = PAGE_LINES, textLimit = TEXT_LIMIT, agent }: LocalSourceOptions = {},
): LocalSource {
  const find = typeof of === 'function' ? of : () => of;
  const file = (session = find()): string | null => conversationFile(m, session, agent);
  return {
    pageLines,
    async read(window, signal) {
      const session = find();
      const path = 'tail' in window ? file(session) : null;
      if (path !== null) {
        // Agents create the file with the first message, so a session without one is a silent one.
        if (!existsSync(path)) throw new ConversationUnavailable('no messages yet');
        await warmIndex(session, path, signal);
      }
      return transcriptJson(
        m,
        session,
        {
          tail: pageLines,
          textLimit,
          ...(agent === undefined ? {} : { agent }),
          ...window,
        },
        signal,
      );
    },
    stamp() {
      const path = file();
      if (path === null) return null;
      try {
        // The full stamp, not the mtime: two appends in one clock tick move only the size.
        return `${path}:${fileStamp(path)}`;
      } catch {
        return `${path}:unreadable`;
      }
    },
    watch(changed) {
      const path = file();
      if (path === null || !existsSync(path)) return null;
      try {
        const watcher = watch(path, changed);
        watcher.on('error', () => {});
        return () => watcher.close();
      } catch {
        return null; // a filesystem that cannot be watched
      }
    },
  };
}
