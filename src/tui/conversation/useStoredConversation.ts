import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type LocalSource, localSource } from '../../context/conversationSource.ts';
import type { History } from '../../conversation/history.ts';
import { ConversationReader } from '../../conversation/reader.ts';
import type { MachineConfig, Session } from '../../types.ts';

/** How long the cursor rests on a session before its conversation is read: the arrow keys pass over
 *  dozens on the way to one. */
const SETTLE_MS = 80;
/** The watch carries the news; this carries what the watch missed. */
const BACKSTOP_MS = 4_000;
/** Conversations kept while the cursor is elsewhere, so that going back shows them at once. */
const KEPT = 6;

export interface StoredConversation {
  /** Null until it has been read. */
  readonly history: History | null;
  /** Why there is nothing to read. */
  readonly reason: string | null;
  readonly older: (budgetMs: number, signal: AbortSignal) => Promise<void>;
}

interface Open {
  readonly key: string;
  readonly source: LocalSource;
  readonly reader: ConversationReader;
}

/** The registry row is a new object on every poll; this is what decides which file is read. */
const identityOf = (session: Session): string =>
  JSON.stringify([
    session.agent,
    session.name,
    session.uuid,
    session.nativeSession?.id,
    session.dir,
    session.profile,
  ]);

/**
 * The conversation of the session under the cursor, kept up to date while it is on screen.
 *
 * A stored file is read again only when its stamp has moved: an idle session costs one `stat` every
 * few seconds and no parsing. A runtime without a file has no stamp, so `activity` — anything that
 * differs when the session has done something — stands in for it.
 */
export function useStoredConversation(
  m: MachineConfig,
  session: Session | null,
  activity: string,
): StoredConversation {
  const key = session === null ? null : identityOf(session);
  const kept = useRef(new Map<string, Open>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the session's identity; the object is new on every poll.
  const open = useMemo((): Open | null => {
    if (key === null || session === null) return null;
    const source = localSource(m, session);
    const known = kept.current.get(key);
    kept.current.delete(key);
    const opened = known ?? { key, source, reader: new ConversationReader(source) };
    kept.current.set(key, opened);
    const [oldest] = kept.current.keys();
    if (kept.current.size > KEPT && oldest !== undefined) kept.current.delete(oldest);
    return opened;
  }, [m, key]);

  const [shown, setShown] = useState<{
    open: Open;
    history: History | null;
    reason: string | null;
  }>();
  const stamp = useRef<string | null>(null);
  const refreshNow = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (open === null) return;
    const abort = new AbortController();
    let unwatch: (() => void) | null = null;
    const refresh = async (force: boolean): Promise<void> => {
      unwatch ??= open.source.watch(() => void refresh(false));
      const now = open.source.stamp();
      if (!force && now !== null && now === stamp.current) return;
      stamp.current = now;
      try {
        const history = await open.reader.refresh(abort.signal);
        if (!abort.signal.aborted) setShown({ open, history, reason: null });
      } catch (error) {
        if (abort.signal.aborted) return;
        const reason = error instanceof Error ? error.message : String(error);
        setShown((before) => ({
          open,
          // What has been read stays; a session with nothing to read says why.
          history: before?.open === open ? before.history : open.reader.history,
          reason,
        }));
      }
    };
    refreshNow.current = () => void refresh(false);
    const start = setTimeout(() => void refresh(true), SETTLE_MS);
    const backstop = setInterval(() => {
      if (open.source.stamp() !== null) void refresh(false);
    }, BACKSTOP_MS);
    return () => {
      abort.abort();
      clearTimeout(start);
      clearInterval(backstop);
      unwatch?.();
      refreshNow.current = null;
    };
  }, [open]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The activity is the trigger, not an input.
  useEffect(() => refreshNow.current?.(), [activity]);

  const older = useCallback(
    async (budgetMs: number, signal: AbortSignal): Promise<void> => {
      if (open === null) return;
      const history = await open.reader.older(signal, budgetMs);
      setShown({ open, history, reason: null });
    },
    [open],
  );

  const current = shown?.open === open ? shown : undefined;
  return {
    history: current?.history ?? open?.reader.history ?? null,
    reason: current?.reason ?? null,
    older,
  };
}
