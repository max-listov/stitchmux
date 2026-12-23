import { useEffect, useMemo, useRef, useState } from 'react';
import type { DashboardMemory } from '../dashboard/memory.ts';
import { buildTree, GROUPINGS, initialRowKey } from '../dashboard/tree.ts';
import { clampTop, revealRow } from '../dashboard/window.ts';
import type { FleetItem } from '../fleet.ts';

/**
 * The list under the reader's hands: grouping, folds, search, cursor and scroll.
 *
 * The cursor is a session or a heading, not a position. What is above it may appear, disappear or
 * fold; it stays on what it was put on, and falls back to the same place only when that is gone.
 */
export function useSessionList(
  items: readonly FleetItem[],
  query: string,
  capacity: number,
  memory: DashboardMemory,
  ready: boolean,
) {
  const [grouping, setGrouping] = useState(memory.grouping);
  const [showArchived, setShowArchived] = useState(memory.showArchived);
  const [folded, setFolded] = useState(memory.folded);
  const [selected, setSelected] = useState(memory.selected);
  const [scroll, setScroll] = useState(memory.top);

  const tree = useMemo(
    () => buildTree(items, { grouping, query, showArchived, folded }),
    [items, grouping, query, showArchived, folded],
  );
  const { rows } = tree;
  const count = rows.length;
  const lastCursor = useRef(0);
  // With no cursor yet the list decides where it starts, once: regrouping must not start it over.
  // A search starts it on what was found, so that Enter opens the first match and not a heading.
  const first = rows.find((row) => row.kind === 'session')?.key ?? null;
  const start =
    selected !== null || !ready
      ? null
      : query.trim() === ''
        ? initialRowKey(rows, process.cwd())
        : first;
  useEffect(() => {
    if (start !== null) setSelected(start);
  }, [start]);
  const key = selected ?? start;
  const found = key === null ? -1 : rows.findIndex((row) => row.key === key);
  const cursor =
    found >= 0 ? found : Math.min(lastCursor.current, Math.max(0, count - 1));
  lastCursor.current = cursor;
  const row = rows[cursor] ?? null;
  const top = clampTop(scroll, count, capacity);

  // Follow the cursor when it moves or the window changes under it, never on a manual scroll.
  useEffect(() => {
    if (count > 0) setScroll((current) => revealRow(current, cursor, count, capacity));
  }, [cursor, count, capacity]);

  // Nothing is remembered before there is a list: an empty first frame has no cursor to keep.
  const currentKey = row?.key ?? null;
  useEffect(() => {
    if (!ready) return;
    Object.assign(memory, {
      grouping,
      query,
      showArchived,
      folded,
      top,
      selected: currentKey ?? memory.selected,
    });
  }, [memory, ready, grouping, query, showArchived, folded, top, currentKey]);

  const select = (index: number): void => {
    const next = rows[Math.min(Math.max(0, index), count - 1)];
    if (next !== undefined) setSelected(next.key);
  };
  const setFold = (groupKey: string, fold: boolean): void => {
    setFolded((current) => {
      const next = new Set(current);
      if (fold) next.add(groupKey);
      else next.delete(groupKey);
      return next;
    });
    if (fold) setSelected(groupKey);
  };
  /** Put the cursor on a heading's fold: closes an open one, opens a closed one. */
  const toggleFold = (): void => {
    if (row === null || query.trim() !== '') return;
    if (row.kind === 'group') setFold(row.key, !row.folded);
    else if (row.groupKey !== null) setFold(row.groupKey, true);
  };

  return {
    ...tree,
    /** Fold or unfold only when the cursor is on a heading. */
    toggleHeading: (): void => {
      if (row?.kind === 'group') toggleFold();
    },
    grouping,
    cursor,
    row,
    top,
    select,
    toggleFold,
    /** Let the list choose the cursor again: what is listed is about to change. */
    restart: (): void => setSelected(null),
    setGrouping,
    nextGrouping: (): void =>
      setGrouping(
        GROUPINGS[(GROUPINGS.indexOf(grouping) + 1) % GROUPINGS.length] ?? 'project',
      ),
    toggleArchived: (): void => setShowArchived((shown) => !shown),
    move: (delta: number): void => select(cursor + delta),
    step: (delta: 1 | -1): void => {
      if (count > 0) select((cursor + delta + count) % count);
    },
    scrollBy: (delta: number): void =>
      setScroll((current) =>
        clampTop(clampTop(current, count, capacity) + delta, count, capacity),
      ),
    /** ←: close an open heading, or go up to the heading of a session. */
    collapse: (): void => {
      if (row === null) return;
      if (row.kind === 'group') {
        if (!row.folded && query.trim() === '') setFold(row.key, true);
      } else if (row.groupKey !== null) setSelected(row.groupKey);
    },
    /** →: open a closed heading, or go down to its first session. True when there was one to act on. */
    expand: (): boolean => {
      if (row?.kind !== 'group') return false;
      if (row.folded) setFold(row.key, false);
      else select(cursor + 1);
      return true;
    },
  };
}

export type SessionList = ReturnType<typeof useSessionList>;
