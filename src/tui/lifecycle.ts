import { TERMINAL_MODES_RESET } from '../tmux/attach.ts';
import { log } from '../util/log.ts';
import { ignoreTerminalStops } from './terminalStops.ts';

export { TERMINAL_MODES_RESET } from '../tmux/attach.ts';
export { ignoreTerminalStops } from './terminalStops.ts';

/** Alternate-screen exit sequence; written ONLY when the active surface entered alt-screen. */
export const ALT_SCREEN_EXIT = '\x1b[?1049l';

export interface RestoreTerminalModesOptions {
  /** Emit `\x1b[?1049l` to leave alternate screen. Keep false/omitted for inline surfaces. */
  readonly clearAltScreen?: boolean;
  /** Optional stream target for deterministic tests; defaults to `process.stdout`. */
  readonly stream?: NodeJS.WritableStream;
}

/**
 * Restore terminal modes cleanly on exit or handoff. Never emits `\x1b[?1049l` unless
 * `clearAltScreen: true` is explicitly passed so inline mode never garbles primary scrollback.
 */
export function restoreTerminalModes(options: RestoreTerminalModesOptions = {}): void {
  const customStream = options.stream !== undefined;
  if (!customStream) {
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode?.(false);
      process.stdin.pause();
    } catch {
      /* best effort */
    }
  }
  const target = options.stream ?? process.stdout;
  const sequence =
    options.clearAltScreen === true
      ? `${TERMINAL_MODES_RESET}${ALT_SCREEN_EXIT}`
      : TERMINAL_MODES_RESET;
  try {
    target.write(sequence);
  } catch {
    /* best effort */
  }
}

let crashTrailInstalled = false;
let crashAltScreenDepth = 0;

function onFatalError(kind: string): (err: unknown) => void {
  return (err: unknown) => {
    log.error({
      msg: kind,
      err: String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    restoreTerminalModes({ clearAltScreen: crashAltScreenDepth > 0 });
  };
}

/**
 * Idempotent last-resort crash trail shared across `runTui` and `runNativeClient`.
 * Calling repeatedly across TUI transitions never duplicates process listeners.
 */
export function installCrashTrail(options: { readonly clearAltScreen?: boolean } = {}): () => void {
  if (options.clearAltScreen === true) crashAltScreenDepth += 1;
  if (!crashTrailInstalled) {
    crashTrailInstalled = true;
    process.on('uncaughtException', onFatalError('uncaughtException'));
    process.on('unhandledRejection', onFatalError('unhandledRejection'));
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (options.clearAltScreen === true) {
      crashAltScreenDepth = Math.max(0, crashAltScreenDepth - 1);
    }
  };
}

let terminalDeathInstalled = false;
let dying = false;
let deathAltScreenDepth = 0;
const exitCallbacks = new Set<() => void>();

function dieOnTerminalLoss(why: string, terminalAlive: boolean): void {
  if (dying) return;
  dying = true;
  ignoreTerminalStops();
  for (const cb of exitCallbacks) {
    try {
      cb();
    } catch {
      /* best effort */
    }
  }
  log.info({ msg: 'terminal died — exiting', why });
  if (terminalAlive) {
    restoreTerminalModes({ clearAltScreen: deathAltScreenDepth > 0 });
  }
  process.exit(0);
}

/**
 * Idempotent terminal-death exit guard shared across TUI modes. Ignores `SIGTTOU`/`SIGTTIN`
 * first so backgrounded exit hooks cannot be stopped by the kernel, runs registered `onExit`
 * hooks, restores terminal modes only on `SIGTERM` (never on dead-pty `SIGHUP`/EIO/EOF), and exits.
 */
export function installExitOnTerminalDeath(
  onExit?: () => void,
  options: { readonly clearAltScreen?: boolean } = {},
): () => void {
  if (onExit !== undefined) exitCallbacks.add(onExit);
  if (options.clearAltScreen === true) deathAltScreenDepth += 1;
  if (!terminalDeathInstalled) {
    terminalDeathInstalled = true;
    process.on('SIGHUP', () => dieOnTerminalLoss('SIGHUP', false));
    process.on('SIGTERM', () => dieOnTerminalLoss('SIGTERM', true));
    process.stdout.on('error', () => dieOnTerminalLoss('stdout error', false));
    process.stdin.on('error', () => dieOnTerminalLoss('stdin error', false));
    process.stdin.on('end', () => dieOnTerminalLoss('stdin end', false));
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (onExit !== undefined) exitCallbacks.delete(onExit);
    if (options.clearAltScreen === true) {
      deathAltScreenDepth = Math.max(0, deathAltScreenDepth - 1);
    }
  };
}
