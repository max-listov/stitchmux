import type { ConversationEntry } from '../../conversation/entries.ts';

/** A line of the conversation's own making: a new day, where it begins. */
export interface ConversationMark {
  readonly kind: 'mark';
  readonly id: string;
  readonly text: string;
  readonly busy: boolean;
}
export type ShownEntry = ConversationEntry | ConversationMark;

const mark = (id: string, text: string, busy = false): ConversationMark => ({
  kind: 'mark',
  id,
  text,
  busy,
});

const DAY = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const days = new WeakMap<ConversationEntry, string | null>();

/** The day an entry was written on, where the reader is. */
function dayOf(entry: ConversationEntry): string | null {
  const known = days.get(entry);
  if (known !== undefined) return known;
  const date = entry.at === null ? null : new Date(entry.at);
  const day = date === null || Number.isNaN(date.getTime()) ? null : DAY.format(date);
  days.set(entry, day);
  return day;
}

/** What is known about the part of a conversation above the first entry shown. */
export interface Beginning {
  readonly reachedStart: boolean;
  /** Older files of the same conversation, which are not read here. */
  readonly earlierFiles: number;
  /** Share of the conversation already read, 0–1. */
  readonly progress: number;
  /** Why the earlier part could not be read. */
  readonly failure: string | null;
}

function beginningMark(beginning: Beginning, day: string | null): ConversationMark {
  const { reachedStart, earlierFiles, progress, failure } = beginning;
  if (failure !== null)
    return mark('top', `earlier messages could not be read: ${failure}`);
  if (!reachedStart)
    return mark('top', `reading earlier messages… ${Math.floor(progress * 100)}%`, true);
  if (earlierFiles > 0)
    return mark(
      'top',
      `this file begins here · ${earlierFiles} earlier file${earlierFiles === 1 ? '' : 's'} of it not shown`,
    );
  return mark('top', `beginning of the conversation${day === null ? '' : ` · ${day}`}`);
}

/** Say where the conversation begins and where a new day does. */
export function withMarks(
  entries: readonly ConversationEntry[],
  beginning: Beginning,
): ShownEntry[] {
  let day = entries.map(dayOf).find((known) => known !== null) ?? null;
  const marked: ShownEntry[] = [beginningMark(beginning, day)];
  for (const entry of entries) {
    const at = dayOf(entry);
    if (at !== null && at !== day) {
      marked.push(mark(`day:${entry.id}`, at));
      day = at;
    }
    marked.push(entry);
  }
  return marked;
}
