import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { buildAntigravityProcessEnv } from '../../agent/antigravity/envHygiene.ts';
import { antigravityProfileDataDir } from '../../agent/antigravity/namedProfiles.ts';
import { isAntigravityProfileBinding } from '../../config/antigravityProfileSchema.ts';
import { nativeOwnerLockPath, readManagedRuntimeStatus } from '../../runtime/status.ts';
import { loadSessions } from '../../session/registry.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { isRecord } from '../../util/record.ts';
import { VERSION } from '../../util/version.ts';
import { refusals } from '../schema/refusals.ts';
import {
  closeActiveAntigravityAuthFlows,
  FORCE_KILL_DELAY_MS,
  type PipedProc,
  safeCloseStdin,
  scheduleForceKill,
} from './antigravityAuthFlow.ts';

const DEFAULT_LOGOUT_TIMEOUT_MS = 15_000;
const MAX_RPC_LINE_BYTES = 1024 * 1024;

const RpcErrorSchema = z.object({
  code: z.number().optional(),
  message: z.string().optional(),
});
const JsonRpcMessageSchema = z.object({
  id: z.union([z.number(), z.string()]).nullish(),
  result: z.unknown(),
  error: RpcErrorSchema.optional(),
  method: z.string().optional(),
});
type JsonRpcMessage = z.output<typeof JsonRpcMessageSchema>;

interface PendingRpcWaiter {
  resolve: (msg: JsonRpcMessage) => void;
  reject: (err: Error) => void;
}

function canonicalDir(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function sessionUsesAntigravityProfile(
  m: MachineConfig,
  session: Session,
  profile: string,
  targetDataDir: string,
): boolean {
  if (session.archived || session.agent !== 'antigravity') return false;
  if (session.profile === undefined) {
    if (profile === 'default') return true;
    return (
      canonicalDir(antigravityProfileDataDir(m, undefined)) ===
      canonicalDir(targetDataDir)
    );
  }
  if (!isAntigravityProfileBinding(session.profile)) return false;
  if (session.profile.name === profile) return true;
  return (
    canonicalDir(antigravityProfileDataDir(m, session.profile)) ===
    canonicalDir(targetDataDir)
  );
}

const OWNERLESS_LOCK_GRACE_MS = 5_000;

function isNativeOwnerLockHeld(m: MachineConfig, session: Session): boolean {
  const lockPath = nativeOwnerLockPath(m, session);
  let raw: string;
  let mtimeMs = 0;
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) return true;
    mtimeMs = stat.mtimeMs;
    raw = readFileSync(lockPath, 'utf8');
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Date.now() - mtimeMs < OWNERLESS_LOCK_GRACE_MS;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return true;
  }
  if (!isRecord(parsed)) return true;
  const { pid } = parsed;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

function isAntigravitySessionActive(m: MachineConfig, session: Session): boolean {
  const read = readManagedRuntimeStatus(m, session);
  if (read.status === 'live') return true;
  if (read.status === 'stale' && read.transient === true) return true;
  if (read.reason === 'starting') return true;
  if (read.retained?.startupPhase !== undefined && read.retained.startupPhase !== null)
    return true;
  return isNativeOwnerLockHeld(m, session);
}

function hasLogoutCapability(initializeResult: unknown): boolean {
  if (!isRecord(initializeResult)) return false;
  const caps = initializeResult.agentCapabilities;
  if (!isRecord(caps) || !isRecord(caps.auth)) return false;
  return caps.auth.logout === true || isRecord(caps.auth.logout);
}

function waitBounded(target: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise(false), ms);
    timer.unref();
    void target.then(
      () => {
        clearTimeout(timer);
        resolvePromise(true);
      },
      () => {
        clearTimeout(timer);
        resolvePromise(true);
      },
    );
  });
}

function rpcErrorText(err: z.output<typeof RpcErrorSchema>, fallback: string): string {
  return typeof err.message === 'string' && err.message.length > 0
    ? err.message.slice(0, 200)
    : `${fallback} (code ${err.code ?? 'unknown'})`;
}

async function drainStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  try {
    while (!(await reader.read()).done) {}
  } catch {
    // Stream terminated.
  }
}

function handleRpcLine(
  rawLine: string,
  proc: PipedProc,
  pending: Map<number, PendingRpcWaiter>,
): void {
  const line = rawLine.trim();
  if (line.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  const msg = JsonRpcMessageSchema.safeParse(parsed).data;
  if (msg === undefined) return;
  if (typeof msg.id === 'number' && msg.method === undefined) {
    const waiter = pending.get(msg.id);
    if (waiter !== undefined) {
      pending.delete(msg.id);
      waiter.resolve(msg);
    }
  } else if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
    try {
      proc.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not supported during logout' },
        })}\n`,
      );
    } catch {
      // Ignore closed stdin.
    }
  }
}

async function pumpRpcStdout(
  proc: PipedProc,
  pending: Map<number, PendingRpcWaiter>,
  rejectAll: (err: Error) => void,
): Promise<void> {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        buffer += decoder.decode();
        if (buffer.length > MAX_RPC_LINE_BYTES) {
          rejectAll(new Error('Antigravity ACP response exceeded maximum line size'));
        } else if (buffer.trim().length > 0) {
          for (const rawLine of buffer.split(/\r?\n/)) {
            handleRpcLine(rawLine, proc, pending);
          }
        }
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > MAX_RPC_LINE_BYTES) {
        rejectAll(new Error('Antigravity ACP response exceeded maximum line size'));
        break;
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        handleRpcLine(rawLine, proc, pending);
      }
    }
  } catch {
    // Stream terminated.
  }
}

function sendRpcRequest(
  proc: PipedProc,
  pending: Map<number, PendingRpcWaiter>,
  deadlineAt: number,
  signal: AbortSignal | undefined,
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<JsonRpcMessage> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return Promise.reject(new Error('Antigravity logout timed out'));
  if (signal?.aborted) return Promise.reject(new Error('Antigravity logout was aborted'));
  return new Promise<JsonRpcMessage>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      rejectPromise(new Error(`Antigravity ACP ${method} timed out`));
    }, remaining);
    const onAbort = () => {
      clearTimeout(timer);
      pending.delete(id);
      rejectPromise(new Error('Antigravity logout was aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.set(id, {
      resolve: (msg) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(msg);
      },
      reject: (err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        rejectPromise(err);
      },
    });
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      void proc.stdin.flush();
    } catch (err) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      pending.delete(id);
      rejectPromise(
        err instanceof Error ? err : new Error(`Failed to write ACP ${method} request`),
      );
    }
  });
}

export interface LogoutAntigravityProfileOptions {
  m: MachineConfig;
  executable: string;
  dirFlags: readonly string[];
  dataDir: string;
  forceFileStorage: boolean;
  profile: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export type LogoutAntigravityProfileResult =
  | { outcome: 'logged-out'; detail: string }
  | { outcome: 'unsupported'; reason: string }
  | { outcome: 'failed'; reason: string };

/**
 * Sign out an Antigravity profile via a one-shot `agy acp` JSON-RPC `initialize` → `logout`
 * handshake. Fails closed with `PRECONDITION_FAILED` if any non-archived live Antigravity session
 * is currently running on that profile.
 */
export async function logoutAntigravityProfile(
  opts: LogoutAntigravityProfileOptions,
): Promise<LogoutAntigravityProfileResult> {
  const activeSessions = loadSessions(opts.m).filter(
    (s) =>
      sessionUsesAntigravityProfile(opts.m, s, opts.profile, opts.dataDir) &&
      isAntigravitySessionActive(opts.m, s),
  );
  if (activeSessions.length > 0) {
    const names = activeSessions.map((s) => s.name).join(', ');
    throw refusals.errors.PRECONDITION_FAILED({
      message: `Cannot sign out Antigravity profile "${opts.profile}" while live sessions are running: ${names}`,
    });
  }

  closeActiveAntigravityAuthFlows(opts.profile);

  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS;
  const cwd = await mkdtemp(join(tmpdir(), 'stitchmux-agy-logout-'));
  let proc: PipedProc | null = null;
  let exited = false;
  let stopped = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const stopChild = async () => {
    if (proc === null) return;
    safeCloseStdin(proc);
    if (exited || stopped) return;
    stopped = true;
    if (await waitBounded(proc.exited, 500)) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      return;
    }
    killTimer = scheduleForceKill(proc, () => exited);
    await waitBounded(proc.exited, FORCE_KILL_DELAY_MS + 100);
  };

  try {
    proc = Bun.spawn([opts.executable, 'acp', ...opts.dirFlags], {
      cwd,
      env: buildAntigravityProcessEnv({ forceFileStorage: opts.forceFileStorage }),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const pending = new Map<number, PendingRpcWaiter>();
    const rejectAll = (err: Error) => {
      for (const waiter of pending.values()) waiter.reject(err);
      pending.clear();
    };

    // Drain stderr continuously so the child never blocks on a full pipe.
    void drainStream(proc.stderr);
    const stdoutDone = pumpRpcStdout(proc, pending, rejectAll);

    void proc.exited.then((code) => {
      exited = true;
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      void stdoutDone.finally(() => {
        rejectAll(new Error(`Antigravity ACP exited before answering (code ${code})`));
      });
    });

    const deadlineAt = Date.now() + timeoutMs;
    const initResp = await sendRpcRequest(
      proc,
      pending,
      deadlineAt,
      opts.signal,
      1,
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'stitchmux', version: VERSION },
      },
    );
    if (initResp.error !== undefined) {
      return {
        outcome: 'failed',
        reason: rpcErrorText(initResp.error, 'ACP initialize failed'),
      };
    }
    if (!hasLogoutCapability(initResp.result)) {
      return {
        outcome: 'unsupported',
        reason: 'Installed Antigravity CLI does not advertise ACP auth.logout support',
      };
    }

    const logoutResp = await sendRpcRequest(
      proc,
      pending,
      deadlineAt,
      opts.signal,
      2,
      'logout',
      {},
    );
    if (logoutResp.error !== undefined) {
      if (logoutResp.error.code === -32601) {
        return {
          outcome: 'unsupported',
          reason: 'Installed Antigravity CLI rejected ACP logout as unsupported',
        };
      }
      return {
        outcome: 'failed',
        reason: rpcErrorText(logoutResp.error, 'ACP logout failed'),
      };
    }
    return { outcome: 'logged-out', detail: 'Signed out of Antigravity profile' };
  } catch (error) {
    return {
      outcome: 'failed',
      reason:
        error instanceof Error
          ? error.message.slice(0, 200)
          : 'Antigravity logout failed',
    };
  } finally {
    await stopChild();
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      // a leftover temporary folder must not hide the answer
    });
  }
}
