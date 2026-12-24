import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createDefaultLaunchdHostAdapter,
  installAndStartSystemdUnit,
  type LaunchdHostAdapter,
  reloadLaunchdJob,
} from 'stitchkit/service-host';
import { DATA_DIR } from '../config/paths.ts';
import { processEnv } from '../env.ts';
import type { MachineConfig } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { bootArgv, IS_DEV } from '../util/env.ts';
import { HOME, PLATFORM, UID } from '../util/home.ts';
import { log } from '../util/log.ts';
import { type RunResult, run } from '../util/spawn.ts';
import {
  ensureMacosAppBundle,
  type MacosBundleInstallResult,
  verifyMacosBundle,
} from './macos/bundle.ts';
import { MACOS_STALE_TMUX_LAUNCHER_ACTION } from './macos/doctor.ts';
import {
  MACOS_DEFAULT_BUNDLE_ID,
  macosAppPath,
  macosLauncherPath,
} from './macos/launcherSource.ts';
import {
  inspectLaunchdJob,
  type LaunchAgentPlistSettings,
  type LaunchdJobInfo,
  launchdJobMatchesPlist,
  launchdPlistPath,
  managedTmuxPlistPath,
  readLaunchAgentPlist,
  readPlistProgramArguments,
  type SpawnRunner,
  tmuxBootLabel,
  tmuxServerPid,
  usesManagedTmuxAgent,
  waitForManagedTmuxReady,
} from './macos/tmuxAgent.ts';
import { ownsInstallation } from './ownership.ts';
import {
  type BootContext,
  renderLaunchdPlist,
  renderLaunchdTmuxPlist,
  renderSystemdUnit,
  type TmuxBootContext,
} from './render.ts';
import { reachSystemd, systemctl, systemdScope, systemdUnitPath } from './systemd.ts';

const isMac = PLATFORM === 'darwin';

function pathEnv(m: MachineConfig): string {
  const dirs = [
    dirname(process.execPath), // the bun binary's dir (e.g. ~/.bun/bin) — so the daemon's restricted
    // launchd/systemd PATH can still find `bun` for any bare-name spawn. Defense-in-depth alongside
    // spawning bun by absolute path in code; without it, auto-update preflight failed silently.
    ...(m.claudeBin ? [dirname(m.claudeBin)] : []),
    ...(m.tmuxBin ? [dirname(m.tmuxBin)] : []),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  if (isMac) dirs.unshift('/opt/homebrew/bin');
  return [...new Set(dirs)].join(':');
}

function context(
  m: MachineConfig,
  macosLauncher?: string,
  macosAppBundleId?: string,
): BootContext {
  return {
    selfArgv: bootArgv(),
    label: m.bootLabel,
    home: HOME,
    configPath: processEnv.STITCHMUX_CONFIG ?? `${HOME}/.config/stitchmux/machine.json`,
    pathEnv: pathEnv(m),
    logDir: isMac ? `${HOME}/Library/Logs` : '/var/log',
    ...(macosLauncher ? { macosLauncher } : {}),
    ...(macosLauncher && macosAppBundleId ? { macosAppBundleId } : {}),
  };
}

function tmuxContext(
  m: MachineConfig,
  macosLauncher: string,
  macosAppBundleId?: string,
): TmuxBootContext {
  if (!m.tmuxBin) throw new Error('tmux binary is not configured (tmux-not-configured)');
  return {
    label: tmuxBootLabel(m),
    tmuxBin: m.tmuxBin,
    ...(m.tmuxSocket ? { tmuxSocket: m.tmuxSocket } : {}),
    home: HOME,
    configPath: processEnv.STITCHMUX_CONFIG ?? `${HOME}/.config/stitchmux/machine.json`,
    pathEnv: pathEnv(m),
    logDir: `${HOME}/Library/Logs`,
    macosLauncher,
    ...(macosAppBundleId ? { macosAppBundleId } : {}),
  };
}

/** Enable the job, then replace its plist and verify it under a stable PID. */
export async function applyLaunchAgent(
  label: string,
  plistPath: string,
  content: string,
  expectedProgram: string,
  adapter: LaunchdHostAdapter = createDefaultLaunchdHostAdapter(),
) {
  const result = await adapter.runCommand('/bin/launchctl', [
    'enable',
    `gui/${UID}/${label}`,
  ]);
  if (result.exitCode !== 0) throw new Error(`Cannot enable ${label}: ${result.stderr}`);
  await reloadLaunchdJob({
    label,
    uid: UID,
    plistPath,
    content,
    expectedProgram,
    adapter,
  });
}

/** What converging the managed tmux LaunchAgent touches — injected so a test drives every branch
 * without launchd, tmux or the operator's LaunchAgents directory. */
export interface ManagedTmuxIo {
  readonly platform: NodeJS.Platform;
  readonly inspectJob: (label: string) => Promise<LaunchdJobInfo>;
  readonly readPlistSettings: (
    plistPath: string,
  ) => Promise<LaunchAgentPlistSettings | null>;
  readonly readFile: (path: string) => string | null;
  readonly write: (path: string, content: string) => Promise<void>;
  readonly applyAgent: (
    label: string,
    plistPath: string,
    content: string,
    expectedProgram: string,
  ) => Promise<void>;
  readonly launchctl: (args: string[]) => Promise<RunResult>;
  readonly waitReady: (m: MachineConfig) => Promise<{ readonly pid: number } | null>;
  readonly serverPid: (m: MachineConfig) => Promise<number | null>;
  readonly log: (line: string) => void;
}

const managedTmuxIo: ManagedTmuxIo = {
  platform: PLATFORM,
  inspectJob: (label) => inspectLaunchdJob(label),
  readPlistSettings: (plistPath) => readLaunchAgentPlist(plistPath),
  readFile: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  write: async (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    await atomicWrite(path, content);
  },
  applyAgent: async (label, plistPath, content, expectedProgram) => {
    mkdirSync(dirname(plistPath), { recursive: true });
    await applyLaunchAgent(label, plistPath, content, expectedProgram);
  },
  launchctl: (args) => run(['launchctl', ...args]),
  waitReady: (m) => waitForManagedTmuxReady(m),
  serverPid: (m) => tmuxServerPid(m),
  log: (line) => console.log(line),
};

/**
 * Bring the managed tmux LaunchAgent to the rendered definition without taking live sessions down,
 * unless `restartTmux` asks for exactly that.
 */
export async function convergeManagedTmuxAgent(
  m: MachineConfig,
  app: Pick<MacosBundleInstallResult, 'launcherPath' | 'bundleId' | 'state'>,
  options: { restartTmux?: boolean },
  io: ManagedTmuxIo = managedTmuxIo,
): Promise<void> {
  if (!usesManagedTmuxAgent(m, io.platform)) {
    if (options.restartTmux)
      io.log(
        '--restart-tmux: this instance has no managed tmux LaunchAgent; nothing restarted',
      );
    return;
  }
  const domain = `gui/${UID}`;
  const tmuxLabel = tmuxBootLabel(m);
  const tmuxPlist = managedTmuxPlistPath(m);
  const renderedTmux = renderLaunchdTmuxPlist(
    tmuxContext(m, app.launcherPath, app.bundleId),
  );
  const previousTmux = io.readFile(tmuxPlist);
  const tmuxJob = await io.inspectJob(tmuxLabel);
  if (tmuxJob.running && options.restartTmux) {
    // The planned restart: every session's tmux pane goes down with the server and the daemon
    // heals them back. It is the only way the launcher picks up a reinstalled bundle, and with
    // it the macOS privacy grants that belong to stitchmux.app. `kickstart -k` alone reuses
    // launchd's cached definition, so a changed or drifted one is replaced instead.
    const settings = await io.readPlistSettings(tmuxPlist);
    const plistArgs = settings?.programArguments ?? null;
    const loadedIsCurrent =
      previousTmux === renderedTmux &&
      settings !== null &&
      plistArgs !== null &&
      launchdJobMatchesPlist(tmuxJob, plistArgs, settings.processType);
    if (!loadedIsCurrent) {
      await io.applyAgent(tmuxLabel, tmuxPlist, renderedTmux, app.launcherPath);
    } else {
      const kicked = await io.launchctl(['kickstart', '-k', `${domain}/${tmuxLabel}`]);
      // A refused kickstart leaves the old server up, and waiting for "a" tmux would find it and
      // report a restart that never happened.
      if (kicked.code !== 0)
        throw new Error(
          `cannot restart ${tmuxLabel}: ${kicked.stderr.trim() || `exit ${kicked.code}`}`,
        );
    }
    const ready = await io.waitReady(m);
    io.log(
      `restarted ${tmuxLabel} (tmux pid ${ready?.pid ?? 'ready'}); sessions come back through the daemon's heal`,
    );
    return;
  }
  if (tmuxJob.running) {
    if (previousTmux !== renderedTmux) {
      await io.write(tmuxPlist, renderedTmux);
      io.log(
        `updated ${tmuxPlist}; existing ${tmuxLabel} left running to preserve live sessions (takes effect on next planned tmux restart or reboot)`,
      );
    } else {
      io.log(
        `managed tmux LaunchAgent ${tmuxLabel} already running (pid ${tmuxJob.pid})`,
      );
    }
    if (app.state === 'installed') {
      io.log(
        `${tmuxLabel} still runs the previous stitchmux.app launcher: macOS privacy grants for stitchmux.app do not reach sessions until '${MACOS_STALE_TMUX_LAUNCHER_ACTION}' (restarts every session)`,
      );
    }
    return;
  }
  const existingServerPid = await io.serverPid(m);
  if (existingServerPid !== null) {
    if (previousTmux !== renderedTmux) await io.write(tmuxPlist, renderedTmux);
    // Do not kill an active unmanaged tmux server holding live sessions.
    await io.launchctl(['enable', `${domain}/${tmuxLabel}`]);
    io.log(
      `wrote ${tmuxPlist} and enabled ${tmuxLabel}; existing unmanaged tmux server (pid ${existingServerPid}) left running — it will cut over to ${tmuxLabel} after a planned tmux restart or reboot`,
    );
    return;
  }
  await io.applyAgent(tmuxLabel, tmuxPlist, renderedTmux, app.launcherPath);
  const ready = await io.waitReady(m);
  io.log(
    `wrote ${tmuxPlist} and bootstrapped launchd ${tmuxLabel} (tmux pid ${ready?.pid ?? 'ready'})`,
  );
}

export async function installBoot(
  m: MachineConfig,
  options: { force?: boolean; restartTmux?: boolean } = {},
): Promise<void> {
  if (isMac) {
    const app = await ensureMacosAppBundle({
      ...(options.force ? { force: true } : {}),
      ...(m.macosBundleId ? { bundleId: m.macosBundleId } : {}),
    });
    console.log(
      `macOS bundle ${app.state}: ${app.appPath} (${app.bundleId}, ${app.authority ?? 'signed for this Mac alone'})`,
    );

    await convergeManagedTmuxAgent(m, app, options);

    const ctx = context(m, app.launcherPath, app.bundleId);
    const plist = launchdPlistPath(m.bootLabel);
    mkdirSync(dirname(plist), { recursive: true });
    await applyLaunchAgent(m.bootLabel, plist, renderLaunchdPlist(ctx), app.launcherPath);
    console.log(`wrote ${plist} and bootstrapped launchd ${m.bootLabel}`);
  } else {
    const scope = systemdScope();
    await reachSystemd(scope);
    const unit = systemdUnitPath(m.bootLabel, scope);
    mkdirSync(dirname(unit), { recursive: true });
    await installAndStartSystemdUnit({
      scope,
      unitName: m.bootLabel,
      unitPath: unit,
      content: renderSystemdUnit(context(m), scope),
    });
    console.log(`wrote ${unit} and enabled systemd ${m.bootLabel}`);
  }
}

/**
 * Should the installed boot unit be rewritten? Two rules, and each is a decision someone could
 * reasonably get backwards, so they are named here rather than left inside the I/O.
 *
 * `null` means no unit is installed on this machine — and that is NOT an invitation to write one.
 * Installing is a deliberate act; a daemon that quietly creates a boot unit nobody asked for is
 * worse than one that leaves an uninstalled machine alone.
 *
 * Identical content means nothing to do: no write, no reload, nothing logged. Convergence runs on
 * every daemon start, so the unchanged case is the common one and it must cost nothing.
 */
export function bootUnitNeedsWrite(current: string | null, rendered: string): boolean {
  return current !== null && current !== rendered;
}

function installedMacosBundle(): { launcherPath: string; bundleId: string } | undefined {
  const launcherPath = macosLauncherPath(HOME);
  if (!existsSync(launcherPath)) return undefined;
  const verified = verifyMacosBundle(macosAppPath(HOME));
  if (!verified.ok) return undefined;
  return { launcherPath, bundleId: verified.bundleId ?? MACOS_DEFAULT_BUNDLE_ID };
}

export async function convergeBootUnit(m: MachineConfig): Promise<boolean> {
  const macosBundle = isMac ? installedMacosBundle() : undefined;
  if (isMac && macosBundle === undefined) {
    log.warn({
      msg: "stitchmux.app is not installed or failed codesign verification — run 'stitchmux install' to enable signed bundle launch",
      appPath: macosAppPath(HOME),
    });
  }
  const ctx = context(m, macosBundle?.launcherPath, macosBundle?.bundleId);
  const path = isMac ? launchdPlistPath(m.bootLabel) : systemdUnitPath(m.bootLabel);
  const rendered = isMac
    ? renderLaunchdPlist(ctx)
    : renderSystemdUnit(ctx, systemdScope());
  let current: string | null = null;
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    current = null;
  }
  let changed = false;
  if (bootUnitNeedsWrite(current, rendered)) {
    await atomicWrite(path, rendered);
    if (!isMac) await run(systemctl(['daemon-reload']));
    log.info({
      msg: isMac
        ? 'boot unit converged to this version (run bootout+bootstrap or stitchmux install to reload launchd definition)'
        : 'boot unit converged to this version',
      path,
    });
    changed = true;
  }
  if (isMac && macosBundle !== undefined && usesManagedTmuxAgent(m)) {
    const tmuxPlist = managedTmuxPlistPath(m);
    const renderedTmux = renderLaunchdTmuxPlist(
      tmuxContext(m, macosBundle.launcherPath, macosBundle.bundleId),
    );
    let currentTmux: string | null = null;
    try {
      currentTmux = readFileSync(tmuxPlist, 'utf8');
    } catch {
      currentTmux = null;
    }
    if (bootUnitNeedsWrite(currentTmux, renderedTmux)) {
      await atomicWrite(tmuxPlist, renderedTmux);
      log.info({
        msg: 'managed tmux LaunchAgent plist converged to this version',
        path: tmuxPlist,
      });
      changed = true;
    }
  }
  return changed;
}

export async function uninstallBoot(m: MachineConfig): Promise<void> {
  if (isMac) {
    await run(['launchctl', 'bootout', `gui/${UID}/${m.bootLabel}`]);
    const plist = launchdPlistPath(m.bootLabel);
    if (existsSync(plist)) unlinkSync(plist);
    if (usesManagedTmuxAgent(m)) {
      const tmuxLabel = tmuxBootLabel(m);
      const tmuxPlist = managedTmuxPlistPath(m);
      if (existsSync(tmuxPlist)) {
        await run(['launchctl', 'bootout', `gui/${UID}/${tmuxLabel}`]);
        unlinkSync(tmuxPlist);
      }
    }
  } else {
    await run(systemctl(['disable', '--now', m.bootLabel]));
    const unit = systemdUnitPath(m.bootLabel);
    if (existsSync(unit)) {
      unlinkSync(unit);
      await run(systemctl(['daemon-reload']));
    }
  }
  console.log(`uninstalled boot unit ${m.bootLabel}`);
}

/**
 * Bounce the daemon in place — sessions outlive it, so this never drops a conversation.
 *
 * On macOS, converges the installed plist when this process owns the installation, and performs
 * `bootout` + `bootstrap` whenever the plist changed (for example, adding
 * `AssociatedBundleIdentifiers`) or differs from launchd's loaded job definition (`kickstart -k`
 * alone reuses launchd's cached definition).
 */
export async function restartBoot(
  m: MachineConfig,
  options: {
    runCmd?: SpawnRunner;
    sleep?: (ms: number) => Promise<void>;
    apply?: (
      label: string,
      plistPath: string,
      content: string,
      expectedProgram: string,
    ) => Promise<void>;
    converge?: (machine: MachineConfig) => Promise<boolean>;
    ownsInstall?: boolean;
    home?: string;
    uid?: number;
    platform?: NodeJS.Platform;
  } = {},
): Promise<void> {
  const runCmd = options.runCmd ?? run;
  const apply = options.apply ?? applyLaunchAgent;
  const platform = options.platform ?? PLATFORM;
  const home = options.home ?? HOME;
  const uid = options.uid ?? UID;
  if (platform === 'darwin') {
    const domain = `gui/${uid}`;
    const plist = launchdPlistPath(m.bootLabel, home);
    const shouldConverge =
      options.ownsInstall ?? ownsInstallation(DATA_DIR, IS_DEV, m.pluginMode);
    const converged = shouldConverge
      ? await (options.converge ?? convergeBootUnit)(m)
      : false;
    const [job, plistArgs, plistSettings] = await Promise.all([
      inspectLaunchdJob(m.bootLabel, uid, runCmd),
      readPlistProgramArguments(plist, runCmd),
      readLaunchAgentPlist(plist, runCmd),
    ]);
    const effectiveArgs = plistArgs ?? plistSettings?.programArguments ?? null;
    const expectedProcessType =
      plistSettings !== null ? plistSettings.processType : undefined;
    if (
      effectiveArgs !== null &&
      (converged || !launchdJobMatchesPlist(job, effectiveArgs, expectedProcessType))
    ) {
      const program = effectiveArgs[0];
      if (!program) throw new Error('Daemon plist has no executable');
      await apply(m.bootLabel, plist, readFileSync(plist, 'utf8'), program);
      return;
    }
    await runCmd(['launchctl', 'kickstart', '-k', `${domain}/${m.bootLabel}`]);
  } else {
    await runCmd(systemctl(['restart', m.bootLabel]));
  }
}
