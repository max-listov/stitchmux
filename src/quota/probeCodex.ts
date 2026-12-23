import { z } from 'zod';
import { codexPlanLimits } from '../runtime/planLimits.ts';
import type { MachineConfig } from '../types.ts';
import { isRecord } from '../util/record.ts';
import {
  childEnv,
  clean,
  type ProbeOutcome,
  type ProbeTarget,
  probeDirectory,
} from './probeEnv.ts';

const CODEX_PROBE_TIMEOUT_MS = 30_000;
/** Grace window before releasing a killed child's stdout pipe even if a grandchild holds it. */
const KILLED_PIPES_GRACE_MS = 1_000;

/** A line-delimited JSON-RPC conversation with `codex app-server`, closed cleanly on every path. */
async function codexRpc<T>(
  bin: string,
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  runCalls: (call: (method: string, params?: unknown) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const proc = Bun.spawn([bin, 'app-server'], {
    cwd,
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const reader = proc.stdout.getReader();
  let timedOut = false;
  let killed = false;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  const releasePipesSoon = (): void => {
    if (releaseTimer !== undefined) return;
    releaseTimer = setTimeout(() => {
      void reader.cancel().catch(() => {
        // the pipe may have closed by itself
      });
    }, KILLED_PIPES_GRACE_MS);
  };
  const killProcess = (scheduleRelease: boolean): void => {
    if (killed) return;
    killed = true;
    try {
      proc.kill('SIGKILL');
    } catch {
      // already exited
    }
    if (scheduleRelease) releasePipesSoon();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killProcess(true);
  }, timeoutMs);
  const abort = (): void => killProcess(true);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const send = (message: unknown): void => {
      proc.stdin.write(`${JSON.stringify(message)}\n`);
      proc.stdin.flush();
    };
    const decoder = new TextDecoder();
    let buffer = '';
    const next = async (id: number): Promise<unknown> => {
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            const message: unknown = JSON.parse(line);
            if (isRecord(message) && message.id === id) {
              if (message.error !== undefined)
                throw new Error('the server refused the request');
              return message.result;
            }
          } catch (error) {
            if (error instanceof Error && error.message.startsWith('the server'))
              throw error;
          }
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) {
          if (signal?.aborted) throw signal.reason ?? new Error('codex probe aborted');
          if (timedOut) throw new Error('codex probe timed out');
          throw new Error('the server closed before answering');
        }
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'stitchmux-quota', version: '0' }, capabilities: {} },
    });
    await next(1);
    send({ method: 'initialized' });
    let nextId = 2;
    const call = (method: string, params?: unknown): Promise<unknown> => {
      const id = nextId;
      nextId += 1;
      send({ id, method, ...(params === undefined ? {} : { params }) });
      return next(id);
    };
    return await runCalls(call);
  } finally {
    clearTimeout(timer);
    clearTimeout(releaseTimer);
    signal?.removeEventListener('abort', abort);
    try {
      proc.stdin.end();
    } catch {
      // ignore already-closed stdin
    }
    killProcess(false);
    await reader.cancel().catch(() => {
      // the pipe may have closed by itself
    });
    await proc.exited.catch(() => {
      // only the end matters here, not how it ended
    });
  }
}

const CodexAccountSchema = z.object({
  account: z
    .object({
      type: z.string().optional(),
      planType: z.string().optional(),
      email: z.string().optional(),
    })
    .nullable()
    .optional(),
});

export async function probeCodex(
  m: MachineConfig,
  target: ProbeTarget,
  signal?: AbortSignal,
  opts?: { timeoutMs?: number },
): Promise<ProbeOutcome> {
  if (m.codexBin === undefined)
    return { ok: false, error: 'no codex executable is configured' };
  const bin = m.codexBin;
  try {
    return await codexRpc(
      bin,
      childEnv(target),
      probeDirectory(),
      opts?.timeoutMs ?? CODEX_PROBE_TIMEOUT_MS,
      signal,
      async (call): Promise<ProbeOutcome> => {
        const account = CodexAccountSchema.parse(
          await call('account/read', { refreshToken: false }),
        );
        const info = account.account;
        if (info === null || info === undefined)
          return { ok: false, error: 'the Codex home is not signed in' };
        const now = Date.now();
        const label = clean(info.email, 256);
        const plan = clean(info.planType, 64);
        if (info.type === 'apiKey')
          return {
            ok: true,
            label,
            plan,
            provider: clean(info.type, 64),
            limits: {
              answer: 'no-plan-limit',
              plan,
              windows: [],
              observedAt: new Date(now).toISOString(),
              source: 'probe',
              error: null,
            },
          };
        const limitsRaw = await call('account/rateLimits/read');
        const rawLimits = codexPlanLimits(limitsRaw, Date.now(), 'probe');
        const resolvedPlan = rawLimits.plan ?? plan;
        const limits =
          rawLimits.plan === resolvedPlan
            ? rawLimits
            : { ...rawLimits, plan: resolvedPlan };
        return {
          ok: true,
          label,
          plan: resolvedPlan,
          provider: clean(info.type, 64),
          limits,
        };
      },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 160) : 'codex probe failed',
    };
  }
}
