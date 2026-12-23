import type { TranscriptJson } from '../types.ts';
import {
  type History,
  type HistoryPage,
  openHistory,
  settledBefore,
  withOlder,
  withRecent,
} from './history.ts';

/** A window of the transcript contract: from the end, onwards from a line, or back from one. */
export type HistoryWindow =
  | { readonly tail: number }
  | { readonly cursor: number }
  | { readonly before: number; readonly limit: number };

/** Where a conversation is read from. */
export interface ConversationSource {
  /** Lines one page asks for. */
  readonly pageLines: number;
  read(window: HistoryWindow, signal: AbortSignal): Promise<TranscriptJson>;
}

/** The storage answered that there is nothing to read, and why. */
export class ConversationUnavailable extends Error {}

const pageOf = (answer: TranscriptJson): HistoryPage => {
  if (!answer.source.available)
    throw new ConversationUnavailable(answer.source.error ?? 'not available');
  const { firstLine, lastLine, reachedStart, earlierFiles } = answer.window;
  return { messages: answer.messages, firstLine, lastLine, reachedStart, earlierFiles };
};

/** Pages' worth of recent lines read again on every change before the older of them are settled. */
const RECENT_PAGES = 3;
/** Messages a step up brings at least: some pages hold nothing but a harness's bookkeeping. */
const STEP_MESSAGES = 40;

/**
 * Reads one conversation: its end, whatever is added to it, and as far up as the reader goes.
 *
 * One request at a time. A reading of the end and a page above it change the same history, and the
 * later of two overlapping answers would put back what the earlier one had replaced.
 */
export class ConversationReader {
  history: History | null = null;
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly source: ConversationSource) {}

  /** Read the end again. */
  refresh(signal: AbortSignal): Promise<History> {
    return this.next(async () => {
      const { history } = this;
      if (history !== null) {
        const page = pageOf(
          await this.source.read({ cursor: history.recentFrom - 1 }, signal),
        );
        // Shorter than it was: another file is in its place, and none of the lines are the same.
        if (page.lastLine >= history.lastLine)
          return this.settle(withRecent(history, page));
      }
      return openHistory(
        pageOf(await this.source.read({ tail: this.source.pageLines }, signal)),
      );
    }, signal);
  }

  /** Read upwards for up to `budgetMs`, and at least one page; nothing happens at the beginning. */
  older(signal: AbortSignal, budgetMs = 0): Promise<History> {
    return this.next(async () => {
      let history =
        this.history ??
        openHistory(
          pageOf(await this.source.read({ tail: this.source.pageLines }, signal)),
        );
      const until = Date.now() + budgetMs;
      const wanted = history.older.length + STEP_MESSAGES;
      while (!history.reachedStart) {
        signal.throwIfAborted();
        const { from } = history;
        const page = pageOf(
          await this.source.read({ before: from, limit: this.source.pageLines }, signal),
        );
        // A page that does not begin higher up would be asked for forever.
        if (page.firstLine >= from)
          throw new Error('the transcript did not go further back');
        history = withOlder(history, page);
        if (history.older.length >= wanted && Date.now() >= until) break;
        await new Promise((resolve) => setTimeout(resolve)); // keys and the spinner between two pages
      }
      return history;
    }, signal);
  }

  private settle(history: History): History {
    const { pageLines } = this.source;
    return history.lastLine - history.recentFrom > RECENT_PAGES * pageLines
      ? settledBefore(history, history.lastLine - pageLines + 1)
      : history;
  }

  private next(work: () => Promise<History>, signal: AbortSignal): Promise<History> {
    const run = this.turn.then(async () => {
      signal.throwIfAborted();
      const history = await work();
      signal.throwIfAborted();
      this.history = history;
      return history;
    });
    this.turn = run.catch(() => {
      // the caller holds `run` and receives its failure; the queue only waits for it
    });
    return run;
  }
}
