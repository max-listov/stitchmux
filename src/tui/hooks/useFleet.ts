import { useCallback, useEffect, useRef, useState } from 'react';
import type { ListRow } from '../../inventory/rows.ts';
import { collectRows } from '../../inventory/rows.ts';
import type { MachineConfig } from '../../types.ts';

/** Poll the live fleet on an interval. `reload()` forces an immediate refresh (after an action like
 *  stop/restart). Single data source — same `collectRows` the CLI uses. `liveNamesRef` (optional) is
 *  read at each tick to tell collectRows which panes to capture (visible cards) — a ref so scrolling
 *  doesn't re-subscribe the interval.
 *
 *  `loaded` separates "no sessions" from "no answer yet". They render identically as an empty array,
 *  and the view used to state the first while meaning the second — on a box with a full fleet. */
export function useFleet(
  m: MachineConfig,
  liveNamesRef?: { current: Set<string> | undefined },
  intervalMs = 1500,
): { rows: ListRow[]; loaded: boolean; reload: () => void } {
  const [rows, setRows] = useState<ListRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const reloadRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let alive = true;
    const load = (): void => {
      void collectRows(
        m,
        liveNamesRef?.current ? { liveNames: liveNamesRef.current } : undefined,
      ).then((r) => {
        if (!alive) return;
        setRows(r);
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
