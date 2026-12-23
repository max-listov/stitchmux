import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  createProcessSandbox,
  type ProcessSandbox,
  type ProcessSandboxCommandSpec,
  type ProcessSandboxProbeOptions,
  type ProcessSandboxProbeResult,
  type ProcessSandboxSpec,
  probeProcessSandbox,
  SandboxError,
} from 'stitchkit/agent-runtime/sandbox';
import { envFilePath } from '../agent/launch/launchInputs.ts';
import { isReservedEnvKey, readEnvFile } from '../agent/launch/sessionEnv.ts';
import { CACHE_DIR, xdgRoot } from '../config/paths.ts';
import { refusals } from '../control/schema/refusals.ts';
import { controlSocket } from '../control/transport/socketPath.ts';
import { processEnv } from '../env.ts';
import type { MachineConfig, Session } from '../types.ts';
import { HOME } from '../util/home.ts';
import { readEnvOverlayKeysSafe } from './envOverlay.ts';
import type { SandboxPolicy, SandboxUnixSocket } from './sandboxSchema.ts';
import { privateRuntimeDirectory } from './store.ts';

/** StitchMux session identity variables safely passed into sandboxed provider children. */
const SESSION_IDENTITY_ENV_KEYS = [
  'STITCHMUX_SESSION',
  'STITCHMUX_ADDRESS',
  'STITCHMUX_CHAT_CREDENTIAL',
  'STITCHMUX_BOOTSTRAP_GENERATION',
  'STITCHMUX_RC_PREFIX',
] as const;

/**
 * Collect ONLY the explicitly declared environment variable names for a sandboxed session
 * (`session.envFile`, host launch recipe `requiredEnv`, per-session env overlay keys, and
 * StitchMux identity vars) — never ambient host `process.env` keys.
 */
export function declaredSessionEnvKeys(
  m: Pick<MachineConfig, 'stateDir' | 'launchRecipes'>,
  session: Pick<
    Session,
    | 'dir'
    | 'envFile'
    | 'launchRecipe'
    | 'name'
    | 'uuid'
    | 'registrationGeneration'
    | 'delegation'
  >,
): string[] {
  const keys = new Set<string>(SESSION_IDENTITY_ENV_KEYS);
  const declaredPath = envFilePath(session);
  if (declaredPath !== null) {
    for (const key of Object.keys(readEnvFile(declaredPath, {}))) {
      if (!isReservedEnvKey(key)) keys.add(key);
    }
  }
  const recipe =
    session.launchRecipe === undefined
      ? undefined
      : m.launchRecipes?.[session.launchRecipe.id];
  if (recipe !== undefined) {
    for (const key of recipe.environment) keys.add(key);
  }
  if (session.delegation === undefined) {
    for (const key of readEnvOverlayKeysSafe(m, session)) keys.add(key);
  }
  return [...keys];
}

/** Standard safe POSIX + provider runtime env keys passed through an OS process sandbox. */
const BASE_SANDBOX_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'TZ',
  'TMPDIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'OPENCODE_SERVER_USERNAME',
  'OPENCODE_SERVER_PASSWORD',
  'OPENCODE_CONFIG_CONTENT',
] as const;

const SYSTEM_PREFIXES = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'] as const;

function canonicalOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isUnderSystemPrefix(path: string): boolean {
  return SYSTEM_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

/**
 * Collect read-only directories needed to execute a binary installed outside system roots (such as
 * `~/.local/bin/agy`, `~/.bun/bin/bun`, or a versioned toolchain dir) without ever mounting `$HOME`.
 */
function executableReadOnlyRoots(executable: string | undefined): string[] {
  if (!executable) return [];
  const roots = new Set<string>();
  const resolvedHome = canonicalOrResolved(HOME);
  const forbiddenParents = new Set<string>([
    '/',
    resolvedHome,
    canonicalOrResolved(join(resolvedHome, '.local')),
    canonicalOrResolved(
      xdgRoot(processEnv.XDG_DATA_HOME, join(resolvedHome, '.local', 'share')),
    ),
    canonicalOrResolved(
      xdgRoot(processEnv.XDG_STATE_HOME, join(resolvedHome, '.local', 'state')),
    ),
    canonicalOrResolved(
      xdgRoot(processEnv.XDG_CONFIG_HOME, join(resolvedHome, '.config')),
    ),
    canonicalOrResolved(xdgRoot(processEnv.XDG_CACHE_HOME, join(resolvedHome, '.cache'))),
  ]);
  for (const candidate of [resolve(executable), canonicalOrResolved(executable)]) {
    if (isUnderSystemPrefix(candidate)) continue;
    const dir = dirname(candidate);
    if (dir === '/' || dir === resolvedHome) continue;
    // Include one parent up for self-contained `<tool-root>/bin/<exe>` layouts (e.g. `~/.bun/bin/bun`),
    // but never promote `~/.local/bin` to `~/.local` or any shared XDG base directory.
    const parent = dirname(dir);
    if (
      !forbiddenParents.has(parent) &&
      !isUnderSystemPrefix(parent) &&
      dir.endsWith('/bin')
    ) {
      roots.add(parent);
    } else {
      roots.add(dir);
    }
  }
  return [...roots];
}

function sandboxProbeOptionsFromMachine(
  m?: Pick<MachineConfig, 'bwrapBin' | 'sandboxExecBin'>,
  overrides: ProcessSandboxProbeOptions = {},
): ProcessSandboxProbeOptions {
  return {
    ...(m?.bwrapBin === undefined ? {} : { bwrapExecutable: m.bwrapBin }),
    ...(m?.sandboxExecBin === undefined
      ? {}
      : { sandboxExecExecutable: m.sandboxExecBin }),
    ...overrides,
  };
}

/** Throw typed `SANDBOX_UNAVAILABLE` when a host sandbox probe reported unavailability. */
export function assertSandboxProbeAvailable(
  verdict: ProcessSandboxProbeResult,
): Extract<ProcessSandboxProbeResult, { available: true }> {
  if (!verdict.available) {
    throw refusals.errors.SANDBOX_UNAVAILABLE({ message: verdict.reason });
  }
  return verdict;
}

/** Probe whether the host OS can establish a fail-closed process sandbox (`bwrap` / Seatbelt). */
export async function probeHostProcessSandbox(
  m?: Pick<MachineConfig, 'bwrapBin' | 'sandboxExecBin'>,
  overrides: ProcessSandboxProbeOptions = {},
): Promise<ProcessSandboxProbeResult> {
  return probeProcessSandbox(sandboxProbeOptionsFromMachine(m, overrides));
}

/** Fail closed with typed `SANDBOX_UNAVAILABLE` whenever the host OS cannot enforce isolation. */
export async function assertHostProcessSandboxAvailable(
  m?: Pick<MachineConfig, 'bwrapBin' | 'sandboxExecBin'>,
  overrides: ProcessSandboxProbeOptions = {},
): Promise<Extract<ProcessSandboxProbeResult, { available: true }>> {
  return assertSandboxProbeAvailable(await probeHostProcessSandbox(m, overrides));
}

export interface SessionProcessSandboxOptions {
  profile: SandboxPolicy;
  executable?: string;
  homeDir?: string;
  writableDirs?: readonly string[];
  readOnlyPaths?: readonly string[];
  extraDenyPaths?: readonly string[];
  extraEnvKeys?: readonly string[];
  unixSockets?: readonly SandboxUnixSocket[];
  platform?: NodeJS.Platform;
}

/** Build the validated `ProcessSandboxSpec` for one managed native provider process. */
export function buildSessionProcessSandboxSpec(
  m: Pick<MachineConfig, 'stateDir' | 'bwrapBin' | 'sandboxExecBin'>,
  session: Pick<Session, 'dir' | 'uuid' | 'sandboxUnixSockets'>,
  options: SessionProcessSandboxOptions,
): ProcessSandboxSpec {
  const workspace = canonicalOrResolved(session.dir);
  const privateTmpDir = join(CACHE_DIR, 'sandbox-tmp', session.uuid);
  privateRuntimeDirectory(privateTmpDir);

  const homeDir =
    options.homeDir !== undefined && options.homeDir.length > 0
      ? canonicalOrResolved(options.homeDir)
      : undefined;
  const writableDirs = [
    ...new Set(
      (options.writableDirs ?? []).filter((p) => p.length > 0).map(canonicalOrResolved),
    ),
  ];
  const readOnlyPaths = [
    ...new Set([
      ...executableReadOnlyRoots(options.executable),
      ...executableReadOnlyRoots(process.execPath),
      ...(options.readOnlyPaths ?? [])
        .filter((p) => p.length > 0)
        .map(canonicalOrResolved),
    ]),
  ];

  const stateRoot = canonicalOrResolved(m.stateDir);
  const denySet = new Set<string>([
    controlSocket(m),
    join(stateRoot, 'control'),
    stateRoot,
  ]);
  for (const denied of options.extraDenyPaths ?? []) {
    if (denied.length > 0) denySet.add(canonicalOrResolved(denied));
  }

  const unixSockets = [
    ...(session.sandboxUnixSockets ?? []),
    ...(options.unixSockets ?? []),
  ];
  for (const sock of unixSockets) {
    const resolvedHost = canonicalOrResolved(sock.hostPath);
    if (resolvedHost === stateRoot || resolvedHost.startsWith(`${stateRoot}/`)) {
      throw refusals.errors.INVALID_INPUT({
        message:
          'Sandbox Unix socket allowlist cannot expose paths inside StitchMux stateDir',
      });
    }
  }
  const envAllowlist = [
    ...new Set([
      ...BASE_SANDBOX_ENV_ALLOWLIST,
      ...(options.extraEnvKeys ?? []).filter(
        (key) => key.length > 0 && !/[=\0\r\n]/.test(key),
      ),
    ]),
  ];

  return {
    profile: options.profile,
    workspace,
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(writableDirs.length === 0 ? {} : { writableDirs }),
    ...(readOnlyPaths.length === 0 ? {} : { readOnlyPaths }),
    denyPaths: [...denySet],
    ...(unixSockets.length === 0 ? {} : { unixSockets }),
    network: 'allow',
    envAllowlist,
    privateTmpDir: canonicalOrResolved(privateTmpDir),
    ...(m.bwrapBin === undefined ? {} : { bwrapExecutable: m.bwrapBin }),
    ...(m.sandboxExecBin === undefined
      ? {}
      : { sandboxExecExecutable: m.sandboxExecBin }),
  };
}

/**
 * Create a fail-closed OS process sandbox wrapper for one managed native provider process.
 * Any `SandboxError('SANDBOX_UNAVAILABLE')` is mapped to StitchMux's `SANDBOX_UNAVAILABLE` refusal.
 */
export function createSessionProcessSandbox(
  m: Pick<MachineConfig, 'stateDir' | 'bwrapBin' | 'sandboxExecBin'>,
  session: Pick<Session, 'dir' | 'uuid' | 'sandboxUnixSockets'>,
  options: SessionProcessSandboxOptions,
): ProcessSandbox {
  const spec = buildSessionProcessSandboxSpec(m, session, options);
  const inner = createProcessSandbox(
    spec,
    options.platform === undefined ? {} : { platform: options.platform },
  );
  return {
    profile: inner.profile,
    backend: inner.backend,
    probe: inner.probe,
    wrapCommand: async (
      command: ProcessSandboxCommandSpec,
    ): Promise<ProcessSandboxCommandSpec> => {
      try {
        return await inner.wrapCommand(command);
      } catch (error) {
        if (error instanceof SandboxError && error.code === 'SANDBOX_UNAVAILABLE') {
          throw refusals.errors.SANDBOX_UNAVAILABLE({ message: error.message });
        }
        throw error;
      }
    },
  };
}
