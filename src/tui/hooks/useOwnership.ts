import { useRef, useState } from 'react';
import { discoverOne } from '../../external/discover.ts';
import type { ExternalSession, MachineConfig } from '../../types.ts';
import { log } from '../../util/log.ts';
import {
  adoptExternal,
  forkAdoptExternal,
  type OwnershipResult,
  takeoverExternal,
} from '../actions.ts';

/**
 * Taking over a thread that runs outside stitchmux.
 *
 * A cold adopt only when nobody is driving the thread: a live writer would mean a SECOND resume and
 * a forked conversation, so the blocked case asks for an explicit fork or takeover instead. What is
 * on screen is a snapshot; every action resolves the thread afresh before it acts.
 */
export function useOwnership(
  m: MachineConfig,
  options: {
    /** The thread needs a decision: open the prompt, with the reason when an attempt failed. */
    readonly ask: (error: string | null) => void;
    /** It is ours now. */
    readonly done: (name: string) => void;
  },
) {
  const [snapshot, setSnapshot] = useState<ExternalSession | null>(null);
  const target = useRef<ExternalSession | null>(null);

  const fresh = (ext: ExternalSession | null): ExternalSession | null =>
    ext === null
      ? null
      : discoverOne(m, ext.provider, ext.threadId, {
          ...(ext.profile === undefined ? {} : { profile: ext.profile }),
        });

  const settle = (ext: ExternalSession, action: Promise<OwnershipResult>): void => {
    void action.then((result) => {
      if (result.ok) {
        options.done(result.name);
        return;
      }
      const again = fresh(ext) ?? ext;
      target.current = again;
      setSnapshot(again);
      options.ask(result.error);
    });
  };

  const adopt = (shown: ExternalSession): void => {
    const ext = fresh(shown);
    if (ext === null) return;
    const { attemptAdopt, fork, terminateAndAdopt, releaseAtSource } = ext.capabilities;
    if (attemptAdopt) {
      log.info({ msg: 'action adopt', uuid: ext.threadId });
      settle(ext, adoptExternal(m, ext));
    } else if (fork || terminateAndAdopt || releaseAtSource) {
      target.current = ext;
      setSnapshot(ext);
      options.ask(null);
    }
  };

  const choose = (choice: 'fork' | 'takeover'): void => {
    const ext = fresh(target.current);
    if (ext === null) return;
    const allowed =
      choice === 'fork' ? ext.capabilities.fork : ext.capabilities.terminateAndAdopt;
    if (!allowed) return;
    log.info({ msg: `adopt → ${choice}`, uuid: ext.threadId });
    settle(ext, choice === 'fork' ? forkAdoptExternal(m, ext) : takeoverExternal(m, ext));
  };

  return { snapshot, adopt, choose };
}
