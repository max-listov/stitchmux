import { rec } from '../agent/transcript/normalize.ts';
import { resultSummary } from '../agent/transcript/toolSummary.ts';
import type { TranscriptMessage } from '../types.ts';

/**
 * The part of a stored conversation that has been read.
 *
 * Lines are the transcript's own absolute numbers. What is old does not change, so it is read once;
 * the recent part is read again whenever the conversation grows, always from the same line, so that
 * nothing between the two is ever missed or shown twice.
 */
export interface History {
  /** Everything read, oldest first. */
  readonly messages: readonly TranscriptMessage[];
  readonly older: readonly TranscriptMessage[];
  readonly recent: readonly TranscriptMessage[];
  /** First line read. */
  readonly from: number;
  /** First line of the part that is read again. */
  readonly recentFrom: number;
  readonly lastLine: number;
  readonly reachedStart: boolean;
  readonly earlierFiles: number;
}

/** One answer of the transcript contract. */
export interface HistoryPage {
  readonly messages: readonly TranscriptMessage[];
  readonly firstLine: number;
  readonly lastLine: number;
  readonly reachedStart: boolean;
  readonly earlierFiles: number;
}

const inputOf = (call: TranscriptMessage): Record<string, unknown> | null => {
  try {
    return call.input === null ? null : rec(JSON.parse(call.input));
  } catch {
    return null; // cut to the display limit
  }
};

/** A call whose result was read on the page after it. */
function answered(call: TranscriptMessage, result: TranscriptMessage): TranscriptMessage {
  const text = result.text ?? '';
  return {
    ...call,
    done: true,
    status: result.status,
    result: resultSummary(
      call.toolName ?? 'tool',
      inputOf(call),
      text,
      result.status === 'error',
    ),
    resultText: text,
    doneAt: result.createdAt,
    ...(result.changes === undefined ? {} : { changes: result.changes }),
    ...(result.resultImages === undefined ? {} : { resultImages: result.resultImages }),
  };
}

const answers = new WeakMap<
  TranscriptMessage,
  { result: TranscriptMessage; call: TranscriptMessage }
>();

/** Two neighbouring parts as one: a result that opens the second belongs to its call in the first. */
export function joinParts(
  older: readonly TranscriptMessage[],
  newer: readonly TranscriptMessage[],
): readonly TranscriptMessage[] {
  if (older.length === 0) return newer;
  const loose = new Map<string, TranscriptMessage>();
  for (const message of newer)
    if (message.kind === 'tool_result' && message.toolCallId !== null)
      loose.set(message.toolCallId, message);
  if (loose.size === 0) return [...older, ...newer];
  const taken = new Set<TranscriptMessage>();
  const calls = older.map((message) => {
    const result =
      message.kind === 'tool_call' && !message.done && message.toolCallId !== null
        ? loose.get(message.toolCallId)
        : undefined;
    if (result === undefined) return message;
    taken.add(result);
    const known = answers.get(message);
    if (known?.result === result) return known.call;
    const call = answered(message, result);
    answers.set(message, { result, call });
    return call;
  });
  return [...calls, ...newer.filter((message) => !taken.has(message))];
}

const sameValue = (a: unknown, b: unknown): boolean =>
  a === b || (typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));

/** Whether two readings of one message say the same. Every field counts: what a message is known to
 *  mean — its sender, its changes, its letters — may be learned after its text. */
export function sameMessage(a: TranscriptMessage, b: TranscriptMessage): boolean {
  const [left, right] = [new Map(Object.entries(a)), new Map(Object.entries(b))];
  return [...new Set([...left.keys(), ...right.keys()])].every((key) =>
    sameValue(left.get(key), right.get(key)),
  );
}

/** The new reading with the old objects wherever nothing changed: what is laid out stays laid out. */
function keeping(
  known: readonly TranscriptMessage[],
  read: readonly TranscriptMessage[],
): readonly TranscriptMessage[] {
  const byId = new Map(known.map((message) => [message.id, message]));
  return read.map((message) => {
    const before = byId.get(message.id);
    return before !== undefined && sameMessage(before, message) ? before : message;
  });
}

export const openHistory = (page: HistoryPage): History => ({
  messages: page.messages,
  older: [],
  recent: page.messages,
  from: page.firstLine,
  recentFrom: page.firstLine,
  lastLine: page.lastLine,
  reachedStart: page.reachedStart,
  earlierFiles: page.earlierFiles,
});

/** The recent part, read again from `recentFrom`. */
export function withRecent(history: History, page: HistoryPage): History {
  const recent = keeping(history.recent, page.messages);
  return {
    ...history,
    messages: joinParts(history.older, recent),
    recent,
    lastLine: page.lastLine,
    earlierFiles: page.earlierFiles,
  };
}

/** The page just before what has been read. */
export function withOlder(history: History, page: HistoryPage): History {
  const older = joinParts(page.messages, history.older);
  return {
    ...history,
    messages: joinParts(older, history.recent),
    older,
    from: page.firstLine,
    reachedStart: page.reachedStart,
  };
}

/** What the storage has written since: new messages, and known ones that say something else now. */
export function withChanges(
  history: History,
  change: {
    readonly messages: readonly TranscriptMessage[];
    readonly removed: readonly string[];
    readonly lastLine: number;
  },
): History {
  const next = new Map(change.messages.map((message) => [message.id, message]));
  const removed = new Set(change.removed);
  const kept = history.recent.flatMap((message) => {
    if (removed.has(message.id)) return [];
    const now = next.get(message.id);
    next.delete(message.id);
    return [now ?? message];
  });
  // The storage is read again from a line on: a call above it gets its result as a message of its own.
  const recent = [...joinParts(kept, [...next.values()])].sort((a, b) => a.seq - b.seq);
  return {
    ...history,
    messages: joinParts(history.older, recent),
    recent,
    lastLine: change.lastLine,
  };
}

/** Stop reading again what is no longer recent: everything before line `from` is settled. */
export function settledBefore(history: History, from: number): History {
  if (from <= history.recentFrom) return history;
  const recent = history.recent.filter((message) => message.seq >= from);
  const settled = history.recent.filter((message) => message.seq < from);
  return {
    ...history,
    older: joinParts(history.older, settled),
    recent,
    recentFrom: from,
  };
}

/** Share of the conversation's lines that has been read, 0–1. */
export const readShare = (history: History): number =>
  history.reachedStart || history.lastLine <= 0
    ? 1
    : Math.min(1, Math.max(0, (history.lastLine - history.from + 1) / history.lastLine));
