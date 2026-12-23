import { render } from 'ink';
import { managedPeer } from '../chat/identity.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { hasNativeRuntime, hasNoComposer } from '../runtime/modes.ts';
import { tmuxAttachRefusal } from '../session/host.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import { attachTmux, insideTmux } from '../tmux/attach.ts';
import type { MachineConfig } from '../types.ts';
import { LOG_FILE, log, setStderrLogging } from '../util/log.ts';
import type { Intent } from './App.tsx';
import { App } from './App.tsx';
import { type DashboardMemory, openMemory } from './dashboard/memory.ts';
import {
  installCrashTrail,
  installExitOnTerminalDeath,
  restoreTerminalModes,
} from './lifecycle.ts';
import { runNativeClient } from './native/run.tsx';

/** Show the dashboard until the reader asks for something that needs the terminal to itself. */
async function chooseIntent(m: MachineConfig, memory: DashboardMemory): Promise<Intent> {
  let app: ReturnType<typeof render> | undefined;
  try {
    const intent = await new Promise<Intent>((resolve, reject) => {
      app = render(<App m={m} memory={memory} onIntent={resolve} />, {
        alternateScreen: true,
        incrementalRendering: true,
      });
      app.waitUntilExit().then(() => resolve({ type: 'quit' }), reject);
    });
    app?.unmount();
    // Wait for Ink to FINISH tearing down (raw-mode off, stdin listeners removed, alt-screen
    // restored) before the terminal is handed to tmux. unmount() only STARTS that teardown;
    // waitUntilExit resolves once it's complete. Without this, `tmux attach` spawns mid-teardown,
    // Ink re-touches stdin under it, the client's socket handshake breaks → "server exited
    // unexpectedly" + exit 1 (intermittent, second try works). See attach race.
    await app?.waitUntilExit();
    return intent;
  } catch (error) {
    app?.unmount();
    restoreTerminalModes({ clearAltScreen: true });
    throw error;
  }
}

/** Give the terminal to a session. Answers with why it could not, or null when it was handed over. */
async function openSession(m: MachineConfig, name: string): Promise<string | null> {
  const session = findSession(loadSessions(m), name);
  if (session === undefined) return `${name} is not registered any more`;
  if (hasNoComposer(session) && hasNativeRuntime(session)) {
    await runNativeClient({
      m,
      target: managedPeer(m.rcPrefix, session),
      isRemote: false,
    });
    return null;
  }
  const refusal = await tmuxAttachRefusal(m, session);
  if (refusal !== null) return refusal;
  const code = attachTmux(m, name);
  return code === 0 ? null : `${name} did not open: tmux exited with ${code}`;
}

/**
 * Keep the alternate screen between two programs that each take and leave it.
 *
 * The dashboard, tmux and the native client all give the ordinary screen back when they end. Without
 * this every open and every return shows the shell underneath for a moment.
 */
const holdScreen = (): void => {
  process.stdout.write('\x1b[?1049h\x1b[H\x1b[2J');
};
const releaseScreen = (): void => {
  process.stdout.write('\x1b[?1049l');
};

export async function runTui(): Promise<number> {
  setStderrLogging(false); // file-only — stderr would corrupt the Ink render
  installCrashTrail({ clearAltScreen: true });
  installExitOnTerminalDeath(undefined, { clearAltScreen: true });
  const m = loadMachineConfig();
  log.info({ msg: 'tui start', insideTmux: insideTmux(), logFile: LOG_FILE });
  const memory = openMemory(m);
  for (;;) {
    let intent: Intent;
    try {
      intent = await chooseIntent(m, memory);
    } catch (err) {
      log.error({
        msg: 'tui failed',
        err: String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      process.stderr.write(
        `stitchmux: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
    log.info({
      msg: 'intent',
      type: intent.type,
      name: intent.type === 'quit' ? undefined : intent.name,
    });
    if (intent.type === 'quit') return 0;
    restoreTerminalModes({ clearAltScreen: false });
    holdScreen();
    // A session that would not open is news for the list, not the end of it.
    const problem = await openSession(m, intent.name).catch((err: unknown) => {
      log.error({ msg: 'open failed', name: intent.name, err: String(err) });
      return `${intent.name}: ${err instanceof Error ? err.message : String(err)}`;
    });
    if (problem !== null) memory.notice = { tone: 'bad', text: problem };
    else if (insideTmux()) {
      releaseScreen(); // switch-client doesn't block — no menu to come back to
      return 0;
    }
    holdScreen();
  }
}
