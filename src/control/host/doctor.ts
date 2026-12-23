import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import {
  ANTIGRAVITY_MIN_VERSION,
  antigravityAuthPresent,
  antigravityAuthPresentAt,
  antigravityDataDir,
  readAntigravityVersion,
} from '../../agent/antigravity/preflight.ts';
import {
  classifyOpenCodeVersion,
  OPENCODE_MIN_VERSION,
  probeOpenCodeVersionAsync,
} from '../../agent/opencode/version.ts';
import {
  MACOS_STALE_TMUX_LAUNCHER_ACTION,
  type MacosRuntimeDoctor,
  type MacosRuntimeDoctorOptions,
  macosRuntimeState,
  staleTmuxLauncherDetail,
} from '../../boot/macos/doctor.ts';
import { machineConfigPath } from '../../config/location.ts';
import { processEnv } from '../../env.ts';
import type { MachineConfig } from '../../types.ts';
import { PLATFORM } from '../../util/home.ts';
import { run } from '../../util/spawn.ts';
import { compareSemver, VERSION } from '../../util/version.ts';
import {
  type HostBinaryCandidate,
  type HostDoctorResult,
  HostDoctorResultSchema,
  type HostMacosDoctor,
  type HostMode,
  type HostPathConflict,
  type HostProviderBinaryName,
  type HostProviderBinaryStatus,
  type HostUnconfiguredReason,
} from './schema.ts';

interface ProviderSpec {
  provider: HostProviderBinaryName;
  binaryName: string;
  minVersion: string | null;
  versionArgs: string[];
  configuredPath: (m: MachineConfig) => string | null;
}

const PROVIDERS: readonly ProviderSpec[] = [
  {
    provider: 'claude',
    binaryName: 'claude',
    minVersion: null,
    versionArgs: ['--version'],
    configuredPath: (m) => m.claudeBin ?? null,
  },
  {
    provider: 'codex',
    binaryName: 'codex',
    minVersion: null,
    versionArgs: ['--version'],
    configuredPath: (m) => m.codexBin ?? null,
  },
  {
    provider: 'antigravity',
    binaryName: 'agy',
    minVersion: ANTIGRAVITY_MIN_VERSION,
    versionArgs: ['--version'],
    configuredPath: (m) => m.antigravityBin ?? null,
  },
  {
    provider: 'opencode',
    binaryName: 'opencode',
    minVersion: OPENCODE_MIN_VERSION,
    versionArgs: ['--version'],
    configuredPath: (m) => m.opencodeBin ?? null,
  },
  {
    provider: 'tmux',
    binaryName: 'tmux',
    minVersion: null,
    versionArgs: ['-V'],
    configuredPath: (m) => m.tmuxBin ?? null,
  },
];

const VERSION_TIMEOUT_MS = 5_000;

function isExecutableFile(path: string): { exists: boolean; executable: boolean } {
  if (!existsSync(path)) return { exists: false, executable: false };
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return { exists: true, executable: false };
    accessSync(path, constants.X_OK);
    return { exists: true, executable: true };
  } catch {
    return { exists: true, executable: false };
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function parseVersionText(text: string): string | null {
  const match = text.trim().match(/(\d+\.\d+(?:\.\d+)?)/);
  return match?.[1] ?? null;
}

export async function probeProviderBinaryVersion(
  provider: HostProviderBinaryName,
  executable: string,
  signal?: AbortSignal,
): Promise<{ version: string | null; error: string | null }> {
  if (provider === 'antigravity') {
    const probed = await readAntigravityVersion(executable, VERSION_TIMEOUT_MS);
    return probed.ok
      ? { version: probed.version, error: null }
      : { version: null, error: `${probed.reason}: ${probed.detail}` };
  }
  if (provider === 'opencode') {
    const probed = await probeOpenCodeVersionAsync(
      executable,
      VERSION_TIMEOUT_MS,
      signal,
    );
    return probed.ok
      ? { version: probed.version, error: null }
      : { version: null, error: probed.message };
  }
  const spec = PROVIDERS.find((p) => p.provider === provider);
  const args = spec?.versionArgs ?? ['--version'];
  try {
    const res = await run([executable, ...args], {
      timeoutMs: VERSION_TIMEOUT_MS,
      signal,
    });
    if (res.timedOut) return { version: null, error: 'version check timed out' };
    if (res.code !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exited ${res.code}`;
      return { version: null, error: detail.slice(0, 160) };
    }
    const version = parseVersionText(`${res.stdout}\n${res.stderr}`);
    if (version === null) {
      return { version: null, error: 'could not parse version output' };
    }
    return { version, error: null };
  } catch (error) {
    return {
      version: null,
      error:
        error instanceof Error ? error.message.slice(0, 160) : 'failed to probe version',
    };
  }
}

function scanPathCandidates(
  binaryName: string,
  configuredPath: string | null,
  pathEnv: string,
): Array<{ path: string; resolvedPath: string }> {
  const found: Array<{ path: string; resolvedPath: string }> = [];
  const seenResolved = new Set<string>();
  const add = (candidate: string) => {
    const status = isExecutableFile(candidate);
    if (!status.exists || !status.executable) return;
    const resolvedPath = canonicalPath(candidate);
    if (seenResolved.has(resolvedPath)) return;
    seenResolved.add(resolvedPath);
    found.push({ path: candidate, resolvedPath });
  };
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    add(join(trimmed, binaryName));
  }
  if (configuredPath !== null) add(configuredPath);
  return found;
}

function detectHostMode(): HostMode {
  const env = processEnv.STITCHMUX_PLUGIN_MODE?.trim().toLowerCase();
  if (env === '1' || env === 'true' || env === 'yes') return 'plugin';
  if (process.argv.includes('--plugin-mode')) return 'plugin';
  return 'system';
}

export interface HostDoctorOptions {
  pathEnv?: string | undefined;
  mode?: HostMode | undefined;
  signal?: AbortSignal | undefined;
  macosOptions?: MacosRuntimeDoctorOptions | undefined;
}

function projectMacosDoctor(state: MacosRuntimeDoctor | null): HostMacosDoctor | null {
  if (state === null) return null;
  const ta = state.tmuxAgent;
  const stale = ta !== null && ta.responsibleRunsInstalledLauncher === false;
  return {
    appBundle: state.appBundle,
    tmuxAgent:
      ta === null
        ? null
        : {
            label: ta.label,
            plistPresent: ta.plistPresent,
            state: ta.state,
            pid: ta.pid,
            serverPid: ta.serverPid,
            responsiblePid: ta.responsiblePid,
            responsibleMatchesApp: ta.responsibleMatchesApp,
            responsibleRunsInstalledLauncher: ta.responsibleRunsInstalledLauncher,
            associatedBundleMatchesApp: ta.associatedBundleMatchesApp,
            processTypeMatches: ta.processTypeMatches,
            loadedMatchesPlist: ta.loadedMatchesPlist,
            staleLauncherAction: stale ? MACOS_STALE_TMUX_LAUNCHER_ACTION : null,
            staleLauncherDetail: stale
              ? staleTmuxLauncherDetail(ta.responsiblePid)
              : null,
          },
  };
}

/**
 * Local host environment diagnostic (`host.doctor`).
 * Reports daemon version, operating mode, provider binary health, `PATH` version conflicts, and
 * explicit `unconfiguredReasons` so GUI onboarding can guide repairs without a terminal.
 */
export async function runHostDoctor(
  m: MachineConfig,
  opts: HostDoctorOptions = {},
): Promise<HostDoctorResult> {
  const pathEnv = opts.pathEnv ?? processEnv.PATH ?? '';
  const mode = opts.mode ?? (m.pluginMode ? 'plugin' : detectHostMode());
  const macosPromise =
    mode === 'plugin'
      ? Promise.resolve(null)
      : Promise.resolve().then(() => {
          opts.signal?.throwIfAborted();
          return macosRuntimeState(m, {
            ...opts.macosOptions,
            runCmd:
              opts.macosOptions?.runCmd ??
              ((argv, runOpts) =>
                run(argv, {
                  timeoutMs: VERSION_TIMEOUT_MS,
                  signal: runOpts?.signal ?? opts.signal,
                })),
          });
        });

  const [inspected, macosState] = await Promise.all([
    Promise.all(
      PROVIDERS.map(async (spec) => {
        const configuredPath = spec.configuredPath(m);
        const fileStatus =
          configuredPath === null
            ? { exists: false, executable: false }
            : isExecutableFile(configuredPath);
        const rawCandidates = scanPathCandidates(
          spec.binaryName,
          configuredPath,
          pathEnv,
        );
        const candidates: HostBinaryCandidate[] = await Promise.all(
          rawCandidates.map(async (entry) => {
            const probe = await probeProviderBinaryVersion(
              spec.provider,
              entry.path,
              opts.signal,
            );
            return {
              path: entry.path,
              resolvedPath: entry.resolvedPath,
              version: probe.version,
              error: probe.error,
            };
          }),
        );

        let version: string | null = null;
        let error: string | null = null;
        if (configuredPath !== null && fileStatus.exists && fileStatus.executable) {
          const resolvedConfigured = canonicalPath(configuredPath);
          const matched = candidates.find((c) => c.resolvedPath === resolvedConfigured);
          if (matched !== undefined) {
            version = matched.version;
            error = matched.error;
          } else {
            const probe = await probeProviderBinaryVersion(
              spec.provider,
              configuredPath,
              opts.signal,
            );
            version = probe.version;
            error = probe.error;
          }
        }

        const openCodeCheck =
          spec.provider === 'opencode' && version !== null
            ? classifyOpenCodeVersion(version)
            : null;
        const supported =
          version === null
            ? null
            : openCodeCheck !== null
              ? openCodeCheck.ok
              : spec.minVersion === null
                ? true
                : compareSemver(version, spec.minVersion) >= 0;

        const status: HostProviderBinaryStatus = {
          provider: spec.provider,
          configuredPath,
          exists: fileStatus.exists,
          executable: fileStatus.executable,
          version,
          minVersion: spec.minVersion,
          supported,
          error,
          candidates,
        };

        const reasons: HostUnconfiguredReason[] = [];
        if (configuredPath === null) {
          reasons.push(
            candidates.length > 0
              ? {
                  provider: spec.provider,
                  code: 'binary-unconfigured',
                  reason: `${spec.provider} binary is not configured in machine.json (detected on PATH: ${candidates[0]?.path})`,
                }
              : {
                  provider: spec.provider,
                  code: 'binary-not-found',
                  reason: `${spec.provider} binary (${spec.binaryName}) is not configured and not found on PATH`,
                },
          );
        } else if (!fileStatus.exists) {
          reasons.push({
            provider: spec.provider,
            code: 'binary-missing',
            reason: `Configured ${spec.provider} binary does not exist: ${configuredPath}`,
          });
        } else if (!fileStatus.executable) {
          reasons.push({
            provider: spec.provider,
            code: 'binary-not-executable',
            reason: `Configured ${spec.provider} binary is not executable: ${configuredPath}`,
          });
        } else if (supported === false && spec.minVersion !== null) {
          reasons.push({
            provider: spec.provider,
            code: 'version-unsupported',
            reason:
              openCodeCheck !== null && !openCodeCheck.ok
                ? `${openCodeCheck.message} at ${configuredPath}`
                : `${spec.provider} requires ${spec.binaryName} ${spec.minVersion} or newer (found ${version} at ${configuredPath})`,
          });
        } else if (version === null && error !== null) {
          reasons.push({
            provider: spec.provider,
            code: 'version-probe-failed',
            reason: `${spec.provider} version probe failed: ${error}`,
          });
        } else if (spec.provider === 'antigravity') {
          const hasNamedAuth = Object.values(m.antigravityProfiles ?? {}).some((entry) =>
            antigravityAuthPresentAt(entry.dataDir),
          );
          if (!antigravityAuthPresent(m) && !hasNamedAuth) {
            reasons.push({
              provider: 'antigravity',
              code: 'auth-unavailable',
              reason: `Antigravity has no cached authentication state in ${antigravityDataDir(m)}`,
            });
          }
        } else if (spec.provider === 'codex') {
          const codexHome = m.codexHome;
          if (!codexHome || !existsSync(join(codexHome, 'auth.json'))) {
            reasons.push({
              provider: 'codex',
              code: 'auth-unavailable',
              reason: `Codex has no auth.json in ${codexHome ?? 'default home'}`,
            });
          }
        }

        let conflict: HostPathConflict | null = null;
        if (candidates.length >= 2) {
          const parsedVersions = new Set(
            candidates.map((c) => c.version).filter((v): v is string => v !== null),
          );
          const hasErrorMismatch =
            candidates.some((c) => c.version !== null) &&
            candidates.some((c) => c.version === null);
          if (parsedVersions.size > 1 || hasErrorMismatch) {
            const summary = candidates
              .map((c) => `${c.path} (${c.version ?? c.error ?? 'unknown'})`)
              .join(', ');
            conflict = {
              provider: spec.provider,
              binaryName: spec.binaryName,
              configuredPath,
              configuredVersion: version,
              candidates,
              detail: `Multiple ${spec.binaryName} versions detected on PATH/config: ${summary}`,
            };
          }
        }

        return { status, conflict, reasons };
      }),
    ),
    macosPromise,
  ]);

  return HostDoctorResultSchema.parse({
    version: VERSION,
    observedAt: new Date().toISOString(),
    machine: m.rcPrefix,
    mode,
    os: PLATFORM,
    configFile: machineConfigPath(),
    stateDir: m.stateDir,
    providers: inspected.map((item) => item.status),
    pathConflicts: inspected
      .map((item) => item.conflict)
      .filter((c): c is HostPathConflict => c !== null),
    unconfiguredReasons: inspected.flatMap((item) => item.reasons),
    macos: projectMacosDoctor(macosState),
  });
}
