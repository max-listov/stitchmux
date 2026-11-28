import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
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
import { CACHE_DIR } from '../config/paths.ts';
import { refusals } from '../control/schema/refusals.ts';
import { controlSocket } from '../control/transport/socketPath.ts';
import type { MachineConfig, Session } from '../types.ts';
import { HOME } from '../util/home.ts';
import type { SandboxPolicy, SandboxUnixSocket } from './sandboxSchema.ts';
import { privateRuntimeDirectory } from './store.ts';

/** Stitchmux session identity variables safely passed into sandboxed provider children. */
const SESSION_IDENTITY_ENV_KEYS = [
  'STITCHMUX_SESSION',
  'STITCHMUX_ADDRESS',
  'STITCHMUX_CHAT_CREDENTIAL',
  'STITCHMUX_BOOTSTRAP_GENERATION',
  'STITCHMUX_RC_PREFIX',
] as const;

/**
 * Collect ONLY the explicitly declared environment variable names for a sandboxed session
 * (`session.envFile`, host launch recipe `requiredEnv`, and Stitchmux identity vars) — never
 * ambient host `process.env` keys.
 */
export function declaredSessionEnvKeys(
  m: Pick<MachineConfig, 'launchRecipes'>,
  session: Pick<Session, 'dir' | 'envFile' | 'launchRecipe'>,
): string[] {
  const keys = new Set<string>(SESSION_IDENTITY_ENV_KEYS);
  const declaredPath = envFilePath(session);
  if (declaredPath !== null) {
    for (const key of Object.keys(readEnvFile(declaredPath, {}))) {
      if (!isReservedEnvKey(key)) keys.add(key);
    }
  }
  const recipe =
    session.launchRecipe === undefined ? undefined : m.launchRecipes?.[session.launchRecipe.id];
  if (recipe !== undefined) {
    for (const key of recipe.environment) keys.add(key);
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
  return SYSTEM_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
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
    canonicalOrResolved(process.env.XDG_DATA_HOME ?? join(resolvedHome, '.local', 'share')),
    canonicalOrResolved(process.env.XDG_STATE_HOME ?? join(resolvedHome, '.local', 'state')),
    canonicalOrResolved(process.env.XDG_CONFIG_HOME ?? join(resolvedHome, '.config')),
    canonicalOrResolved(process.env.XDG_CACHE_HOME ?? join(resolvedHome, '.cache')),
  ]);
  for (const candidate of [resolve(executable), canonicalOrResolved(executable)]) {
    if (isUnderSystemPrefix(candidate)) continue;
    const dir = dirname(candidate);
    if (dir === '/' || dir === resolvedHome) continue;
    // Include one parent up for self-contained `<tool-root>/bin/<exe>` layouts (e.g. `~/.bun/bin/bun`),
    // but never promote `~/.local/bin` to `~/.local` or any shared XDG base directory.
    const parent = dirname(dir);
    if (!forbiddenParents.has(parent) && !isUnderSystemPrefix(parent) && dir.endsWith('/bin')) {
      roots.add(parent);
    } else {
      roots.add(dir);
    }
  }
  return [...roots];
}

export function sandboxProbeOptionsFromMachine(
  m?: Pick<MachineConfig, 'bwrapBin' | 'sandboxExecBin'>,
  overrides: ProcessSandboxProbeOptions = {},
): ProcessSandboxProbeOptions {
  return {
    ...(m?.bwrapBin === undefined ? {} : { bwrapExecutable: m.bwrapBin }),
    ...(m?.sandboxExecBin === undefined ? {} : { sandboxExecExecutable: m.sandboxExecBin }),
    ...overrides,
  };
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
  const verdict = await probeHostProcessSandbox(m, overrides);
  if (!verdict.available) {
    throw refusals.errors.SANDBOX_UNAVAILABLE({ message: verdict.reason });
  }
  return verdict;
}

export interface SessionProcessSandboxOptions {
  profile: SandboxPolicy;
  executable?: string;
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

  const writableDirs = [
    ...new Set((options.writableDirs ?? []).filter((p) => p.length > 0).map(canonicalOrResolved)),
  ];
  const readOnlyPaths = [
    ...new Set([
      ...executableReadOnlyRoots(options.executable),
      ...executableReadOnlyRoots(process.execPath),
      ...(options.readOnlyPaths ?? []).filter((p) => p.length > 0).map(canonicalOrResolved),
    ]),
  ];

  const stateRoot = canonicalOrResolved(m.stateDir);
  const denySet = new Set<string>([controlSocket(m), join(stateRoot, 'control'), stateRoot]);
  for (const denied of options.extraDenyPaths ?? []) {
    if (denied.length > 0) denySet.add(canonicalOrResolved(denied));
  }

  const unixSockets = [...(session.sandboxUnixSockets ?? []), ...(options.unixSockets ?? [])];
  for (const sock of unixSockets) {
    const resolvedHost = canonicalOrResolved(sock.hostPath);
    if (resolvedHost === stateRoot || resolvedHost.startsWith(`${stateRoot}/`)) {
      throw refusals.errors.INVALID_INPUT({
        message: 'Sandbox Unix socket allowlist cannot expose paths inside Stitchmux stateDir',
      });
    }
  }
  const envAllowlist = [
    ...new Set([
      ...BASE_SANDBOX_ENV_ALLOWLIST,
      ...(options.extraEnvKeys ?? []).filter((key) => key.length > 0 && !/[=\0\r\n]/.test(key)),
    ]),
  ];

  return {
    profile: options.profile,
    workspace,
    ...(writableDirs.length === 0 ? {} : { writableDirs }),
    ...(readOnlyPaths.length === 0 ? {} : { readOnlyPaths }),
    denyPaths: [...denySet],
    ...(unixSockets.length === 0 ? {} : { unixSockets }),
    network: 'allow',
    envAllowlist,
    privateTmpDir: canonicalOrResolved(privateTmpDir),
    ...(m.bwrapBin === undefined ? {} : { bwrapExecutable: m.bwrapBin }),
    ...(m.sandboxExecBin === undefined ? {} : { sandboxExecExecutable: m.sandboxExecBin }),
  };
}

/**
 * Create a fail-closed OS process sandbox wrapper for one managed native provider process.
 * Any `SandboxError('SANDBOX_UNAVAILABLE')` is mapped to Stitchmux's `SANDBOX_UNAVAILABLE` refusal.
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
    wrapCommand: async (command: ProcessSandboxCommandSpec): Promise<ProcessSandboxCommandSpec> => {
      try {
        const wrapped = await inner.wrapCommand(command);
        // Temporary defense-in-depth on macOS Seatbelt: with `network: 'allow'`, Seatbelt checks
        // Unix-socket `connect()` against `network-outbound` rather than `file-read*`/`file-write*`.
        // Append explicit unix-socket deny rules for `denyPaths` until stitchkit's Seatbelt builder
        // emits them directly.
        if (
          inner.backend === 'seatbelt' &&
          wrapped.args[0] === '-p' &&
          typeof wrapped.args[1] === 'string' &&
          (spec.denyPaths?.length ?? 0) > 0
        ) {
          const extraLines: string[] = [];
          for (const denied of spec.denyPaths ?? []) {
            const variants = new Set([denied, canonicalOrResolved(denied)]);
            for (const variant of variants) {
              const escaped = variant.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
              extraLines.push(
                `(deny network-outbound (remote unix-socket (path-literal "${escaped}")))`,
                `(deny network-outbound (remote unix-socket (subpath "${escaped}")))`,
              );
            }
          }
          const nextArgs = [...wrapped.args];
          nextArgs[1] = `${wrapped.args[1]}${extraLines.join('\n')}\n`;
          return { ...wrapped, args: nextArgs };
        }
        return wrapped;
      } catch (error) {
        if (error instanceof SandboxError && error.code === 'SANDBOX_UNAVAILABLE') {
          throw refusals.errors.SANDBOX_UNAVAILABLE({ message: error.message });
        }
        throw error;
      }
    },
  };
}

/**
 * Temporary adapter bridging Stitchkit's async `ProcessSandbox.wrapCommand` onto the Claude Agent
 * SDK's synchronous `spawnClaudeCodeProcess` hook until `stitchkit/agent-executor/claude-sdk`
 * exposes `wrapCommand` natively.
 *
 * Fail-closed: never spawns the unsandboxed binary if wrapping or probing fails.
 */
export function createSandboxedClaudeSpawner(
  sandbox: ProcessSandbox,
  defaultCwd: string,
  onStderr?: (chunk: string) => void,
): (options: SpawnOptions) => SpawnedProcess {
  return (options: SpawnOptions): SpawnedProcess => {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let child: ReturnType<typeof nodeSpawn> | null = null;
    let killed = false;
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    let exited = false;

    const emitExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exited = true;
      exitCode = code;
      signalCode = signal;
      emitter.emit('exit', code, signal);
    };

    const killChild = (signal: NodeJS.Signals): boolean => {
      killed = true;
      if (child === null || child.pid === undefined) return false;
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, signal);
          return true;
        } catch {
          // Fallback to direct child signal when process group already dissolved.
        }
      }
      return child.kill(signal);
    };

    const onAbort = () => {
      killChild('SIGTERM');
    };
    options.signal.addEventListener('abort', onAbort, { once: true });

    const cleanEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env)) {
      if (value !== undefined) cleanEnv[key] = value;
    }

    void sandbox
      .wrapCommand({
        executable: options.command,
        args: options.args,
        cwd: options.cwd ?? defaultCwd,
        env: cleanEnv,
        signal: options.signal,
      })
      .then((wrapped) => {
        if (killed || options.signal.aborted) {
          stdin.end();
          stdout.end();
          emitExit(null, 'SIGTERM');
          return;
        }
        const spawned = nodeSpawn(wrapped.executable, [...wrapped.args], {
          cwd: existsSync(wrapped.cwd) ? wrapped.cwd : defaultCwd,
          env: wrapped.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
        child = spawned;
        if (spawned.stdin) stdin.pipe(spawned.stdin);
        if (spawned.stdout) spawned.stdout.pipe(stdout);
        if (spawned.stderr && onStderr) {
          spawned.stderr.setEncoding('utf8');
          spawned.stderr.on('data', (chunk: string) => onStderr(chunk));
        }
        spawned.on('error', (error) => {
          options.signal.removeEventListener('abort', onAbort);
          stdout.end();
          emitter.emit('error', error);
          emitExit(1, null);
        });
        spawned.on('exit', (code, signal) => {
          options.signal.removeEventListener('abort', onAbort);
          emitExit(code, signal);
        });
      })
      .catch((error) => {
        options.signal.removeEventListener('abort', onAbort);
        const err = error instanceof Error ? error : new Error(String(error));
        stdin.destroy(err);
        stdout.destroy(err);
        emitter.emit('error', err);
        emitExit(1, null);
      });

    const handle: SpawnedProcess = {
      stdin,
      stdout,
      get killed() {
        return killed || (child?.killed ?? false);
      },
      get exitCode() {
        return exitCode;
      },
      get signalCode() {
        return signalCode;
      },
      kill: killChild,
      on: ((event: 'exit' | 'error', listener: (...args: unknown[]) => void) => {
        emitter.on(event, listener);
      }) as SpawnedProcess['on'],
      once: ((event: 'exit' | 'error', listener: (...args: unknown[]) => void) => {
        emitter.once(event, listener);
      }) as SpawnedProcess['once'],
      off: ((event: 'exit' | 'error', listener: (...args: unknown[]) => void) => {
        emitter.off(event, listener);
      }) as SpawnedProcess['off'],
    };
    return handle;
  };
}
