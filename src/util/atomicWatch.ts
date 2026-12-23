import { basename } from 'node:path';
import { isAtomicStagingName } from 'stitchkit/files';
import { fileStamp } from './fileStamp.ts';

export type AtomicWatchKind = 'target' | 'staging' | 'ignore';

/**
 * Classify a directory `fs.watch` filename against watched target names and `stitchkit/files`
 * atomic staging names (`.stitchkit-<24hex>.tmp`).
 */
export function classifyAtomicWatchEvent(
  filename: string | Buffer | null,
  matchesTarget: (name: string) => boolean,
): AtomicWatchKind {
  if (filename === null) return 'target';
  const name = basename(String(filename));
  if (matchesTarget(name)) return 'target';
  if (isAtomicStagingName(name)) return 'staging';
  return 'ignore';
}

function safeStamp(path: string): string {
  try {
    return fileStamp(path, { follow: false });
  } catch {
    return 'unreadable';
  }
}

export interface AtomicWatchOptions {
  /**
   * Exact file paths whose stamps gate staging-triggered wakeups. When supplied, `.stitchkit-*.tmp`
   * events wake only if one of these paths changed stamp on disk, preventing churn from unrelated
   * atomic writes in shared directories.
   */
  watchedPaths?: readonly string[];
  /** Delay before the coalesced post-rename re-check runs after a staging event. Default 25 ms. */
  stagingFollowUpMs?: number;
}

export interface AtomicWatchController {
  handle: (kind: AtomicWatchKind) => void;
  clear: () => void;
}

/**
 * Coalesced directory-watch dispatcher that closes the pre-rename race on `.stitchkit-*.tmp`:
 * - `target` triggers `onWake()` immediately (cancelling any pending staging timer).
 * - `staging` checks immediately (when rename already landed before FSEvents delivered the batch)
 *   AND schedules a single coalesced post-rename re-check after `stagingFollowUpMs` so an event
 *   delivered at `open(O_CREAT)` still observes the renamed file even if the rename event is lost.
 */
export function createAtomicWatchController(
  onWake: () => void,
  opts: AtomicWatchOptions = {},
): AtomicWatchController {
  const delayMs = opts.stagingFollowUpMs ?? 25;
  const stamps =
    opts.watchedPaths === undefined
      ? null
      : new Map(opts.watchedPaths.map((path) => [path, safeStamp(path)]));
  let followUp: ReturnType<typeof setTimeout> | null = null;
  let stagingAgain = false;

  const stampsChanged = (): boolean => {
    if (stamps === null) return true;
    let changed = false;
    for (const [path, previous] of stamps) {
      const current = safeStamp(path);
      if (current !== previous) {
        stamps.set(path, current);
        changed = true;
      }
    }
    return changed;
  };

  const refreshStamps = (): void => {
    if (stamps === null) return;
    for (const path of stamps.keys()) {
      stamps.set(path, safeStamp(path));
    }
  };

  const clear = (): void => {
    stagingAgain = false;
    if (followUp !== null) {
      clearTimeout(followUp);
      followUp = null;
    }
  };

  const armFollowUp = (): void => {
    if (followUp !== null) return;
    followUp = setTimeout(() => {
      followUp = null;
      const rearm = stagingAgain;
      stagingAgain = false;
      if (stampsChanged()) {
        onWake();
      } else if (rearm) {
        armFollowUp();
      }
    }, delayMs);
    followUp.unref();
  };

  const handle = (kind: AtomicWatchKind): void => {
    if (kind === 'ignore') return;
    if (kind === 'target') {
      clear();
      refreshStamps();
      onWake();
      return;
    }
    if (stampsChanged()) onWake();
    if (followUp === null) {
      armFollowUp();
    } else {
      // Another staging write started while a prior follow-up timer was already pending: run one
      // trailing post-rename check if the current timer fires before the second rename lands.
      stagingAgain = true;
    }
  };

  return { handle, clear };
}
