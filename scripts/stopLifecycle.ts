import { constants } from 'node:os';

const PARENT_POLL_MS = 250;

type StopSignalName = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
const STOP_SIGNALS: readonly StopSignalName[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function signalExitCode(signal: string | null): number {
  if (signal !== null) {
    const number = Object.entries(constants.signals).find(
      ([name]) => name === signal,
    )?.[1];
    if (number !== undefined && number > 0) return 128 + number;
  }
  return 1;
}

export function exitCodeOf(exitCode: number | null, signal: string | null): number {
  return exitCode !== null ? exitCode : signalExitCode(signal);
}

export interface StopLifecycle {
  readonly signal: AbortSignal;
  readonly killSignal: AbortSignal;
  stopExitCode(): number | null;
  dispose(): void;
}

/** Ends a run by a signal, or by the end of the process that began it: once to stop, twice to kill. */
export function installStopLifecycle(what: string): StopLifecycle {
  const shutdown = new AbortController();
  const forceKill = new AbortController();
  let exitCode: number | null = null;
  const initialPpid = process.ppid;

  let parentWatcher: ReturnType<typeof setInterval> | undefined;

  const stop = (reason: string, code: number): void => {
    if (parentWatcher !== undefined) {
      clearInterval(parentWatcher);
      parentWatcher = undefined;
    }
    if (!shutdown.signal.aborted) {
      exitCode = code;
      shutdown.abort(new Error(reason));
      return;
    }
    if (!forceKill.signal.aborted) {
      forceKill.abort(new Error(`${reason} (forced)`));
    }
  };

  const listeners = new Map<StopSignalName, () => void>();
  for (const name of STOP_SIGNALS) {
    const onSignal = () => stop(`${what} stopped by ${name}`, signalExitCode(name));
    listeners.set(name, onSignal);
    process.on(name, onSignal);
  }

  parentWatcher =
    initialPpid > 1
      ? setInterval(() => {
          if (process.ppid !== initialPpid) {
            stop(`${what} parent exited`, signalExitCode('SIGTERM'));
          }
        }, PARENT_POLL_MS)
      : undefined;
  parentWatcher?.unref();

  return {
    signal: shutdown.signal,
    killSignal: forceKill.signal,
    stopExitCode: () => exitCode,
    dispose() {
      if (parentWatcher !== undefined) clearInterval(parentWatcher);
      for (const [name, listener] of listeners) process.off(name, listener);
      listeners.clear();
    },
  };
}
