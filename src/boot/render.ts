import {
  renderLaunchdPlist as renderServicePlist,
  renderSystemdServiceUnit,
  type SystemdScope,
} from 'stitchkit/service-host';
import {
  MACOS_DEFAULT_BUNDLE_ID,
  MACOS_LAUNCHD_PROCESS_TYPE,
} from './macos/launcherSource.ts';

// Pure boot-unit template builders — no I/O, fully unit-testable. Both render the
// SAME `<self> daemon` invocation; `selfArgv` comes from process.execPath (P1-6:
// never a hardcoded bun path), so compiled-binary and dev/bundle installs both work.

export type BootContext = {
  selfArgv: readonly string[]; // e.g. ["/usr/local/bin/stitchmux"] or ["/root/.bun/bin/bun","/opt/stitchmux/stitchmux.js"]
  label: string; // systemd: "stitchmux.service"; launchd: "com.stitchmux.daemon"
  home: string;
  configPath: string;
  pathEnv: string;
  logDir: string; // launchd stdout/stderr files live here
  /** macOS signed app-bundle launcher (`~/Applications/stitchmux.app/Contents/MacOS/stitchmux-launcher`).
   *  Prepended ONLY inside `renderLaunchdPlist`, never in `bootArgv()` or the PATH shim. */
  macosLauncher?: string;
  /** macOS `CFBundleIdentifier` of the signed app bundle for LaunchAgent `AssociatedBundleIdentifiers`.
   *  Emitted only when `macosLauncher` is set; defaults to `MACOS_DEFAULT_BUNDLE_ID`. */
  macosAppBundleId?: string;
};

export type TmuxBootContext = {
  label: string; // launchd: "com.stitchmux.tmux"
  tmuxBin: string;
  tmuxSocket?: string;
  home: string;
  configPath: string;
  pathEnv: string;
  logDir: string;
  macosLauncher: string;
  /** macOS `CFBundleIdentifier` of the signed app bundle for LaunchAgent `AssociatedBundleIdentifiers`.
   *  Defaults to `MACOS_DEFAULT_BUNDLE_ID`. */
  macosAppBundleId?: string;
};

export function renderSystemdUnit(ctx: BootContext, scope: SystemdScope): string {
  // Supervisor guarantees:
  // - `startLimitIntervalSec: 0` + `restart: 'always'` + `restartSec: 15`: systemd never gives up on
  //   the supervisor (a tripped start limit is terminal, and dependent units share the budget).
  // - `successExitStatus: [143]`: post-update bounce / `systemctl restart` exits 143 cleanly without
  //   marking the unit failed; paired with `restart: 'always'` so the bounce still restarts it.
  // - `killMode: 'process'` + `oomPolicy: 'continue'`: live tmux sessions and spawned agents outlive
  //   daemon restarts and survive an OOM kill of a child process in the unit's cgroup.
  return renderSystemdServiceUnit({
    description: 'stitchmux — persistent self-healing Claude Code tmux fleet',
    scope,
    // Only the systemd of the machine knows when the network is up, and whom to run a service as.
    ...(scope === 'system'
      ? {
          after: ['network-online.target'],
          wants: ['network-online.target'],
          user: 'root',
        }
      : {}),
    startLimitIntervalSec: 0,
    type: 'simple',
    environment: {
      HOME: ctx.home,
      STITCHMUX_CONFIG: ctx.configPath,
      PATH: ctx.pathEnv,
    },
    execStart: [...ctx.selfArgv, 'daemon'],
    restart: 'always',
    restartSec: 15,
    successExitStatus: [143],
    killMode: 'process',
    oomPolicy: 'continue',
    wantedBy: [scope === 'system' ? 'multi-user.target' : 'default.target'],
  });
}

function launchAgent(
  ctx: BootContext | TmuxBootContext,
  programArguments: string[],
  tmux: boolean,
): string {
  const associatedBundleId = ctx.macosLauncher
    ? (ctx.macosAppBundleId ?? MACOS_DEFAULT_BUNDLE_ID)
    : undefined;
  // launchd.plist(5): `Background` (PRI=4T) and even unspecified `Standard` (PRI=20) apply CPU
  // and I/O throttling on macOS. Both the supervisor daemon and managed `tmux` sessions serve live
  // interactive work and must run unthrottled (`Interactive`, PRI=31) so host load does not starve
  // the event loop, admission locks, shutdown drain, or supervised agent sessions.
  return renderServicePlist({
    label: ctx.label,
    ...(associatedBundleId !== undefined
      ? { associatedBundleIdentifiers: [associatedBundleId] }
      : {}),
    programArguments,
    environmentVariables: {
      HOME: ctx.home,
      STITCHMUX_CONFIG: ctx.configPath,
      PATH: ctx.pathEnv,
    },
    standardOutPath: `${ctx.logDir}/${ctx.label}.log`,
    standardErrorPath: `${ctx.logDir}/${ctx.label}.err`,
    processType: MACOS_LAUNCHD_PROCESS_TYPE,
    runAtLoad: true,
    keepAlive: tmux ? true : { successfulExit: false },
    ...(tmux ? { throttleInterval: 10 } : {}),
  });
}

export function renderLaunchdPlist(ctx: BootContext): string {
  return launchAgent(
    ctx,
    [...(ctx.macosLauncher ? [ctx.macosLauncher] : []), ...ctx.selfArgv, 'daemon'],
    false,
  );
}

/** Tmux has its own job and survives a restart of the daemon. */
export function renderLaunchdTmuxPlist(ctx: TmuxBootContext): string {
  return launchAgent(
    ctx,
    [
      ctx.macosLauncher,
      ctx.tmuxBin,
      '-u',
      ...(ctx.tmuxSocket ? ['-L', ctx.tmuxSocket] : []),
      '-D',
    ],
    true,
  );
}
