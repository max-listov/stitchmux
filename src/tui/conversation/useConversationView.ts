import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConversationEntry } from '../../conversation/entries.ts';
import { type History, readShare } from '../../conversation/history.ts';
import { withMarks } from './marks.ts';
import type { ConversationRow, Detail } from './rows.ts';
import {
  layoutOf,
  type Place,
  placeAt,
  rowsBetween,
  scrolled,
  topOf,
} from './viewport.ts';

/** Columns the scrollbar and its gap take from the conversation. */
export const SCROLLBAR_COLS = 2;

/** How long one step towards the beginning reads before the screen shows how far it got. */
const STRIDE_MS = 150;

export interface ConversationView {
  readonly rows: readonly ConversationRow[];
  readonly height: number;
  /** For the scrollbar: rows of the whole conversation, the part not read yet by its share of lines. */
  readonly bar: { readonly total: number; readonly top: number };
  /** Rows under the pane; 0 while it follows the end. */
  readonly below: number;
  readonly above: boolean;
  /** Something on screen is on its way, so the spinner has a reason to turn. */
  readonly loading: boolean;
  /** Up is negative. */
  readonly scrollBy: (rows: number) => void;
  readonly toStart: () => void;
  readonly toEnd: () => void;
}

/**
 * A conversation in a window of `height` rows, with everything above it a scroll away.
 *
 * Coming near the top reads the page before it. Nobody has to know that a conversation is read in
 * pages: it goes on upwards until it says where it begins.
 */
export function useConversationView(options: {
  /** Another conversation starts at its end; the same one stays where it was. */
  conversation: string;
  entries: readonly ConversationEntry[];
  /** The stored part; null when there is none to read, and then nothing is said about a beginning. */
  history: History | null;
  older: (budgetMs: number, signal: AbortSignal) => Promise<void>;
  width: number;
  height: number;
  detail: Detail;
}): ConversationView {
  const { conversation, entries, history, older, width, height, detail } = options;
  const [failed, setFailed] = useState<{
    conversation: string;
    from: number;
    reason: string;
  }>();
  const from = history?.from ?? null;
  const failure =
    failed !== undefined && failed.conversation === conversation && failed.from === from
      ? failed.reason
      : null;

  const reachedStart = history?.reachedStart ?? true;
  const progress = history === null ? 1 : readShare(history);
  const earlierFiles = history?.earlierFiles ?? 0;
  const marked = useMemo(
    () =>
      from === null || (reachedStart && entries.length === 0)
        ? entries
        : withMarks(entries, { reachedStart, earlierFiles, progress, failure }),
    [entries, from, reachedStart, earlierFiles, progress, failure],
  );
  const layout = useMemo(
    () => layoutOf(marked, width - SCROLLBAR_COLS, detail),
    [marked, width, detail],
  );

  const [held, setHeld] = useState<{ conversation: string; place: Place }>({
    conversation,
    place: 'end',
  });
  const place = held.conversation === conversation ? held.place : 'end';
  const top = topOf(layout, place, height);

  const wanted = height > 0 && !reachedStart && failure === null;
  const stride = place === 'start' ? STRIDE_MS : 0;
  const reading = wanted && (place === 'start' || top < height * 2);
  const read = useRef(older);
  read.current = older;
  // `from` moves when a page arrives, and that is what asks for the next one.
  useEffect(() => {
    if (!reading || from === null) return;
    const abort = new AbortController();
    read.current(stride, abort.signal).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      const reason = error instanceof Error ? error.message : String(error);
      setFailed({ conversation, from, reason });
    });
    return () => abort.abort();
  }, [reading, conversation, from, stride]);

  const move = (to: (place: Place) => Place): void =>
    setHeld((current) => ({
      conversation,
      place: to(current.conversation === conversation ? current.place : 'end'),
    }));

  const below = Math.max(0, layout.total - height - top);
  const unread = Math.round(layout.total * (1 / Math.max(progress, 0.001) - 1));
  return {
    rows: rowsBetween(layout, top, top + height),
    height,
    bar: { total: unread + layout.total, top: unread + top },
    below,
    above: top > 0 || !reachedStart,
    loading: reading,
    scrollBy: (rows) => {
      if (rows < 0) setFailed(undefined); // asking for it again is how it is tried again
      move((at) => scrolled(layout, at, height, rows));
    },
    toStart: () => {
      setFailed(undefined);
      // Everything is here already: hold the row, not the wish to keep reading.
      move(() => (reachedStart ? placeAt(layout, 0, height) : 'start'));
    },
    toEnd: () => move(() => 'end'),
  };
}
