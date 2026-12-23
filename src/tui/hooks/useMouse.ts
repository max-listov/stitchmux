import { useStdin, useStdout } from 'ink';
import { useEffect, useRef, useState } from 'react';
import { tabAt } from '../dashboard/header.ts';
import type { Grouping } from '../dashboard/tree.ts';
import { rowAtLine } from '../dashboard/window.ts';
import { MOTION, sgrReports, WHEEL_DOWN, WHEEL_UP } from '../mouse.ts';

/** Where things are on screen this render. */
export interface MouseGeometry {
  /** Columns the table takes; 0 while the inspector covers it. */
  readonly tableWidth: number;
  /** The inspector stands beside the table, so there is a divider to drag. */
  readonly split: boolean;
  readonly grouping: Grouping;
  readonly top: number;
  readonly count: number;
  readonly capacity: number;
}

/** What a gesture changes. */
export interface MouseActions {
  readonly scrollList: (rows: number) => void;
  readonly scrollInspector: (rows: number) => void;
  readonly pickRow: (index: number) => void;
  readonly pickGrouping: (grouping: Grouping) => void;
  readonly focusInspector: () => void;
  readonly resizeList: (width: number) => void;
}

/** Rows a wheel step moves: one at a time is slow over a hundred of them. */
const WHEEL_ROWS = 3;

/**
 * The mouse: the wheel scrolls what is under the pointer, a press picks a row, a tab or a pane, and
 * the divider is dragged for a live resize. Returns whether the divider is under the pointer.
 *
 * Any-motion tracking (?1003h) is what gives hover and drag, and it reports on every pointer move —
 * so events are handled in memory only and never logged: a log of them floods the disk. The
 * listener is attached once and reads the render's values through a ref: a drag changes the width
 * on every motion, and re-attaching then would drop the gesture mid-way.
 */
export function useMouse(
  active: boolean,
  geometry: MouseGeometry,
  actions: MouseActions,
): boolean {
  const { stdout } = useStdout();
  const { stdin } = useStdin();
  const latest = useRef({ geometry, actions });
  latest.current = { geometry, actions };
  const dragging = useRef(false);
  const [divider, setDivider] = useState(false);

  useEffect(() => {
    if (!active) return;
    stdout?.write('\x1b[?1003h\x1b[?1006h');
    const onData = (data: Buffer): void => {
      const raw = data.toString();
      if (!raw.includes('\x1b[<')) return;
      for (const { button, x, y, release } of sgrReports(raw)) {
        const { geometry: g, actions: a } = latest.current;
        const onDivider = g.split && Math.abs(x - g.tableWidth) <= 1;
        const onTable = x <= g.tableWidth;
        if (button === WHEEL_UP || button === WHEEL_DOWN) {
          const up = button === WHEEL_UP;
          if (onTable) a.scrollList(up ? -WHEEL_ROWS : WHEEL_ROWS);
          else a.scrollInspector(up ? -WHEEL_ROWS : WHEEL_ROWS);
          continue;
        }
        if (release) {
          dragging.current = false;
          setDivider(onDivider);
          continue;
        }
        if (button === 0) {
          const tab = y === 1 ? tabAt(x, g.grouping) : null;
          if (tab !== null) a.pickGrouping(tab);
          else if (onDivider) {
            dragging.current = true;
            setDivider(true);
          } else if (onTable) {
            const index = rowAtLine(y, g.top, g.count, g.capacity);
            if (index !== null) a.pickRow(index);
          } else a.focusInspector();
          continue;
        }
        if ((button & MOTION) === 0) continue;
        if (dragging.current) a.resizeList(x);
        else setDivider(onDivider);
      }
    };
    stdin?.on('data', onData);
    return () => {
      stdin?.off('data', onData);
      stdout?.write('\x1b[?1003l\x1b[?1006l');
    };
  }, [active, stdout, stdin]);

  return divider;
}
