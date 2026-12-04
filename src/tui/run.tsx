import { render } from 'ink';
import { managedPeer } from '../chat/identity.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { hasNativeRuntime, hasNoComposer } from '../runtime/modes.ts';
import { tmuxAttachRefusal } from '../session/host.ts';
import { usesDirectSessionHost } from '../session/hostKind.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import { wakeBeforeAttach } from '../session/sleep/operations.ts';
import { attachTmux, insideTmux } from '../tmux/attach.ts';
import { LOG_FILE, log, setStderrLogging } from '../util/log.ts';
import type { Intent } from './App.tsx';
import { App } from './App.tsx';
import { createSession, waitReady } from './actions.ts';
import {
  installCrashTrail,
  installExitOnTerminalDeath,
  restoreTerminalModes,
} from './lifecycle.ts';
import { runNativeClient } from './native/run.tsx';

export async function runTui(fullscreen: boolean): Promise<number> {
  setStderrLogging(false); // file-only — stderr would corrupt the Ink render
  installCrashTrail();
  installExitOnTerminalDeath();
  const m = loadMachineConfig();
  log.info({ msg: 'tui start', fullscreen, insideTmux: insideTmux(), logFile: LOG_FILE });
  for (;;) {
    let app: ReturnType<typeof render> | undefined;
    try {
      const intent = await new Promise<Intent>((resolve) => {
        app = render(<App m={m} initialFullscreen={fullscreen} onIntent={resolve} />);
        void app.waitUntilExit().then(() => resolve({ type: 'quit' }));
      });
      app?.unmount();
      // Wait for Ink to FINISH tearing down (raw-mode off, stdin listeners removed, alt-screen
      // restored) before we hand the terminal to tmux. unmount() only STARTS that teardown
      // asynchronously; waitUntilExit resolves once it's complete. Without this, `tmux attach`
      // spawns mid-teardown, Ink re-touches stdin under it, the client's socket handshake breaks
      // → "server exited unexpectedly" + exit 1 (intermittent, second try works). See attach race.
      await app?.waitUntilExit();
      log.info({
        msg: 'intent',
        type: intent.type,
        name: intent.type === 'quit' ? undefined : intent.name,
      });
      if (intent.type === 'quit') return 0;
      const created =
        intent.type === 'new'
          ? await createSession(m, intent.name, intent.dir, intent.agent)
          : undefined;
      if (created)
        log.info({ msg: 'created', name: created.name, dir: created.dir, uuid: created.uuid });
      restoreTerminalModes({ clearAltScreen: false });
      if (created) {
        if (usesDirectSessionHost(m, created)) {
          log.info({ msg: 'direct session created without tmux attach', name: created.name });
          continue;
        }
        const t0 = Date.now();
        await waitReady(m, created); // attach to a drawn agent, not a half-booted blank pane
        log.info({ msg: 'waitReady done', name: created.name, ms: Date.now() - t0 });
      } else if (intent.type === 'attach') {
        const existing = findSession(loadSessions(m), intent.name);
        if (existing !== undefined && hasNoComposer(existing) && hasNativeRuntime(existing)) {
          await runNativeClient({
            m,
            target: managedPeer(m.rcPrefix, existing),
            isRemote: false,
          });
          continue;
        }
        if (existing !== undefined) {
          const refusal = await tmuxAttachRefusal(m, existing);
          if (refusal !== null) {
            log.info({ msg: 'attach refused for direct session', name: existing.name, refusal });
            continue;
          }
        }
        const t0 = Date.now();
        if (
          existing !== undefined &&
          (await wakeBeforeAttach(m, existing, (line) => process.stderr.write(line)))
        )
          log.info({ msg: 'wake on attach done', name: existing.name, ms: Date.now() - t0 });
      }
      attachTmux(m, intent.name);
      if (insideTmux()) return 0; // switch-client doesn't block — no menu to come back to
    } catch (err) {
      app?.unmount();
      restoreTerminalModes({ clearAltScreen: false });
      log.error({
        msg: 'tui loop error',
        err: String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      process.stderr.write(`stitchmux: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }
}
