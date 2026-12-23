import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAntigravityProcessEnv } from '../../agent/antigravity/envHygiene.ts';
import {
  inspectLineForAuthUrl,
  MAX_AUTHORIZATION_URL_LENGTH,
  type ParsedAntigravityAuthorizationUrl,
  parseAntigravityCodeOrUrl,
} from './antigravityAuthUrl.ts';

const DEFAULT_CAPTURE_TIMEOUT_MS = 15_000;
const DEFAULT_FLOW_TTL_MS = 5 * 60_000;
const DEFAULT_RESPOND_TIMEOUT_MS = 25_000;
export const FORCE_KILL_DELAY_MS = 2_000;
const MAX_ACTIVE_FLOWS = 8;
const MAX_CAPTURED_BYTES = 64 * 1024;

export type PipedProc = Bun.Subprocess<'pipe', 'pipe', 'pipe'>;

interface ActiveAntigravityFlow {
  readonly flowId: string;
  readonly slotKey: string;
  readonly profile: string;
  readonly principalKey: string;
  readonly expectedState: string;
  readonly expiresAtMs: number;
  readonly proc: PipedProc;
  readonly stderrTail: { text: string };
  timer: ReturnType<typeof setTimeout>;
  killTimer: ReturnType<typeof setTimeout> | null;
  exited: boolean;
  stopped: boolean;
}

interface InFlightAntigravityProc {
  readonly profile: string;
  cancelled: boolean;
  stop: () => void;
}

const activeFlows = new Map<string, ActiveAntigravityFlow>();
const activeSlotIndex = new Map<string, ActiveAntigravityFlow>();
const inFlightProcs = new Set<PipedProc>();
const inFlightMeta = new WeakMap<PipedProc, InFlightAntigravityProc>();
let shutdownEpoch = 0;

const slotKeyOf = (principalKey: string, profile: string) =>
  `${principalKey}\0${profile}`;

export function safeCloseStdin(proc: PipedProc): void {
  try {
    void proc.stdin.end();
  } catch {
    // Stdin may already be closed.
  }
}

export function scheduleForceKill(
  proc: PipedProc,
  isExited: () => boolean,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    if (!isExited()) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore already-exited child.
      }
    }
  }, FORCE_KILL_DELAY_MS);
  timer.unref();
  return timer;
}

function unlinkFlow(flow: ActiveAntigravityFlow): void {
  clearTimeout(flow.timer);
  if (activeFlows.get(flow.flowId) === flow) activeFlows.delete(flow.flowId);
  if (activeSlotIndex.get(flow.slotKey) === flow) activeSlotIndex.delete(flow.slotKey);
}

function terminatePipedProc(
  proc: PipedProc,
  isExited: () => boolean,
): ReturnType<typeof setTimeout> | null {
  safeCloseStdin(proc);
  if (isExited()) return null;
  try {
    proc.kill('SIGTERM');
  } catch {
    return null;
  }
  return scheduleForceKill(proc, isExited);
}

function stopFlowProcess(flow: ActiveAntigravityFlow): void {
  unlinkFlow(flow);
  if (flow.stopped) {
    safeCloseStdin(flow.proc);
    return;
  }
  flow.stopped = true;
  flow.killTimer = terminatePipedProc(flow.proc, () => flow.exited);
}

/**
 * Terminate active Antigravity OAuth code-entry processes (all flows on shutdown/cleanup, or only
 * flows matching `profile` when signing out that profile).
 */
export function closeActiveAntigravityAuthFlows(profile?: string): void {
  if (profile === undefined) {
    shutdownEpoch += 1;
  }
  for (const flow of [...activeFlows.values()]) {
    if (profile === undefined || flow.profile === profile) stopFlowProcess(flow);
  }
  for (const proc of [...inFlightProcs]) {
    const meta = inFlightMeta.get(proc);
    if (profile === undefined || meta?.profile === profile) {
      if (meta !== undefined) {
        meta.cancelled = true;
        meta.stop();
      } else {
        terminatePipedProc(proc, () => false);
      }
    }
  }
  if (profile === undefined) {
    activeFlows.clear();
    activeSlotIndex.clear();
  }
}

export interface StartAntigravityCodeAuthOptions {
  executable: string;
  dirFlags: readonly string[];
  forceFileStorage: boolean;
  profile: string;
  principalKey: string;
  captureTimeoutMs?: number | undefined;
  ttlMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export type StartAntigravityCodeAuthResult =
  | { ok: true; flowId: string; authorizationUrl: string; expiresAt: string }
  | { ok: false; reason: string };

interface CaptureState {
  valid: ParsedAntigravityAuthorizationUrl | null;
  invalidError: string | null;
}

async function pumpLoginStream(
  stream: ReadableStream<Uint8Array>,
  isStderr: boolean,
  capture: CaptureState,
  stderrTail: { text: string },
  settle: () => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let carry = '';
  const checkLine = (line: string): boolean => {
    const hit = inspectLineForAuthUrl(line);
    if (hit === null) return false;
    if (hit.kind === 'valid') capture.valid = hit.parsed;
    else capture.invalidError = hit.error;
    settle();
    return true;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (isStderr && stderrTail.text.length < MAX_CAPTURED_BYTES) {
        stderrTail.text = (stderrTail.text + text).slice(-MAX_CAPTURED_BYTES);
      }
      if (capture.valid !== null || capture.invalidError !== null) continue;
      carry += text;
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? '';
      if (lines.some(checkLine)) continue;
      if (carry.length > MAX_CAPTURED_BYTES)
        carry = carry.slice(-MAX_AUTHORIZATION_URL_LENGTH);
    }
    if (
      capture.valid === null &&
      capture.invalidError === null &&
      carry.trim().length > 0
    ) {
      checkLine(carry);
    }
  } catch {
    // Pipe closed or child terminated.
  }
}

/**
 * Spawn `agy acp <dirFlags> --login` in headless code-entry mode (`BROWSER=/usr/bin/false`,
 * stripped `DISPLAY`/`WAYLAND_DISPLAY`, without touching `SSH_CONNECTION`), capture and strictly
 * validate the Google OAuth URL, and hold the subprocess open until `respondAntigravityCodeAuth`
 * submits the code/callback URL or the TTL expires.
 */
export async function startAntigravityCodeAuth(
  opts: StartAntigravityCodeAuthOptions,
): Promise<StartAntigravityCodeAuthResult> {
  const epoch = shutdownEpoch;
  const captureTimeoutMs = opts.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const ttlMs = opts.ttlMs ?? DEFAULT_FLOW_TTL_MS;
  const slotKey = slotKeyOf(opts.principalKey, opts.profile);

  const previous = activeSlotIndex.get(slotKey);
  if (previous !== undefined) stopFlowProcess(previous);
  while (activeFlows.size >= MAX_ACTIVE_FLOWS) {
    const oldest = activeFlows.values().next().value;
    if (!oldest) break;
    stopFlowProcess(oldest);
  }

  const cwd = await mkdtemp(join(tmpdir(), 'stitchmux-agy-login-'));
  if (epoch !== shutdownEpoch || opts.signal?.aborted) {
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      // a leftover temporary folder must not hide the answer
    });
    return {
      ok: false,
      reason: opts.signal?.aborted
        ? 'Antigravity sign-in startup was aborted'
        : 'Antigravity sign-in was cancelled during shutdown',
    };
  }
  let proc: PipedProc;
  try {
    proc = Bun.spawn([opts.executable, 'acp', ...opts.dirFlags, '--login'], {
      cwd,
      env: buildAntigravityProcessEnv({
        forceFileStorage: opts.forceFileStorage,
        stripDisplay: true,
        overlay: { BROWSER: '/usr/bin/false' },
      }),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
  } catch (error) {
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      // a leftover temporary folder must not hide the answer
    });
    return {
      ok: false,
      reason:
        error instanceof Error
          ? error.message
          : 'Failed to start Antigravity login process',
    };
  }

  let settled = false;
  const { promise: ready, resolve: resolveReady } = Promise.withResolvers<void>();
  const settle = () => {
    if (settled) return;
    settled = true;
    resolveReady();
  };
  const capture: CaptureState = { valid: null, invalidError: null };
  const stderrTail = { text: '' };
  let exited = false;
  let exitCode: number | null = null;
  let startupStopped = false;
  let startupKillTimer: ReturnType<typeof setTimeout> | null = null;
  let trackedFlow: ActiveAntigravityFlow | null = null;

  const stopProc = (): void => {
    if (trackedFlow !== null) {
      stopFlowProcess(trackedFlow);
      return;
    }
    if (startupStopped) {
      safeCloseStdin(proc);
      return;
    }
    startupStopped = true;
    startupKillTimer = terminatePipedProc(proc, () => exited);
    settle();
  };

  const inFlightEntry: InFlightAntigravityProc = {
    profile: opts.profile,
    cancelled: false,
    stop: stopProc,
  };
  inFlightMeta.set(proc, inFlightEntry);
  inFlightProcs.add(proc);

  void pumpLoginStream(proc.stdout, false, capture, stderrTail, settle);
  void pumpLoginStream(proc.stderr, true, capture, stderrTail, settle);

  void proc.exited
    .then((code) => {
      exited = true;
      exitCode = code;
      if (startupKillTimer !== null) {
        clearTimeout(startupKillTimer);
        startupKillTimer = null;
      }
      if (trackedFlow !== null) {
        trackedFlow.exited = true;
        if (trackedFlow.killTimer !== null) clearTimeout(trackedFlow.killTimer);
        trackedFlow.killTimer = null;
        unlinkFlow(trackedFlow);
      }
      settle();
    })
    .finally(() => {
      inFlightProcs.delete(proc);
      void rm(cwd, { recursive: true, force: true }).catch(() => {
        // a leftover temporary folder must not hide the answer
      });
    });

  if (opts.signal?.aborted) settle();
  else opts.signal?.addEventListener('abort', settle, { once: true });
  const captureTimer = setTimeout(settle, captureTimeoutMs);
  await ready;
  clearTimeout(captureTimer);
  opts.signal?.removeEventListener('abort', settle);

  const failStart = (reason: string): StartAntigravityCodeAuthResult => {
    stopProc();
    return { ok: false, reason };
  };
  if (epoch !== shutdownEpoch || inFlightEntry.cancelled) {
    return failStart('Antigravity sign-in was cancelled during shutdown');
  }
  if (opts.signal?.aborted) return failStart('Antigravity sign-in startup was aborted');
  if (capture.invalidError !== null) return failStart(capture.invalidError);
  if (capture.valid === null || exited) {
    return failStart(
      exited
        ? `Antigravity login exited before emitting a valid OAuth URL (code ${exitCode ?? 'unknown'})`
        : 'Antigravity login did not emit a valid OAuth URL within the startup window',
    );
  }

  const displaced = activeSlotIndex.get(slotKey);
  if (displaced !== undefined) stopFlowProcess(displaced);
  if (activeFlows.size >= MAX_ACTIVE_FLOWS) {
    return failStart(
      'Too many active Antigravity sign-in flows; wait for one to finish or expire',
    );
  }

  const flowId = crypto.randomUUID();
  const expiresAtMs = Date.now() + ttlMs;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const flow: ActiveAntigravityFlow = {
    flowId,
    slotKey,
    profile: opts.profile,
    principalKey: opts.principalKey,
    expectedState: capture.valid.state,
    expiresAtMs,
    proc,
    stderrTail,
    timer: setTimeout(() => stopFlowProcess(flow), ttlMs),
    killTimer: null,
    exited: false,
    stopped: false,
  };
  flow.timer.unref();
  proc.unref();
  trackedFlow = flow;
  activeFlows.set(flowId, flow);
  activeSlotIndex.set(slotKey, flow);
  return {
    ok: true,
    flowId,
    authorizationUrl: capture.valid.authorizationUrl,
    expiresAt,
  };
}

export interface RespondAntigravityCodeAuthOptions {
  flowId: string;
  profile: string;
  principalKey: string;
  codeOrUrl: string;
  respondTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export type RespondAntigravityCodeAuthResult =
  | { kind: 'completed' }
  | { kind: 'not-found'; reason: string }
  | { kind: 'invalid-input'; reason: string }
  | { kind: 'failed'; reason: string };

function safeLoginFailureReason(stderr: string, exitCode: number): string {
  if (/SUBSCRIPTION_REQUIRED/i.test(stderr)) {
    return 'Google requires an eligible Antigravity subscription for this account';
  }
  if (/access_denied|denied access|cancelled/i.test(stderr)) {
    return 'Google sign-in was cancelled or denied';
  }
  if (/invalid_grant|expired/i.test(stderr)) {
    return 'Authorization code was rejected or expired; start sign-in again';
  }
  return `Antigravity login failed with exit code ${exitCode}`;
}

function waitForFlowExit(
  proc: PipedProc,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ exitCode: number | null; aborted: boolean }> {
  if (signal?.aborted) return Promise.resolve({ exitCode: null, aborted: true });
  return new Promise((resolveWait) => {
    const finish = (exitCode: number | null, aborted: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveWait({ exitCode, aborted });
    };
    const onAbort = () => finish(null, true);
    const timer = setTimeout(() => finish(null, false), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    void proc.exited.then((code) => finish(code, false));
  });
}

const FLOW_NOT_FOUND = {
  kind: 'not-found' as const,
  reason: 'No active Antigravity sign-in flow matches this request',
};

/**
 * Submit an authorization code or callback URL to an active `agy acp --login` flow owned by the
 * exact `(flowId, profile, principalKey)` tuple. Fails closed without leaking codes or state.
 */
export async function respondAntigravityCodeAuth(
  opts: RespondAntigravityCodeAuthOptions,
): Promise<RespondAntigravityCodeAuthResult> {
  const flow = activeFlows.get(opts.flowId);
  if (flow === undefined) return FLOW_NOT_FOUND;
  if (flow.exited || flow.expiresAtMs <= Date.now()) {
    stopFlowProcess(flow);
    return FLOW_NOT_FOUND;
  }
  if (flow.profile !== opts.profile || flow.principalKey !== opts.principalKey) {
    return FLOW_NOT_FOUND;
  }

  const parsed = parseAntigravityCodeOrUrl(opts.codeOrUrl, flow.expectedState);
  if (!parsed.ok) return { kind: 'invalid-input', reason: parsed.error };

  unlinkFlow(flow);
  try {
    flow.proc.stdin.write(`${parsed.value}\n`);
    await flow.proc.stdin.end();
  } catch {
    stopFlowProcess(flow);
    return {
      kind: 'failed',
      reason:
        'Could not deliver the authorization response to Antigravity; start sign-in again',
    };
  }

  const { exitCode, aborted } = await waitForFlowExit(
    flow.proc,
    opts.respondTimeoutMs ?? DEFAULT_RESPOND_TIMEOUT_MS,
    opts.signal,
  );
  if (exitCode === null) {
    stopFlowProcess(flow);
    return {
      kind: 'failed',
      reason: aborted
        ? 'Antigravity sign-in completion was aborted'
        : 'Antigravity sign-in timed out while completing authentication',
    };
  }
  return exitCode === 0
    ? { kind: 'completed' }
    : { kind: 'failed', reason: safeLoginFailureReason(flow.stderrTail.text, exitCode) };
}
