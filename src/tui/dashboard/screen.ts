import type { FleetItem } from '../fleet.ts';
import { type Column, chooseColumns, tableWidth } from './columns.ts';
import type { Grouping } from './tree.ts';
import { TABLE_CHROME } from './window.ts';

/** How the screen is divided between the table and the inspector. */

const HEADER_ROWS = 2;
/** One line for a notice or a prompt and one for the keys; a longer prompt takes from the table. */
const footerRows = (promptRows: number): number => Math.max(1, promptRows) + 1;

/** Narrower than this, a table and an inspector side by side are both unreadable. */
const SPLIT_COLS = 110;
const MIN_LIST_COLS = 46;
const MIN_INSPECTOR_COLS = 40;

export const bodyRows = (rows: number, promptRows: number): number =>
  Math.max(TABLE_CHROME + 1, rows - HEADER_ROWS - footerRows(promptRows));

export const tableCapacity = (rows: number, promptRows: number): number =>
  bodyRows(rows, promptRows) - TABLE_CHROME;

export interface ScreenLayout {
  /** Null while the inspector covers the table. */
  readonly columns: readonly Column[] | null;
  readonly tableWidth: number;
  /** Null while there is no inspector on screen. */
  readonly inspectorWidth: number | null;
}

/** Side by side is possible at all, so `i` shows and hides rather than covers. */
export const canSplit = (cols: number): boolean => cols >= SPLIT_COLS;

export function screenLayout(options: {
  items: readonly FleetItem[];
  grouping: Grouping;
  cols: number;
  inspector: boolean;
  zoomed: boolean;
  /** The width the reader dragged the table to; null leaves it to the content. */
  listWidth: number | null;
}): ScreenLayout {
  const { items, grouping, cols, inspector, zoomed, listWidth } = options;
  if (zoomed) return { columns: null, tableWidth: 0, inspectorWidth: cols };
  if (!inspector || !canSplit(cols)) {
    const columns = chooseColumns(items, grouping, cols);
    return { columns, tableWidth: tableWidth(columns), inspectorWidth: null };
  }
  // The table takes what its content asks for and the inspector the rest, but never less than a
  // conversation can be read in.
  const wanted =
    listWidth ??
    Math.min(
      tableWidth(chooseColumns(items, grouping, Number.POSITIVE_INFINITY)),
      cols - Math.max(MIN_INSPECTOR_COLS + 6, Math.floor(cols * 0.36)),
    );
  const available = Math.min(Math.max(MIN_LIST_COLS, wanted), cols - MIN_INSPECTOR_COLS);
  const columns = chooseColumns(items, grouping, available);
  const width = tableWidth(columns);
  return { columns, tableWidth: width, inspectorWidth: cols - width };
}
