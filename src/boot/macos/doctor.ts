import { existsSync, statSync } from 'node:fs';
import type { MachineConfig } from '../../types.ts';
import { HOME, PLATFORM, UID } from '../../util/home.ts';
import { run } from '../../util/spawn.ts';
import {
  type MacosBundleVerification,
  resolveMacosBundleId,
  responsiblePidOf,
  verifyMacosBundle,
} from './bundle.ts';
import { macosAppPath, macosLauncherPath } from './launcherSource.ts';
import {
  associatedBundleIdsMatch,
  inspectLaunchdJob,
  launchdJobMatchesPlist,
  launchdPlistPath,
  launchdProcessTypeMatches,
  managedTmuxPlistPath,
  readLaunchAgentPlist,
  readPlistProgramArguments,
  type SpawnRunner,
  tmuxBootLabel,
  tmuxServerPid,
  usesManagedTmuxAgent,
} from './tmuxAgent.ts';

export const MACOS_STALE_TMUX_LAUNCHER_ACTION = 'stitchmux install --restart-tmux';

export function staleTmuxLauncherDetail(responsiblePid: number | null): string {
  return `launcher pid ${responsiblePid} still runs a replaced stitchmux.app build, so macOS privacy grants for stitchmux.app (Downloads, Full Disk Access) do not reach any session; run '${MACOS_STALE_TMUX_LAUNCHER_ACTION}' (restarts every session)`;
}

export interface MacosRuntimeDoctor {
  appBundle: {
    path: string;
    present: boolean;
    valid: boolean;
    bundleId: string | null;
    displayName: string | null;
    authority: string | null;
    error: string | null;
  };
  daemonAgent: {
    label: string;
    plistPath: string;
    plistPresent: boolean;
    associatedBundleIds: string[] | null;
    associatedBundleMatchesApp: boolean | null;
    processType: string | null;
    processTypeMatches: boolean | null;
    spawnType: string | null;
    loadedMatchesPlist: boolean | null;
  };
  tmuxAgent: {
    label: string;
    plistPath: string;
    plistPresent: boolean;
    state: 'active' | 'inactive' | 'unknown';
    pid: number | null;
    serverPid: number | null;
    responsiblePid: number | null;
    responsibleMatchesApp: boolean | null;
    /**
     * Whether the responsible launcher executes the launcher file installed now. `false` after the
     * bundle was reinstalled under a running tmux agent: the process keeps the replaced, unlinked
     * binary, and macOS privacy grants for `stitchmux.app` do not apply to it.
     */
    responsibleRunsInstalledLauncher: boolean | null;
    associatedBundleIds: string[] | null;
    associatedBundleMatchesApp: boolean | null;
    processType: string | null;
    processTypeMatches: boolean | null;
    spawnType: string | null;
    loadedMatchesPlist: boolean | null;
  } | null;
}

export interface MacosRuntimeDoctorOptions {
  home?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  runCmd?: SpawnRunner;
  verifyBundle?: (appPath: string) => MacosBundleVerification;
  findServerPid?: (m: MachineConfig) => Promise<number | null>;
  getResponsiblePid?: (pid: number) => number | null;
  /** Inode of the executable a running process maps (its `txt` file), or null when unreadable. */
  getExecutableInode?: (pid: number) => Promise<number | null>;
  /** Inode of the installed launcher file, or null when it is missing. */
  installedLauncherInode?: (launcherPath: string) => number | null;
}

/** The inode of the program image a running process executes, read from `lsof`'s `txt` entry. */
export async function executableInodeOf(
  pid: number,
  runCmd: SpawnRunner = run,
): Promise<number | null> {
  const listed = await runCmd(['lsof', '-a', '-p', String(pid), '-d', 'txt', '-Fi']);
  if (listed.code !== 0) return null;
  const line = listed.stdout.split('\n').find((entry) => entry.startsWith('i'));
  const inode = line ? Number.parseInt(line.slice(1), 10) : Number.NaN;
  return Number.isSafeInteger(inode) && inode > 0 ? inode : null;
}

function fileInode(path: string): number | null {
  try {
    return statSync(path).ino;
  } catch {
    return null;
  }
}

/** Collect macOS signed-bundle and LaunchAgent diagnostics; null on non-Darwin hosts. */
export async function macosRuntimeState(
  m: MachineConfig,
  options: MacosRuntimeDoctorOptions = {},
): Promise<MacosRuntimeDoctor | null> {
  const platform = options.platform ?? PLATFORM;
  if (platform !== 'darwin') return null;
  const home = options.home ?? HOME;
  const uid = options.uid ?? UID;
  const runCmd = options.runCmd ?? run;
  const verifyBundle = options.verifyBundle ?? verifyMacosBundle;
  const findServerPid =
    options.findServerPid ?? ((cfg: MachineConfig) => tmuxServerPid(cfg, runCmd));
  const getResponsiblePid = options.getResponsiblePid ?? responsiblePidOf;
  const getExecutableInode =
    options.getExecutableInode ?? ((pid: number) => executableInodeOf(pid, runCmd));
  const installedLauncherInode = options.installedLauncherInode ?? fileInode;

  const appPath = macosAppPath(home);
  const launcherPath = macosLauncherPath(home);
  const present = existsSync(appPath);
  const verified = present
    ? verifyBundle(appPath)
    : {
        ok: false,
        bundleId: null,
        displayName: null,
        authority: null,
        teamId: null,
        error: 'bundle missing',
      };
  const expectedBundleId = verified.bundleId ?? resolveMacosBundleId(m.macosBundleId);

  const daemonPlistPath = launchdPlistPath(m.bootLabel, home);
  const daemonPlistPresent = existsSync(daemonPlistPath);
  const [daemonJob, daemonSettings, daemonExtractedArgs] = daemonPlistPresent
    ? await Promise.all([
        inspectLaunchdJob(m.bootLabel, uid, runCmd),
        readLaunchAgentPlist(daemonPlistPath, runCmd),
        readPlistProgramArguments(daemonPlistPath, runCmd),
      ])
    : [null, null, null];
  const daemonArgs = daemonSettings?.programArguments ?? daemonExtractedArgs;
  const daemonAssoc = daemonSettings === null ? null : daemonSettings.associatedBundleIds;
  const daemonProcessType = daemonSettings?.processType ?? null;
  const daemonAgent: MacosRuntimeDoctor['daemonAgent'] = {
    label: m.bootLabel,
    plistPath: daemonPlistPath,
    plistPresent: daemonPlistPresent,
    associatedBundleIds: daemonAssoc,
    associatedBundleMatchesApp: daemonPlistPresent
      ? associatedBundleIdsMatch(daemonAssoc, expectedBundleId)
      : null,
    processType: daemonProcessType,
    processTypeMatches: daemonPlistPresent
      ? launchdProcessTypeMatches(daemonProcessType, daemonSettings !== null)
      : null,
    spawnType: daemonJob?.spawnType ?? null,
    loadedMatchesPlist:
      daemonPlistPresent && daemonJob?.loaded && daemonArgs !== null
        ? launchdJobMatchesPlist(
            daemonJob,
            daemonArgs,
            daemonSettings !== null ? daemonSettings.processType : undefined,
          )
        : null,
  };

  let tmuxAgent: MacosRuntimeDoctor['tmuxAgent'] = null;
  if (usesManagedTmuxAgent(m, platform)) {
    const label = tmuxBootLabel(m);
    const plistPath = managedTmuxPlistPath(m, home);
    const plistPresent = existsSync(plistPath);
    const [job, tmuxSettings, tmuxExtractedArgs] = await Promise.all([
      inspectLaunchdJob(label, uid, runCmd),
      plistPresent ? readLaunchAgentPlist(plistPath, runCmd) : Promise.resolve(null),
      plistPresent ? readPlistProgramArguments(plistPath, runCmd) : Promise.resolve(null),
    ]);
    const tmuxArgs = tmuxSettings?.programArguments ?? tmuxExtractedArgs;
    const tmuxAssoc = tmuxSettings === null ? null : tmuxSettings.associatedBundleIds;
    const tmuxProcessType = tmuxSettings?.processType ?? null;
    const serverPid = m.tmuxBin && existsSync(m.tmuxBin) ? await findServerPid(m) : null;
    const responsiblePid = serverPid !== null ? getResponsiblePid(serverPid) : null;
    let responsibleMatchesApp: boolean | null = null;
    let responsibleRunsInstalledLauncher: boolean | null = null;
    if (responsiblePid !== null) {
      const comm = await runCmd(['ps', '-o', 'comm=', '-p', String(responsiblePid)]);
      responsibleMatchesApp =
        comm.code === 0 ? comm.stdout.trim() === launcherPath : null;
      if (responsibleMatchesApp === true) {
        const running = await getExecutableInode(responsiblePid);
        const installed = installedLauncherInode(launcherPath);
        responsibleRunsInstalledLauncher =
          running !== null && installed !== null ? running === installed : null;
      }
    }
    tmuxAgent = {
      label,
      plistPath,
      plistPresent,
      state: job.running ? 'active' : 'inactive',
      pid: job.pid,
      serverPid,
      responsiblePid,
      responsibleMatchesApp,
      responsibleRunsInstalledLauncher,
      associatedBundleIds: tmuxAssoc,
      associatedBundleMatchesApp: plistPresent
        ? associatedBundleIdsMatch(tmuxAssoc, expectedBundleId)
        : null,
      processType: tmuxProcessType,
      processTypeMatches: plistPresent
        ? launchdProcessTypeMatches(tmuxProcessType, tmuxSettings !== null)
        : null,
      spawnType: job.spawnType,
      loadedMatchesPlist:
        plistPresent && job.loaded && tmuxArgs !== null
          ? launchdJobMatchesPlist(
              job,
              tmuxArgs,
              tmuxSettings !== null ? tmuxSettings.processType : undefined,
            )
          : null,
    };
  }

  return {
    appBundle: {
      path: appPath,
      present,
      valid: verified.ok,
      bundleId: verified.bundleId,
      displayName: verified.displayName,
      authority: verified.authority,
      error: verified.error,
    },
    daemonAgent,
    tmuxAgent,
  };
}
