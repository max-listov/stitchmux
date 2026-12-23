import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExternalSession } from '../../types.ts';
import { scanExternal } from '../discover.ts';

/** From the end of one pass to the start of the next. A pass reads every transcript on the machine
 *  and takes seconds, so it is paced by its own end: on a clock, passes would run back to back. */
const PAUSE_MS = 15_000;

export interface Discovery {
  readonly list: ExternalSession[];
  /** From the moment a pass starts until it answers, so the view can say what it is doing. */
  readonly scanning: boolean;
  /** Why the last pass gave no answer; the list is then the one before it. */
  readonly failed: string | null;
  readonly reload: () => void;
}

/** Agent threads running outside stitchmux, read-only. The pass runs in a process of its own: it is
 *  synchronous, and on this thread it held every key and frame for as long as it took. */
export function useDiscover(enabled: boolean, scan = scanExternal): Discovery {
  const [list, setList] = useState<ExternalSession[]>([]);
  const [scanning, setScanning] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const reloadRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    let again = false;
    const pass = async (): Promise<void> => {
      if (busy) {
        again = true; // asked for while one runs: that one may have read past what changed
        return;
      }
      clearTimeout(timer);
      busy = true;
      setScanning(true);
      try {
        const found = await scan(stop.signal);
        if (stop.signal.aborted) return;
        setList(found);
        setFailed(null);
      } catch (error) {
        if (stop.signal.aborted) return;
        setFailed(error instanceof Error ? error.message : String(error));
      }
      busy = false;
      setScanning(false);
      timer = setTimeout(pass, again ? 0 : PAUSE_MS);
      again = false;
    };
    reloadRef.current = () => void pass();
    void pass();
    return () => {
      stop.abort();
      clearTimeout(timer);
      reloadRef.current = null;
      setList([]);
      setScanning(false);
      setFailed(null);
    };
  }, [enabled, scan]);
  const reload = useCallback(() => {
    reloadRef.current?.();
  }, []);
  return { list, scanning, failed, reload };
}
