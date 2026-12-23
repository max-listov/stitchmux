import type { ShownEntry } from './marks.ts';
import { type ConversationRow, type Detail, entryRows } from './rows.ts';

/** Which rows of a conversation are on screen, and what keeps them there. */

/** Every entry with the row it starts at; the rows themselves are taken only when they are shown. */
export interface Layout {
  readonly entries: readonly ShownEntry[];
  readonly starts: readonly number[];
  readonly total: number;
  readonly width: number;
  readonly detail: Detail;
}

export function layoutOf(
  entries: readonly ShownEntry[],
  width: number,
  detail: Detail,
): Layout {
  const starts: number[] = [];
  let total = 0;
  for (const entry of entries) {
    starts.push(total);
    total += entryRows(entry, width, detail).length;
  }
  return { entries, starts, total, width, detail };
}

/** The entry a row belongs to. */
function entryAt(layout: Layout, row: number): number {
  let low = 0;
  let high = layout.starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((layout.starts[middle] ?? 0) <= row) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function rowsBetween(layout: Layout, from: number, to: number): ConversationRow[] {
  const rows: ConversationRow[] = [];
  if (layout.entries.length === 0 || to <= from) return rows;
  for (let index = entryAt(layout, from); index < layout.entries.length; index++) {
    const start = layout.starts[index] ?? 0;
    if (start >= to) break;
    const entry = layout.entries[index];
    if (entry === undefined) break;
    const own = entryRows(entry, layout.width, layout.detail);
    rows.push(...own.slice(Math.max(0, from - start), to - start));
  }
  return rows;
}

/**
 * Where the reader is.
 *
 * At the end the view follows what is written. Anywhere else it is held by the entry on the bottom
 * row of the pane, not by a distance: earlier messages are read in above it and new ones arrive
 * below, and neither may move the line somebody is reading.
 */
export type Place =
  | 'start'
  | 'end'
  | {
      readonly entry: string;
      readonly row: number;
      /** Rows below, for when the entry itself is gone: a live answer is replaced by its record. */
      readonly below: number;
    };

const lastTop = (layout: Layout, height: number): number =>
  Math.max(0, layout.total - height);

/** The first row on screen. */
export function topOf(layout: Layout, place: Place, height: number): number {
  const last = lastTop(layout, height);
  if (place === 'end') return last;
  if (place === 'start') return 0;
  const index = layout.entries.findIndex((entry) => entry.id === place.entry);
  if (index < 0) return Math.min(last, Math.max(0, last - place.below));
  const start = layout.starts[index] ?? 0;
  const next = layout.starts[index + 1] ?? layout.total;
  const bottom = Math.min(start + place.row, next - 1);
  return Math.min(last, Math.max(0, bottom - height + 1));
}

/** The place that shows the conversation from row `top`. */
export function placeAt(layout: Layout, top: number, height: number): Place {
  const last = lastTop(layout, height);
  if (top >= last) return 'end';
  const at = Math.max(0, top);
  const bottom = at + height - 1;
  const index = entryAt(layout, bottom);
  const entry = layout.entries[index];
  if (entry === undefined) return 'end';
  return { entry: entry.id, row: bottom - (layout.starts[index] ?? 0), below: last - at };
}

/** Move by rows; up is negative. */
export const scrolled = (
  layout: Layout,
  place: Place,
  height: number,
  rows: number,
): Place => placeAt(layout, topOf(layout, place, height) + rows, height);
