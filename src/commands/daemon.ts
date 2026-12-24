import { resolve } from 'node:path';
import { bindProcessSignals } from 'stitchkit/server';
import { ensureInstalledApp } from '../boot/installedApp.ts';
import { waitForManagedTmuxReady } from '../boot/macos/tmuxAgent.ts';
import { loadMachineConfig } from '../config/machine.ts';
import {
  APP_BUNDLE,
  BOOT_ATTEMPTS,
  CACHE_DIR,
  DATA_DIR,
  DEFAULT_CACHE_DIR,
  DEFAULT_CONFIG_PATH,
  DEFAULT_DATA_DIR,
  DEFAULT_STATE_DIR,
  STATE_DIR,
} from '../config/paths.ts';
import { listProfiles } from '../control/host/profileMigration.ts';
import { createDaemonApplication } from '../daemon/application.ts';
import { recordForcedStop } from '../daemon/lifecycle.ts';
import { processEnv } from '../env.ts';
import { bootGuardStart } from '../util/bootGuard.ts';
import { IS_DEV, runningBundlePath } from '../util/env.ts';
import { log, setLogLevel, setStderrLogging } from '../util/log.ts';

export interface DaemonOptions {
  pluginMode?: boolean;
}

export function parseDaemonArgs(args: readonly string[]): DaemonOptions {
  let pluginMode = false;
  for (const arg of args) {
    if (arg === '--plugin-mode') {
      pluginMode = true;
    } else {
      throw new Error(
        `Unknown daemon flag: ${arg} (usage: stitchmux daemon [--plugin-mode])`,
      );
    }
  }
  return { pluginMode };
}

/** Verify `--plugin-mode` cannot accidentally target any of the machine's default daemon roots. */
export function assertPluginIsolation(
  roots: {
    stateDir?: string;
    defaultStateDir?: string;
    envStateDir?: string | undefined;
    dataDir?: string;
    defaultDataDir?: string;
    envDataDir?: string | undefined;
    cacheDir?: string;
    defaultCacheDir?: string;
    envCacheDir?: string | undefined;
    envConfigPath?: string | undefined;
    defaultConfigPath?: string;
  } = {},
): void {
  const stateDir = roots.stateDir ?? STATE_DIR;
  const defaultStateDir = roots.defaultStateDir ?? DEFAULT_STATE_DIR;
  const envStateDir =
    'envStateDir' in roots ? roots.envStateDir : processEnv.STITCHMUX_STATE_DIR;
  const dataDir = roots.dataDir ?? DATA_DIR;
  const defaultDataDir = roots.defaultDataDir ?? DEFAULT_DATA_DIR;
  const envDataDir =
    'envDataDir' in roots ? roots.envDataDir : processEnv.STITCHMUX_DATA_DIR;
  const cacheDir = roots.cacheDir ?? CACHE_DIR;
  const defaultCacheDir = roots.defaultCacheDir ?? DEFAULT_CACHE_DIR;
  const envCacheDir =
    'envCacheDir' in roots ? roots.envCacheDir : processEnv.STITCHMUX_CACHE_DIR;
  const envConfigPath =
    'envConfigPath' in roots ? roots.envConfigPath : processEnv.STITCHMUX_CONFIG;
  const defaultConfigPath = roots.defaultConfigPath ?? DEFAULT_CONFIG_PATH;
  const checks: Array<[string, string | undefined, string, string]> = [
    ['STITCHMUX_STATE_DIR', envStateDir, stateDir, defaultStateDir],
    ['STITCHMUX_DATA_DIR', envDataDir, dataDir, defaultDataDir],
    ['STITCHMUX_CACHE_DIR', envCacheDir, cacheDir, defaultCacheDir],
    [
      'STITCHMUX_CONFIG',
      envConfigPath,
      envConfigPath ?? defaultConfigPath,
      defaultConfigPath,
    ],
  ];
  for (const [envName, envValue, effective, def] of checks) {
    if (!envValue || resolve(effective) === resolve(def)) {
      throw new Error(
        `--plugin-mode requires an isolated ${envName} distinct from the default user path`,
      );
    }
  }
}

function envPluginModeEnabled(): boolean {
  const raw = processEnv.STITCHMUX_PLUGIN_MODE?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** One managed daemon lifetime; tmux/provider processes deliberately outlive it. */
export async function cmdDaemon(args: readonly string[] = []): Promise<number> {
  const opts = parseDaemonArgs(args);
  setStderrLogging(true);
  const pluginActive = opts.pluginMode === true || envPluginModeEnabled();
  if (pluginActive) {
    assertPluginIsolation();
    // Intentional process boundary: `--plugin-mode` must propagate to `loadMachineConfig()`,
    // `ownsInstallation()`, and `tmux.ts` `instanceEnvArgs()` when spawning panes so the
    // embedded daemon never claims the default installation or emits non-plugin panes.
    processEnv.STITCHMUX_PLUGIN_MODE = '1';
  }
  const bundleTarget = pluginActive ? (runningBundlePath() ?? APP_BUNDLE) : APP_BUNDLE;
  if (!IS_DEV && bootGuardStart(BOOT_ATTEMPTS, bundleTarget) === 'revert') return 1;
  let m: ReturnType<typeof loadMachineConfig>;
  try {
    m = loadMachineConfig();
    if (m.pluginMode) assertPluginIsolation({ stateDir: m.stateDir });
    setLogLevel(m.logLevel);
    if (!IS_DEV) await ensureInstalledApp(m);
    m = await listProfiles(m);
    const managedTmux = await waitForManagedTmuxReady(m);
    if (managedTmux !== null) {
      log.info({
        msg: 'managed tmux server ready',
        pid: managedTmux.pid,
        waitedMs: managedTmux.waitedMs,
      });
    }
  } catch (error) {
    log.error({ msg: 'daemon initialization failed', err: String(error) });
    return 1;
  }
  const { application, lifecycle } = createDaemonApplication(m);
  let code = 143;
  const signals = bindProcessSignals(application, {
    onShutdown: (sig) => {
      code = signalExitCode(sig);
      log.info({ msg: 'daemon stopping', sig, code });
    },
    onError: (phase, error) =>
      log.error({ msg: 'daemon shutdown failed', phase, err: String(error) }),
    onEscalationBlocked: (sig) => process.exit(signalExitCode(sig)),
  });
  try {
    const state = await application.start();
    log.info({
      msg: 'stitchmux daemon up',
      rcPrefix: m.rcPrefix,
      interval: m.ensureInterval,
      lifecycle: state.lifecycle,
    });
    const result = await signals.promise;
    log.info({ msg: 'daemon stopped', result });
    // A forced drain may leave a non-cooperative operation. End only this daemon;
    // otherwise the boot unit could never start its replacement.
    if (result?.outcome === 'forced') {
      await recordForcedStop(lifecycle);
      process.exit(code);
    }
    return code;
  } catch (error) {
    log.error({ msg: 'daemon lifecycle failed', err: String(error) });
    await application.shutdown();
    return 1;
  } finally {
    signals.close();
  }
}

/** Nonzero death-by-signal lets the boot unit restore the daemon after a stray signal. */
export function signalExitCode(sig: NodeJS.Signals): number {
  return sig === 'SIGINT' ? 130 : 143;
}
