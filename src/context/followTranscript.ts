import { type History, sameMessage } from '../conversation/history.ts';
import {
  ConversationReader,
  type ConversationSource,
  ConversationUnavailable,
} from '../conversation/reader.ts';
import type { TranscriptJson, TranscriptMessage } from '../types.ts';
import type { TranscriptEvent } from './transcriptEventSchema.ts';

/**
 * A stored conversation as a stream: its recent end, then what is written to it.
 *
 * The reader sets the pace. The next reading starts when the last frame has been taken, so a slow
 * reader gets fewer and larger changes, and nothing is kept for it in between.
 */

export interface FollowedSource extends ConversationSource {
  /** What the conversation is told from another by. */
  readonly conversation: string;
  /** Whether there may be something new; asked before every reading but the first. */
  changed(history: History | null, signal: AbortSignal): boolean | Promise<boolean>;
  /** Calls back on a change; null while nothing can be watched. */
  watch(ring: () => void): (() => void) | null;
  /** How long to wait for a change before asking, after so many askings that found none. */
  pauseMs(quiet: number): number;
}

/** A turn writes many lines a second. One reading covers all that came in a moment. */
const BREATH_MS = 200;
/** Of messages in one frame. A message larger than this goes alone. */
const FRAME_BYTES = 1024 * 1024;

/** A sleep that a change ends. A change that comes while nobody sleeps ends the next one. */
class Bell {
  private rung = false;
  private wake: (() => void) | null = null;
  ring = (): void => {
    this.rung = true;
    this.wake?.();
  };
  async wait(ms: number, signal: AbortSignal): Promise<void> {
    if (!this.rung && !signal.aborted)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener('abort', this.wake, { once: true });
      });
    if (this.wake !== null) signal.removeEventListener('abort', this.wake);
    this.wake = null;
    this.rung = false;
  }
}

function* parcels(
  messages: readonly TranscriptMessage[],
): Generator<TranscriptMessage[]> {
  let parcel: TranscriptMessage[] = [];
  let bytes = 0;
  for (const message of messages) {
    const size = Buffer.byteLength(JSON.stringify(message));
    if (parcel.length > 0 && bytes + size > FRAME_BYTES) {
      yield parcel;
      [parcel, bytes] = [[], 0];
    }
    parcel.push(message);
    bytes += size;
  }
  yield parcel;
}

const totalsOf = ({ stats, cursor }: TranscriptJson) => ({
  stats,
  mtimeMs: cursor.mtimeMs,
});

/** What the reader has been given: the recent part of the conversation, by the ids of its messages. */
class Given {
  private messages = new Map<string, TranscriptMessage>();
  private lastLine = -1;
  private from = -1;
  private recentFrom = -1;

  *opened(
    history: History,
    conversation: string,
    answer: TranscriptJson,
  ): Generator<TranscriptEvent> {
    this.messages = new Map(history.recent.map((message) => [message.id, message]));
    this.lastLine = history.lastLine;
    this.from = history.from;
    this.recentFrom = history.recentFrom;
    const [first = [], ...rest] = parcels(history.recent);
    yield {
      type: 'opened',
      conversation,
      session: answer.session,
      source: answer.source,
      ...totalsOf(answer),
      window: {
        firstLine: history.recentFrom,
        lastLine: history.lastLine,
        reachedStart: history.reachedStart && history.recentFrom <= history.from,
        earlierFiles: history.earlierFiles,
      },
      messages: first,
      more: rest.length > 0,
    };
    yield* this.parts(rest, [], answer);
  }

  *changed(history: History, answer: TranscriptJson): Generator<TranscriptEvent> {
    // What has settled in this very reading may be new to the reader too.
    const settled = history.older.filter(({ seq }) => seq >= this.recentFrom);
    const now = [...settled, ...history.recent];
    const ids = new Set(now.map(({ id }) => id));
    const removed = [...this.messages.keys()].filter((id) => !ids.has(id));
    const next = now.filter((message) => {
      const before = this.messages.get(message.id);
      return (
        before === undefined || (before !== message && !sameMessage(before, message))
      );
    });
    // Settled is not gone: the reader keeps what is above the part that is read again.
    this.messages = new Map(history.recent.map((message) => [message.id, message]));
    this.recentFrom = history.recentFrom;
    if (next.length === 0 && removed.length === 0 && history.lastLine === this.lastLine)
      return;
    this.lastLine = history.lastLine;
    yield* this.parts([...parcels(next)], removed, answer);
  }

  /** Another file is in the place of the one that was read. */
  isAnother(history: History): boolean {
    return this.from !== history.from || history.lastLine < this.lastLine;
  }

  private *parts(
    parts: TranscriptMessage[][],
    removed: string[],
    answer: TranscriptJson,
  ): Generator<TranscriptEvent> {
    for (const [index, messages] of parts.entries())
      yield {
        type: 'changed',
        ...totalsOf(answer),
        lastLine: this.lastLine,
        messages,
        removed: index === 0 ? removed : [],
        more: index < parts.length - 1,
      };
  }
}

export async function* followTranscript(
  source: FollowedSource,
  signal: AbortSignal,
): AsyncGenerator<TranscriptEvent> {
  /** The answer the history was last made of: what it says of the whole conversation. */
  let answer: TranscriptJson | null = null;
  const reader = new ConversationReader({
    pageLines: source.pageLines,
    async read(window, signal) {
      answer = await source.read(window, signal);
      return answer;
    },
  });
  const given = new Given();
  const bell = new Bell();
  let unwatch: (() => void) | null = null;
  let isOpen = false;
  let reason: string | null = null;
  let quiet = 0;
  try {
    while (!signal.aborted) {
      // Before the reading: what is written during it rings.
      unwatch ??= source.watch(bell.ring);
      try {
        if (await source.changed(isOpen ? reader.history : null, signal)) {
          const history = await reader.refresh(signal);
          if (answer === null) throw new Error('a history was made of no answer');
          const events =
            isOpen && !given.isAnother(history)
              ? given.changed(history, answer)
              : given.opened(history, source.conversation, answer);
          for (const event of events) {
            yield event;
            quiet = 0;
          }
          [isOpen, reason] = [true, null];
        }
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof ConversationUnavailable)) throw error;
        if (error.message !== reason)
          yield { type: 'unavailable', reason: error.message };
        [isOpen, reason] = [false, error.message];
      }
      await Bun.sleep(BREATH_MS);
      await bell.wait(source.pauseMs(quiet++), signal);
    }
  } finally {
    unwatch?.();
  }
}
