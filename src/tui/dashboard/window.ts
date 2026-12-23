/**
 * The scroll window of the table: which rows are on screen.
 *
 * A frame taller than the terminal is not a long page — the terminal scrolls it, and every repaint
 * after that throws the reader back to the bottom. So only the rows that fit are ever rendered.
 */

/** Screen rows above the first session row: two header lines, the border, the column names, the rule. */
export const TABLE_TOP = 5;
/** Table rows that are not sessions: three above the first one and the bottom border. */
export const TABLE_CHROME = 4;

export const lastTop = (count: number, capacity: number): number =>
  Math.max(0, count - capacity);

export const clampTop = (top: number, count: number, capacity: number): number =>
  Math.min(Math.max(0, top), lastTop(count, capacity));

/** Move the window the least it takes to show row `index`. */
export function revealRow(
  top: number,
  index: number,
  count: number,
  capacity: number,
): number {
  const at = clampTop(top, count, capacity);
  if (index < at) return index;
  if (index >= at + capacity) return index - capacity + 1;
  return at;
}

/** The row under a one-based terminal line, or null where there is none. */
export function rowAtLine(
  y: number,
  top: number,
  count: number,
  capacity: number,
): number | null {
  const offset = y - 1 - TABLE_TOP;
  if (offset < 0 || offset >= capacity) return null;
  const index = top + offset;
  return index < count ? index : null;
}

/** Which screen rows of a `capacity`-high track the scroll thumb covers; null when all fits. */
export function thumbRange(
  top: number,
  count: number,
  capacity: number,
): { from: number; to: number } | null {
  if (count <= capacity) return null;
  const size = Math.max(1, Math.round((capacity / count) * capacity));
  const from = Math.round((top / lastTop(count, capacity)) * (capacity - size));
  return { from, to: from + size };
}
