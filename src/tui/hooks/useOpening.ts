import { useCallback, useEffect, useRef } from 'react';
import { log } from '../../util/log.ts';
import type { Outcome } from '../actions.ts';
import type { Notice } from '../dashboard/prompt.ts';

/** Where the reader is: a session opens on its own only while this has not changed. */
export interface ReaderPlace {
  readonly rowKey: string | null;
  readonly browsing: boolean;
}

interface Opening {
  readonly name: string;
  readonly from: string | null;
}

/**
 * Opening a session that has to be brought up first.
 *
 * The list stays on screen for the seconds that takes, and stays usable. The terminal is handed over
 * only to somebody still waiting for it: a reader who has moved on, or pressed Esc, is told that the
 * session is up and is not thrown into it in the middle of something else.
 */
export function useOpening(options: {
  place: ReaderPlace;
  onOpen: (name: string) => void;
  say: (notice: Notice) => void;
  reload: () => void;
}) {
  const latest = useRef(options);
  latest.current = options;
  const current = useRef<Opening | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const open = useCallback(
    (name: string, doing: string, bringUp: () => Promise<Outcome>) => {
      if (current.current?.name === name) return;
      const opening: Opening = { name, from: latest.current.place.rowKey };
      current.current = opening;
      const startedAt = Date.now();
      latest.current.say({ tone: 'busy', text: `${doing} · esc stays here` });
      void bringUp()
        .catch(
          (error: unknown): Outcome => ({
            ok: false,
            text: error instanceof Error ? error.message : String(error),
          }),
        )
        .then(({ ok, text }) => {
          log.info({ msg: 'dashboard opening', name, ok, ms: Date.now() - startedAt });
          if (!mounted.current) return;
          const { place, say, onOpen, reload } = latest.current;
          const awaited = current.current === opening;
          if (awaited) current.current = null;
          if (ok && awaited && place.browsing && place.rowKey === opening.from)
            return onOpen(name);
          reload();
          say(
            ok
              ? { tone: 'good', text: `${name} is up: enter opens it` }
              : { tone: 'bad', text },
          );
        });
    },
    [],
  );

  /** Stay in the list. The session still comes up. False when nothing was being opened. */
  const cancel = useCallback((): boolean => {
    const opening = current.current;
    if (opening === null) return false;
    current.current = null;
    latest.current.say({ tone: 'busy', text: `${opening.name} is coming up` });
    return true;
  }, []);

  return { open, cancel };
}
