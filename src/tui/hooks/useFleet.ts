import { useCallback, useEffect, useRef, useState } from 'react';
import type { ListRow } from '../../inventory/rows.ts';
import { collectRows } from '../../inventory/rows.ts';
import type { MachineConfig } from '../../types.ts';

/** How late the mark that a restart would pick something up may be. */
const RESTART_MAX_AGE_MS = 15_000;
/** Ages on screen are counted when it is drawn, so an unchanged list is still drawn this often. */
const REDRAW_MS = 10_000;

/** What a row off the screen still decides: how many there are of each kind, and in what order. */
const outline = (row: ListRow): unknown => [
  row.session,
  row.running,
  row.sleeping,
  row.state,
  row.atPrompt,
  row.lifecycleError,
];

/** Whether the screen would read the same: a row on it entirely, but for its seconds of uptime. */
export const looksSame = (
  before: readonly ListRow[],
  after: readonly ListRow[],
  onScreen: ReadonlySet<string> | undefined,
): boolean =>
  before.length === after.length &&
  before.every((row, index) => {
    const next = after[index];
    if (next === undefined) return false;
    return onScreen === undefined || onScreen.has(row.session.name)
      ? Bun.deepEquals({ ...row, uptimeSeconds: null }, { ...next, uptimeSeconds: null })
      : Bun.deepEquals(outline(row), outline(next));
  });

/** Poll the live fleet on an interval. `reload()` forces an immediate refresh (after an action like
 *  stop/restart). Single data source — same `collectRows` the CLI uses. `liveNamesRef` (optional) is
 *  read at each tick to tell collectRows which panes to capture (visible cards) — a ref so scrolling
 *  doesn't re-subscribe the interval.
 *
 *  `loaded` separates "no sessions" from "no answer yet". They render identically as an empty array,
 *  and the view used to state the first while meaning the second — on a box with a full fleet.
 *  `known` is an answer from earlier in the same command: shown until the first poll replaces it. */
export function useFleet(
  m: MachineConfig,
  known: readonly ListRow[] | null,
  liveNamesRef?: { current: Set<string> | undefined },
  intervalMs = 1500,
): { rows: readonly ListRow[]; loaded: boolean; reload: () => void } {
  const [rows, setRows] = useState<readonly ListRow[]>(known ?? []);
  const [loaded, setLoaded] = useState(known !== null);
  const shown = useRef<{ rows: readonly ListRow[]; atMs: number }>({
    rows: known ?? [],
    atMs: 0,
  });
  const reloadRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let alive = true;
    const load = (): void => {
      const liveNames = liveNamesRef?.current;
      void collectRows(m, {
        restartMaxAgeMs: RESTART_MAX_AGE_MS,
        ...(liveNames === undefined ? {} : { liveNames }),
      }).then((next) => {
        if (!alive) return;
        const now = Date.now();
        const { current } = shown;
        if (now - current.atMs < REDRAW_MS && looksSame(current.rows, next, liveNames))
          return;
        shown.current = { rows: next, atMs: now };
        setRows(next);
        setLoaded(true);
      });
    };
    reloadRef.current = load;
    load();
    const id = setInterval(load, intervalMs);
    return () => {
      alive = false;
      reloadRef.current = null;
      clearInterval(id);
    };
  }, [m, intervalMs, liveNamesRef]);
  const reload = useCallback(() => {
    reloadRef.current?.();
  }, []);
  return { rows, loaded, reload };
}
