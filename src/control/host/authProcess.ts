import { processEnv } from '../../env.ts';
import { PLATFORM } from '../../util/home.ts';
import { closeActiveAntigravityAuthFlows } from './antigravityAuthFlow.ts';

const AUTH_START_CAPTURE_MS = 3_000;
const AUTH_HELPER_TTL_MS = 5 * 60_000;
const MAX_ACTIVE_AUTH_HELPERS = 4;

interface ActiveAuthHelper {
  key: string;
  proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  timer: ReturnType<typeof setTimeout>;
}

const activeAuthHelpers = new Map<string, ActiveAuthHelper>();

function trackAuthHelper(
  key: string,
  proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>,
): void {
  const existing = activeAuthHelpers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing.timer);
    existing.proc.kill('SIGTERM');
    activeAuthHelpers.delete(key);
  }
  while (activeAuthHelpers.size >= MAX_ACTIVE_AUTH_HELPERS) {
    const oldest = activeAuthHelpers.values().next().value;
    if (!oldest) break;
    clearTimeout(oldest.timer);
    oldest.proc.kill('SIGTERM');
    activeAuthHelpers.delete(oldest.key);
  }
  const timer = setTimeout(() => {
    proc.kill('SIGTERM');
    activeAuthHelpers.delete(key);
  }, AUTH_HELPER_TTL_MS);
  timer.unref();
  proc.unref();
  void proc.exited.finally(() => {
    clearTimeout(timer);
    if (activeAuthHelpers.get(key)?.proc === proc) activeAuthHelpers.delete(key);
  });
  activeAuthHelpers.set(key, { key, proc, timer });
}

/** Terminate any background browser-login and code-entry helpers (server shutdown and tests). */
export function closeActiveAuthProcesses(): void {
  for (const helper of activeAuthHelpers.values()) {
    clearTimeout(helper.timer);
    helper.proc.kill('SIGTERM');
  }
  activeAuthHelpers.clear();
  closeActiveAntigravityAuthFlows();
}

export function canOpenDesktopBrowser(): boolean {
  if (PLATFORM === 'darwin') return true;
  return Boolean(processEnv.DISPLAY || processEnv.WAYLAND_DISPLAY);
}

function extractUrl(text: string): string | null {
  const match = text.match(/https:\/\/[^\s"'<>]+/);
  return match?.[0] ?? null;
}

function extractDeviceCode(text: string): string | null {
  const match = text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/);
  return match?.[1] ?? null;
}

export type BrowserAuthLaunchResult =
  | { kind: 'browser-opened'; verificationUrl: string | null }
  | { kind: 'device-code'; verificationUrl: string; userCode: string }
  | { kind: 'failed'; verificationUrl: string | null; reason: string };

/**
 * Spawn a CLI login process with `stdin: 'ignore'` and wait up to 3 seconds for an authorization
 * URL or early exit. Active local callback servers are tracked with a bounded lifetime.
 */
export async function launchNonBlockingBrowserAuth(
  key: string,
  command: string[],
  envOverrides: Record<string, string>,
): Promise<BrowserAuthLaunchResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(processEnv)) {
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, envOverrides);

  const proc = Bun.spawn(command, {
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let captured = '';
  let exited = false;
  let exitCode: number | null = null;
  let settled = false;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolvePromise) => {
    resolveReady = resolvePromise;
  });

  const doneOnce = () => {
    if (!settled) {
      settled = true;
      resolveReady();
    }
  };

  const decoder = new TextDecoder();
  const readStream = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        captured += decoder.decode(chunk.value, { stream: true });
        if (extractUrl(captured) !== null) doneOnce();
      }
    } catch {
      // Pipe released or process terminated.
    }
  };
  void readStream(proc.stdout);
  void readStream(proc.stderr);
  void proc.exited.then((code) => {
    exited = true;
    exitCode = code;
    doneOnce();
  });

  const timer = setTimeout(doneOnce, AUTH_START_CAPTURE_MS);
  await ready;
  clearTimeout(timer);

  const url = extractUrl(captured);
  const code = extractDeviceCode(captured);

  if (!exited && url !== null) {
    trackAuthHelper(key, proc);
    if (code !== null)
      return { kind: 'device-code', verificationUrl: url, userCode: code };
    return { kind: 'browser-opened', verificationUrl: url };
  }

  if (!exited) {
    proc.kill('SIGTERM');
    return {
      kind: 'failed',
      verificationUrl: url,
      reason: 'Login command did not emit an authorization URL within the startup window',
    };
  }

  return {
    kind: 'failed',
    verificationUrl: url,
    reason:
      captured.trim().slice(0, 200) ||
      `Login command exited with code ${exitCode ?? 'unknown'}`,
  };
}
