import { render } from 'ink';
import type { MachineConfig } from '../../types.ts';
import { log, setStderrLogging } from '../../util/log.ts';
import {
  installCrashTrail,
  installExitOnTerminalDeath,
  restoreTerminalModes,
} from '../lifecycle.ts';
import { createNativeClientTransport } from './clientTransport.ts';
import { NativeClientApp } from './NativeClientApp.tsx';
import {
  DEFAULT_TERMINAL_CLIENT_CONFIG,
  type DetailMode,
  type ManagedPeerTarget,
  type NativeClientTransport,
  type TerminalClientConfig,
  type TerminalClientRemoteOrigin,
} from './types.ts';

export interface RunNativeClientOptions {
  readonly m: MachineConfig;
  readonly target: ManagedPeerTarget;
  readonly isRemote?: boolean;
  readonly autoWake?: boolean;
  readonly detail?: DetailMode;
  readonly showReasoning?: boolean;
  readonly remoteOrigin?: TerminalClientRemoteOrigin | null;
  readonly transport?: NativeClientTransport;
}

function resolveClientConfig(options: RunNativeClientOptions): TerminalClientConfig {
  const fromMachine = options.m.terminalClient;
  return {
    autoWake:
      options.autoWake ?? fromMachine.autoWake ?? DEFAULT_TERMINAL_CLIENT_CONFIG.autoWake,
    detail: options.detail ?? fromMachine.detail ?? DEFAULT_TERMINAL_CLIENT_CONFIG.detail,
    showReasoning:
      options.showReasoning ??
      fromMachine.showReasoning ??
      DEFAULT_TERMINAL_CLIENT_CONFIG.showReasoning,
    remoteOrigin:
      options.remoteOrigin !== undefined
        ? options.remoteOrigin
        : (fromMachine.remoteOrigin ?? DEFAULT_TERMINAL_CLIENT_CONFIG.remoteOrigin),
  };
}

/**
 * Mount the interactive Ink 8 terminal client against a managed native session.
 * Detaching (Ctrl+D, double Ctrl+C, or `/detach`) closes only this client and leaves the
 * supervised background session running undisturbed.
 */
export async function runNativeClient(options: RunNativeClientOptions): Promise<number> {
  setStderrLogging(false);
  const config = resolveClientConfig(options);
  const isRemote = options.isRemote ?? options.target.machine !== options.m.rcPrefix;
  const transport =
    options.transport ??
    createNativeClientTransport({
      m: options.m,
      target: options.target,
      isRemote,
      remoteOrigin: config.remoteOrigin,
    });

  let app: ReturnType<typeof render> | undefined;
  const releaseCrash = installCrashTrail({ clearAltScreen: true });
  const releaseDeath = installExitOnTerminalDeath(
    () => {
      void transport.close().catch(() => undefined);
    },
    { clearAltScreen: true },
  );

  log.info({
    msg: 'native client start',
    target: `${options.target.machine}:${options.target.session}`,
    agent: options.target.agent,
    isRemote,
    detail: config.detail,
  });

  try {
    await new Promise<void>((resolve) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      app = render(
        <NativeClientApp transport={transport} config={config} onDetach={done} />,
        {
          exitOnCtrlC: false,
          kittyKeyboard: { mode: 'auto' },
          alternateScreen: true,
        },
      );
      void app.waitUntilExit().then(done);
    });
    app?.unmount();
    await app?.waitUntilExit();
    return 0;
  } catch (err) {
    log.error({
      msg: 'native client error',
      err: String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    process.stderr.write(
      `stitchmux: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  } finally {
    releaseDeath();
    releaseCrash();
    try {
      await transport.close();
    } catch {
      /* best effort */
    }
    restoreTerminalModes({ clearAltScreen: true });
  }
}
