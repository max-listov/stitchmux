import { existsSync, readFileSync } from 'node:fs';
import { observeProcessInstance, ProcessInstanceSchema } from 'stitchkit/process';
import {
  probeWorkBoundary,
  type WorkBoundaryAvailability,
  type WorkCommand,
  type WorkScopeLimits,
  workCommand,
  workUnitName,
} from 'stitchkit/service-host/work';
import { z } from 'zod';
import type { Session } from '../types.ts';

/**
 * The process boundary of one session: which processes are its own, so a build or test an agent
 * starts can be told apart from the other sessions' and named after the session that started it.
 *
 * Backed by `stitchkit/service-host/work` (`workCommand` / `probeWorkBoundary` / `WorkScopeLimits`):
 * on Linux each session runs in its own transient systemd scope when available; on macOS or hosts
 * without a systemd manager it runs under a recorded process root with `(pid, ProcessInstance)`
 * identity that distinguishes the original process from any later PID reuse.
 */
export const SessionBoundarySchema = z
  .object({
    /** The cgroup unit holding the session's processes on Linux; null where there is none. */
    unit: z.string().min(1).max(256).nullable(),
    roots: z
      .array(
        z.object({ pid: z.number().int().positive(), instance: ProcessInstanceSchema.nullable() }),
      )
      // A session has a pane/direct supervisor and at most a native owner and provider; the cap
      // keeps a monitoring row inside the snapshot's byte budget.
      .max(4),
  })
  .strict();
export type SessionBoundary = z.infer<typeof SessionBoundarySchema>;

export type { WorkBoundaryAvailability, WorkCommand, WorkScopeLimits };

const SCOPE_PREFIX = 'stitchmux-session-';

let probed: string[] | null | undefined;
let probedScopeManager: 'system' | 'user' | null | undefined;

/**
 * How systemd can give this process a scope, or null when it cannot: not Linux, no systemd as PID 1,
 * no `systemd-run`, or a scope that systemd refuses to create here (a CI runner without a user
 * manager). Decided once per process by creating a real scope around `true`, so a session is never
 * launched through a wrapper that would fail before its command runs.
 */
export function systemdScopeArgs(
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
  which: (bin: string) => string | null = Bun.which,
  exists: (path: string) => boolean = existsSync,
  works: (args: string[]) => boolean = (args) =>
    Bun.spawnSync([...args, '--scope', '--quiet', '--collect', '--', 'true'], {
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: 5_000,
    }).exitCode === 0,
): string[] | null {
  const useCache =
    platform === process.platform &&
    uid === process.getuid?.() &&
    which === Bun.which &&
    exists === existsSync;
  if (useCache && probed !== undefined) return probed;
  let result: string[] | null = null;
  if (platform === 'linux' && exists('/run/systemd/system')) {
    const bin = which('systemd-run');
    if (bin !== null) {
      const args = uid === 0 ? [bin] : [bin, '--user'];
      if (works(args)) result = args;
    }
  }
  if (useCache) probed = result;
  return result;
}

/** Probe StitchKit's transient-scope work-boundary capability once per process (cached). */
export async function sessionWorkScopeManager(): Promise<'system' | 'user' | null> {
  if (probedScopeManager !== undefined) return probedScopeManager;
  if (process.platform !== 'linux') {
    probedScopeManager = null;
    return probedScopeManager;
  }
  const manager: 'system' | 'user' = process.getuid?.() === 0 ? 'system' : 'user';
  const availability = await probeWorkBoundary({
    kind: 'transient-scope',
    manager,
    slice: 'caller',
  });
  probedScopeManager = availability.state === 'available' ? manager : null;
  return probedScopeManager;
}

/** Forget cached probes; for tests that decide the platform themselves. */
export function resetSystemdScopeProbe(): void {
  probed = undefined;
  probedScopeManager = undefined;
}

/**
 * `cmd` started in the session's own scope where systemd offers one, otherwise unchanged. The unit
 * name carries the session's uuid and the start time, so a restart never collides with a scope of
 * the previous run that is still draining.
 */
export function launchInBoundary(
  s: Pick<Session, 'uuid'> & { resourceLimits?: WorkScopeLimits | undefined },
  cmd: readonly string[],
  scope: string[] | null = systemdScopeArgs(),
  now = Date.now(),
): string[] {
  if (scope === null) return [...cmd];
  const limitProps: string[] = [];
  const limits = s.resourceLimits;
  if (limits?.memoryMaxMb !== undefined)
    limitProps.push(`--property=MemoryMax=${limits.memoryMaxMb}M`);
  if (limits?.memorySwapMaxMb !== undefined)
    limitProps.push(`--property=MemorySwapMax=${limits.memorySwapMaxMb}M`);
  if (limits?.cpuQuotaPercent !== undefined)
    limitProps.push(`--property=CPUQuota=${limits.cpuQuotaPercent}%`);
  if (limits?.cpuWeight !== undefined) limitProps.push(`--property=CPUWeight=${limits.cpuWeight}`);
  if (limits?.runtimeMaxSeconds !== undefined)
    limitProps.push(`--property=RuntimeMaxSec=${limits.runtimeMaxSeconds}`);
  return [
    ...scope,
    '--scope',
    '--quiet',
    '--collect',
    '--expand-environment=no',
    `--unit=${SCOPE_PREFIX}${s.uuid}-${now.toString(36)}`,
    ...limitProps,
    '--',
    ...cmd,
  ];
}

/**
 * Prepare a session command via `stitchkit/service-host/work` (`workCommand`), carrying typed
 * `WorkOwner` metadata and optional `WorkScopeLimits` when a transient systemd scope is available,
 * or falling back to a plain command + env when launching outside systemd.
 */
export async function prepareSessionWorkCommand(input: {
  sessionId: string;
  label: string;
  cmd: readonly string[];
  env: Record<string, string>;
  limits?: WorkScopeLimits;
  scopeManager?: 'system' | 'user' | null;
}): Promise<{ argv: string[]; env: Record<string, string>; unit: string | null }> {
  const [executable, ...args] = input.cmd;
  if (executable === undefined) return { argv: [], env: { ...input.env }, unit: null };
  const manager =
    input.scopeManager !== undefined ? input.scopeManager : await sessionWorkScopeManager();
  if (manager === null) {
    return { argv: [executable, ...args], env: { ...input.env }, unit: null };
  }
  const prepared = await workCommand({
    owner: {
      launcher: 'stitchmux',
      id: input.sessionId,
      label: input.label,
      project: null,
      agent: null,
      parent: null,
    },
    placement: {
      kind: 'transient-scope',
      manager,
      slice: 'caller',
      ...(input.limits === undefined ? {} : { limits: input.limits }),
    },
    executable,
    args,
    env: input.env,
  });
  return {
    argv: [prepared.executable, ...prepared.args],
    env: prepared.env,
    unit: prepared.unit?.name ?? workUnitName({ launcher: 'stitchmux', id: input.sessionId }),
  };
}

/** The unit a Linux process's cgroup names (`….scope`/`….service`), or null. */
export function cgroupUnitOf(
  pid: number,
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string | null {
  let text: string;
  try {
    text = read(`/proc/${pid}/cgroup`);
  } catch {
    return null;
  }
  // cgroup v2 is one `0::/path` line; v1 lists controllers, and the systemd one names the unit.
  for (const line of text.split('\n')) {
    const path = line.split(':').slice(2).join(':');
    const unit = path.split('/').filter(Boolean).at(-1);
    if (unit !== undefined && /\.(scope|service)$/.test(unit)) return unit;
  }
  return null;
}

/** Observe the boundary of a session whose root processes are `roots`. */
export async function observeSessionBoundary(
  roots: readonly number[],
  platform: NodeJS.Platform = process.platform,
): Promise<SessionBoundary | null> {
  if (roots.length === 0) return null;
  const observed = await Promise.all(
    roots.slice(0, 4).map(async (pid) => {
      const reading = await observeProcessInstance(pid);
      return { pid, instance: reading.state === 'observed' ? reading.instance : null };
    }),
  );
  const unit =
    platform === 'linux'
      ? (roots.map((pid) => cgroupUnitOf(pid)).find((name) => name !== null) ?? null)
      : null;
  return { unit, roots: observed };
}
