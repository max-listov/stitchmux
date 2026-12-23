import type { ContentCursor } from '../content/schema.ts';
import type { TranscriptEvent } from '../context/transcriptEventSchema.ts';
import { classifyControlFailure } from '../control/client/errors.ts';
import type {
  ControlNativeSnapshot,
  ControlTranscriptRead,
} from '../control/schema/native.ts';
import type { ManagedPeer, TranscriptJson, TranscriptMessage } from '../types.ts';
import { type ConversationEntry, type StoredEntries, storedEntries } from './entries.ts';
import {
  type History,
  openHistory,
  readShare,
  settledBefore,
  withChanges,
  withOlder,
} from './history.ts';
import {
  type LiveContent,
  liveEntries,
  NO_LIVE_CONTENT,
  withFrame,
} from './liveContent.ts';
import { besideStored, type TurnNow } from './liveStored.ts';

/**
 * One conversation, kept current while it is open: what is stored, what is being said now, and what
 * was sent and is not stored yet, as one list of entries. The snapshot is a new object only when
 * something in it changed, and an entry is a new object only when it did, so `subscribe` and
 * `getSnapshot` go into `useSyncExternalStore` as they are.
 */

/** The three calls a feed makes; `createControlClient` and `createInjectedControlClient` have them. */
export interface ConversationClient {
  watchTranscript: Watch<
    {
      target: ManagedPeer;
      tail?: number;
      textLimit?: number | null;
      agent?: string | null;
    },
    TranscriptEvent
  >;
  watchNative: Watch<
    { target: ManagedPeer; cursor: ContentCursor | null },
    ControlNativeSnapshot
  >;
  'transcript.read': {
    withOptions(
      input: ControlTranscriptRead,
      options: { signal: AbortSignal },
    ): Promise<Pick<TranscriptJson, 'source' | 'window' | 'messages'>>;
  };
}
interface Watch<Input, Item> {
  withOptions(
    input: Input,
    options: { signal: AbortSignal },
  ): Promise<AsyncIterable<Item>> | AsyncIterable<Item>;
}

export interface ConversationOptions {
  readonly client: ConversationClient;
  readonly target: ManagedPeer;
  /** A spawned agent's own conversation, by the id its call carries. */
  readonly agent?: string;
  /** Whether to follow what a native runtime is saying before it is stored. A session of this
   *  daemon's machine with `driverCapabilities.nativeStream` has it; others are only stored. */
  readonly live?: boolean;
  /** Stored lines the feed opens with, and lines of one earlier page. */
  readonly pageLines?: number;
  readonly textLimit?: number;
}

export interface SentMessage {
  /** The id its receipt gave: the stored message carries it. */
  readonly messageId: string;
  readonly text: string;
  readonly at?: string;
}

export interface ConversationSnapshot {
  /**
   * `opening` until the first answer; `open` while it is followed; `empty` when there is nothing
   * stored to read (`reason` says why); `reconnecting` after a break; `failed` when asking again
   * would be refused again.
   */
  readonly status: 'opening' | 'open' | 'empty' | 'reconnecting' | 'failed';
  readonly reason: string | null;
  /** The refusal behind `reconnecting` and `failed`, by the code to tell it by: `NOT_FOUND`,
   *  `UNAVAILABLE`. Null when nothing was refused, and when what broke has no code. */
  readonly code: string | null;
  readonly entries: readonly ConversationEntry[];
  /** The stored messages the entries were made of. */
  readonly messages: readonly TranscriptMessage[];
  /** What the storage says of the whole conversation. Null while nothing has been read. */
  readonly about: ConversationAbout | null;
  readonly reachedStart: boolean;
  /** Files of a split conversation before the one that is read. */
  readonly earlierFiles: number;
  /** Share of the conversation's lines that has been read, 0–1. */
  readonly progress: number;
  readonly loadingOlder: boolean;
  readonly olderFailure: string | null;
  /** The last frame of the native runtime: its state, turn, pending questions. Null without one. */
  readonly native: ControlNativeSnapshot | null;
}

const PAGE_LINES = 200;
/** Words arrive faster than they are read. One new snapshot covers all that came in a moment. */
const COALESCE_MS = 50;
const RECONNECT_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;
/** Messages an earlier page brings at least: some hold nothing but a runtime's bookkeeping. */
const STEP_MESSAGES = 40;
/** Stored messages that what is being said now is looked for in. */
const RECENT_MESSAGES = 400;

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener('abort', end, { once: true });
  });

/** What has been read, and of which conversation. */
export interface ReadHistory extends History {
  readonly conversation: string;
  readonly about: ConversationAbout;
}

/** The session, where its conversation is stored, and the totals of all of it. */
export type ConversationAbout = Pick<
  Extract<TranscriptEvent, { type: 'opened' }>,
  'session' | 'source' | 'stats' | 'mtimeMs'
>;

/**
 * The history after one event of `watchTranscript`; null when there is nothing stored. For a
 * program that keeps the events and not a feed — a server that passes them on.
 */
export function withTranscriptEvent(
  history: ReadHistory | null,
  event: TranscriptEvent,
): ReadHistory | null {
  if (event.type === 'unavailable') return null;
  if (event.type === 'changed')
    return history === null
      ? null
      : {
          ...history,
          ...withChanges(history, event),
          about: { ...history.about, stats: event.stats, mtimeMs: event.mtimeMs },
        };
  const { window, conversation, messages, session, source, stats, mtimeMs } = event;
  const about = { session, source, stats, mtimeMs };
  return withEarlier(
    { ...openHistory({ ...window, messages }), conversation, about },
    history,
  );
}

/** With what was read above it before: it is still true, if the two readings meet. */
function withEarlier(now: ReadHistory, before: ReadHistory | null): ReadHistory {
  if (
    before === null ||
    before.conversation !== now.conversation ||
    before.lastLine > now.lastLine ||
    before.from >= now.from ||
    before.lastLine + 1 < now.from
  )
    return now;
  const { older, from, reachedStart } = settledBefore(before, now.recentFrom);
  return {
    ...now,
    ...withOlder(now, { ...before, messages: older, firstLine: from, reachedStart }),
  };
}

/** How much earlier than it was sent a message may be dated: two clocks of one machine, or two. */
const CLOCKS_MS = 5_000;

/**
 * The stored entry a sent message became; null while there is none. By its id; typed into a terminal
 * it has none there, and is known by its words among the entries that have none either. `taken` are
 * the entries other messages became: the same words sent twice are two messages.
 */
function storedAs(
  { message, entry }: Sent,
  stored: StoredEntries,
  taken: ReadonlySet<string>,
): string | null {
  if (stored.letterIds.has(message.messageId)) return message.messageId;
  const since = Date.parse(entry.at ?? '') - CLOCKS_MS;
  return (
    stored.entries
      .slice(-RECENT_MESSAGES)
      .find(
        (one) =>
          one.kind === 'user' &&
          !stored.letters.has(one.id) &&
          !taken.has(one.id) &&
          one.text.trim() === message.text.trim() &&
          Date.parse(one.at ?? '') >= since,
      )?.id ?? null
  );
}

interface Sent {
  readonly message: SentMessage;
  readonly entry: ConversationEntry;
  /** The turns there were when it was sent: it began none of them. */
  readonly turns: ReadonlySet<string>;
}

/**
 * What was sent and is not stored, among what is being said: before the turn that began after it,
 * and below everything else. A turn known to be begun by another message is not its turn.
 */
function withSent(
  live: readonly ConversationEntry[],
  sent: readonly Sent[],
  begunBy: ReadonlyMap<string, string>,
): readonly ConversationEntry[] {
  if (sent.length === 0) return live;
  const entries = [...live];
  for (const { message, entry, turns } of sent) {
    const at = entries.findIndex(({ turnId }) => {
      if (turnId === null) return false;
      const by = begunBy.get(turnId);
      // The turn can be heard of before the client says what it sent.
      return by === undefined ? !turns.has(turnId) : by === message.messageId;
    });
    entries.splice(at < 0 ? entries.length : at, 0, entry);
  }
  return entries;
}

/**
 * The state a frame gives. It is whole in every frame, so what a frame does not have has ended; only
 * a reading cut into several frames keeps these four for its last one.
 */
function withPages(
  before: ControlNativeSnapshot | null,
  frame: ControlNativeSnapshot,
): ControlNativeSnapshot {
  if (before === null || before.generation !== frame.generation) return frame;
  const { plan, subagents, backgroundTasks, scheduledWaits } = before;
  return {
    ...(plan === undefined ? {} : { plan }),
    ...(subagents === undefined ? {} : { subagents }),
    ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
    ...(scheduledWaits === undefined ? {} : { scheduledWaits }),
    ...frame,
  };
}

export class ConversationFeed {
  private readonly abort = new AbortController();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private history: ReadHistory | null = null;
  /** What has come of a reading that is not whole yet. */
  private coming: ReadHistory | null = null;
  private isComing = false;
  private stored: {
    messages: readonly TranscriptMessage[];
    entries: StoredEntries;
  } | null = null;
  private live: LiveContent = NO_LIVE_CONTENT;
  private native: ControlNativeSnapshot | null = null;
  private sent: Sent[] = [];
  /** Stored entries that sent messages were found to be. */
  private readonly taken = new Set<string>();
  /** Turns by the message that began each, as far as the runtime has said. */
  private readonly begunBy = new Map<string, string>();
  private status: ConversationSnapshot['status'] = 'opening';
  private reason: string | null = null;
  private code: string | null = null;
  private olderFailure: string | null = null;
  private reading: Promise<void> | null = null;
  private snapshot: ConversationSnapshot;

  constructor(private readonly options: ConversationOptions) {
    this.snapshot = this.build();
    void this.follow(
      (signal) =>
        options.client.watchTranscript.withOptions(
          {
            target: options.target,
            tail: this.pageLines,
            textLimit: options.textLimit ?? null,
            agent: options.agent ?? null,
          },
          { signal },
        ),
      (event) => this.receive(event),
      (status, reason, code) => {
        [this.status, this.reason, this.code] = [status, reason, code];
        this.changed();
      },
    );
    if (options.live === true && options.agent === undefined)
      void this.follow(
        (signal) =>
          options.client.watchNative.withOptions(
            {
              target: options.target,
              cursor:
                this.native === null
                  ? null
                  : {
                      generation: this.native.generation,
                      sequence: this.native.sequence,
                    },
            },
            { signal },
          ),
        (frame) => this.hear(frame),
        // A runtime that is asleep or gone says nothing now; what it said is stored.
        () => {},
      );
  }

  getSnapshot = (): ConversationSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Shows a message that was sent until the stored conversation has it. */
  add(message: SentMessage): void {
    const at = message.at ?? new Date().toISOString();
    const turns = new Set(
      [...this.live.items.values()].flatMap(({ turnId }) =>
        turnId === null ? [] : [turnId],
      ),
    );
    if (this.native?.turn) turns.add(this.native.turn.id);
    this.sent.push({
      message,
      turns,
      entry: {
        kind: 'user',
        id: `sent:${message.messageId}`,
        at,
        turnId: null,
        badge: { kind: 'you', label: 'you', detail: 'sent' },
        text: message.text,
      },
    });
    this.changed();
  }

  /** Takes back a message that was not accepted. */
  remove(messageId: string): void {
    this.sent = this.sent.filter(({ message }) => message.messageId !== messageId);
    this.changed();
  }

  /** Reads an earlier page. Asked again while one is read, it waits for that one. */
  older = (): Promise<void> => {
    this.reading ??= this.readOlder().finally(() => {
      this.reading = null;
      this.changed();
    });
    this.changed();
    return this.reading;
  };

  close(): void {
    this.abort.abort();
    if (this.timer !== null) clearTimeout(this.timer);
    this.listeners.clear();
  }

  private get pageLines(): number {
    return this.options.pageLines ?? PAGE_LINES;
  }

  private async readOlder(): Promise<void> {
    const { client, target, agent, textLimit } = this.options;
    const { signal } = this.abort;
    this.olderFailure = null;
    const wanted = (this.history?.older.length ?? 0) + STEP_MESSAGES;
    try {
      while (this.history !== null && !this.history.reachedStart) {
        const { from, conversation } = this.history;
        const page = await client['transcript.read'].withOptions(
          {
            target,
            before: from,
            limit: this.pageLines,
            ...(textLimit === undefined ? {} : { textLimit }),
            ...(agent === undefined ? {} : { agent }),
          },
          { signal },
        );
        if (!page.source.available) throw new Error(page.source.error ?? 'not available');
        // Another conversation came in the place of this one while its page was on the way.
        if (this.history?.conversation !== conversation || this.history?.from !== from)
          return;
        if (page.window.firstLine >= from)
          throw new Error('the transcript did not go further back');
        this.history = {
          ...this.history,
          ...withOlder(this.history, { ...page.window, messages: page.messages }),
        };
        this.changed();
        if (this.history.older.length >= wanted) return;
      }
    } catch (error) {
      if (!signal.aborted) this.olderFailure = classifyControlFailure(error).reason;
    }
  }

  private async follow<Item>(
    open: (signal: AbortSignal) => Promise<AsyncIterable<Item>> | AsyncIterable<Item>,
    take: (item: Item) => void,
    broken: (
      status: 'reconnecting' | 'failed',
      reason: string | null,
      code: string | null,
    ) => void,
  ): Promise<void> {
    const { signal } = this.abort;
    let attempt = 0;
    while (!signal.aborted) {
      let [reason, code]: [string | null, string | null] = [null, null];
      try {
        for await (const item of await open(signal)) {
          if (signal.aborted) return;
          attempt = 0;
          take(item);
        }
      } catch (error) {
        if (signal.aborted) return;
        const failure = classifyControlFailure(error);
        ({ reason, code } = failure);
        if (!failure.retryable) return broken('failed', reason, code);
      }
      broken('reconnecting', reason, code);
      await pause(
        RECONNECT_MS[Math.min(attempt++, RECONNECT_MS.length - 1)] ?? 10_000,
        signal,
      );
    }
  }

  private receive(event: TranscriptEvent): void {
    const before = this.isComing ? this.coming : this.history;
    const next = withTranscriptEvent(before, event);
    this.isComing = event.type !== 'unavailable' && event.more;
    // Half of a reading is not shown: the messages would jump when the rest of it comes.
    this.coming = this.isComing ? next : null;
    if (this.isComing) return;
    // An earlier page may have come between the parts of one reading.
    this.history = next === null ? null : withEarlier(next, this.history);
    [this.status, this.reason] =
      event.type === 'unavailable' ? ['empty', event.reason] : ['open', null];
    this.code = null;
    this.live = besideStored(this.live, this.recent, this.lastLine, this.turnNow);
    this.changed();
  }

  private hear(frame: ControlNativeSnapshot): void {
    if (frame.status !== 'live') return;
    const added = withFrame(this.live, frame, this.lastLine);
    this.native = withPages(this.native, frame);
    if (frame.turn?.messageId !== undefined)
      this.begunBy.set(frame.turn.id, frame.turn.messageId);
    this.live = besideStored(
      added.live,
      this.recent,
      this.lastLine,
      this.turnNow,
      added.baseline,
    );
    this.changed();
  }

  private get recent(): readonly TranscriptMessage[] {
    return this.history?.recent.slice(-RECENT_MESSAGES) ?? [];
  }
  private get lastLine(): number | null {
    return this.history?.lastLine ?? null;
  }
  private get turnNow(): TurnNow {
    const { turn, state } = this.native ?? {};
    return {
      activeTurnId: turn?.status === 'inProgress' ? turn.id : null,
      isIdle: state === 'idle',
    };
  }

  private changed(): void {
    if (this.timer !== null || this.abort.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.snapshot = this.build();
      for (const listener of [...this.listeners]) listener();
    }, COALESCE_MS);
  }

  private build(): ConversationSnapshot {
    const { history } = this;
    const messages = history?.messages ?? [];
    if (this.stored?.messages !== messages)
      this.stored = { messages, entries: storedEntries(messages) };
    const { entries: stored } = this.stored;
    if (this.sent.length > 0)
      this.sent = this.sent.filter((sent) => {
        const found = storedAs(sent, stored, this.taken);
        if (found !== null) this.taken.add(found);
        return found === null;
      });
    const now = withSent(liveEntries(this.live, stored), this.sent, this.begunBy);
    return {
      status: this.status,
      reason: this.reason,
      code: this.code,
      entries: now.length === 0 ? stored.entries : [...stored.entries, ...now],
      messages,
      about: history?.about ?? null,
      reachedStart: history?.reachedStart ?? false,
      earlierFiles: history?.earlierFiles ?? 0,
      progress: history === null ? 0 : readShare(history),
      loadingOlder: this.reading !== null,
      olderFailure: this.olderFailure,
      native: this.native,
    };
  }
}

export const openConversation = (options: ConversationOptions): ConversationFeed =>
  new ConversationFeed(options);
