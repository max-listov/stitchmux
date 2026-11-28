import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  observeProcessInstance,
  type ProcessInstance,
  ProcessInstanceSchema,
} from 'stitchkit/process';
import { z } from 'zod';
import { privateRuntimeDirectory } from '../runtime/store.ts';
import { listAgentLiveness } from '../tmux/agentPane.ts';
import {
  applySessionOptionsBatch,
  hasSession as hasTmuxSession,
  killSession as killTmuxSession,
  killSessionIfGeneration as killTmuxSessionIfGeneration,
  newSession as newTmuxSession,
} from '../tmux/tmux.ts';
import type { MachineConfig } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { selfExecEnv } from '../util/env.ts';
import { log } from '../util/log.ts';
import { prepareSessionWorkCommand, type WorkScopeLimits } from './boundary.ts';
import { clearStatus } from './status.ts';

const DIRECT_RECORD_MAX_BYTES = 16 * 1024;
const DIRECT_STOP_TERM_MS = 4_000;
const DIRECT_STOP_KILL_MS = 1_500;
const DIRECT_STOP_POLL_MS = 50;

const DirectSupervisorRecordSchema = z
  .object({
    version: z.literal(1),
    name: z.string().min(1).max(256),
    pid: z.number().int().positive(),
    instance: ProcessInstanceSchema.nullable(),
    startedAt: z.number().int().nonnegative(),
    generation: z.string().min(1).max(256).nullable(),
  })
  .strict();

export type DirectSupervisorRecord = z.infer<typeof DirectSupervisorRecordSchema>;

export interface DirectSupervisorInventory {
  startedAt: Map<string, number>;
  roots: number[];
  sessionPids: Map<string, number[]>;
  live: Set<string>;
}

/**
 * Whether this host runs sessions through `DirectSessionHost` (detached `_run` supervisors tracked
 * via `ProcessInstance`) instead of `tmux`. True in `--plugin-mode` or whenever `tmuxBin` is not
 * configured on the host.
 */
export function usesDirectHost(m: Pick<MachineConfig, 'pluginMode' | 'tmuxBin'>): boolean {
  return m.pluginMode === true || m.tmuxBin === undefined || !existsSync(m.tmuxBin);
}

/** Whether `tmux` is configured and executable on this host (and not disabled by `--plugin-mode`). */
export function hasTmuxHost(m: Pick<MachineConfig, 'pluginMode' | 'tmuxBin'>): boolean {
  return !usesDirectHost(m);
}

export function directSupervisorsDir(m: Pick<MachineConfig, 'stateDir'>): string {
  return join(m.stateDir, 'direct-supervisors');
}

export function directSupervisorPath(m: Pick<MachineConfig, 'stateDir'>, name: string): string {
  return join(directSupervisorsDir(m), `${name}.json`);
}

function readDirectRecord(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
): DirectSupervisorRecord | null {
  const path = directSupervisorPath(m, name);
  if (!existsSync(path)) return null;
  try {
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > DIRECT_RECORD_MAX_BYTES
    ) {
      return null;
    }
    return DirectSupervisorRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

async function writeDirectRecord(
  m: Pick<MachineConfig, 'stateDir'>,
  record: DirectSupervisorRecord,
): Promise<void> {
  const path = directSupervisorPath(m, record.name);
  privateRuntimeDirectory(dirname(path));
  await atomicWrite(path, `${JSON.stringify(record, null, 2)}\n`, 0o600);
}

function matchesInstance(observed: ProcessInstance, recorded: ProcessInstance | null): boolean {
  if (recorded === null) return false;
  return (
    observed.platform === recorded.platform &&
    observed.bootId === recorded.bootId &&
    observed.namespace === recorded.namespace &&
    observed.startId === recorded.startId
  );
}

async function isRecordAlive(record: DirectSupervisorRecord): Promise<boolean> {
  const reading = await observeProcessInstance(record.pid);
  if (reading.state !== 'observed') return false;
  return matchesInstance(reading.instance, record.instance);
}

function signalProcessOrGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

async function waitForRecordExit(
  record: DirectSupervisorRecord,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isRecordAlive(record))) return true;
    await Bun.sleep(DIRECT_STOP_POLL_MS);
  }
  return !(await isRecordAlive(record));
}

function buildDirectChildEnv(
  m: MachineConfig,
  extraEnv: Record<string, string>,
): Record<string, string> {
  const base: Record<string, string | undefined> = {
    ...process.env,
    STITCHMUX_STATE_DIR: m.stateDir,
    ...(m.pluginMode ? { STITCHMUX_PLUGIN_MODE: '1' } : {}),
    ...extraEnv,
  };
  return selfExecEnv(base);
}

/** Check whether a direct supervisor for `name` is currently alive (survives daemon restarts). */
export async function isDirectSessionRunning(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
): Promise<boolean> {
  const record = readDirectRecord(m, name);
  if (record === null) return false;
  return isRecordAlive(record);
}

/** List all live direct supervisors on this machine, verifying each recorded `ProcessInstance`. */
export async function listDirectSupervisors(
  m: Pick<MachineConfig, 'stateDir'>,
): Promise<DirectSupervisorInventory> {
  const startedAt = new Map<string, number>();
  const roots: number[] = [];
  const sessionPids = new Map<string, number[]>();
  const live = new Set<string>();
  const dir = directSupervisorsDir(m);
  if (!existsSync(dir)) return { startedAt, roots, sessionPids, live };
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((entry) => entry.endsWith('.json'));
  } catch {
    return { startedAt, roots, sessionPids, live };
  }
  const checked = await Promise.all(
    entries.map(async (entry) => {
      const name = entry.slice(0, -'.json'.length);
      const record = readDirectRecord(m, name);
      if (record === null || record.name !== name) return null;
      const alive = await isRecordAlive(record);
      return alive ? record : null;
    }),
  );
  for (const record of checked) {
    if (record === null) continue;
    startedAt.set(record.name, record.startedAt);
    roots.push(record.pid);
    sessionPids.set(record.name, [record.pid]);
    live.add(record.name);
  }
  return { startedAt, roots, sessionPids, live };
}

/**
 * Launch a detached `_run` or `_bootstrap` supervisor directly (no `tmux`), in its own process
 * group so it survives daemon/plugin restarts, and persist its `ProcessInstance` identity under
 * `<stateDir>/direct-supervisors/<name>.json`.
 */
export async function startDirectSupervisor(
  m: MachineConfig,
  input: {
    name: string;
    dir: string;
    sessionId: string;
    cmd: readonly string[];
    extraEnv?: Record<string, string>;
    generation?: string | null;
    limits?: WorkScopeLimits;
    signal?: AbortSignal;
  },
): Promise<DirectSupervisorRecord> {
  input.signal?.throwIfAborted();
  const childEnv = buildDirectChildEnv(m, input.extraEnv ?? {});
  const prepared = await prepareSessionWorkCommand({
    sessionId: input.sessionId,
    label: input.name,
    cmd: input.cmd,
    env: childEnv,
    ...(input.limits === undefined ? {} : { limits: input.limits }),
  });
  const [executable, ...args] = prepared.argv;
  if (executable === undefined) throw new Error(`Empty supervisor command for '${input.name}'`);
  const child = nodeSpawn(executable, args, {
    cwd: input.dir,
    detached: true,
    stdio: 'ignore',
    env: prepared.env,
  });
  const pid = child.pid;
  child.unref();
  if (pid === undefined || pid <= 0) {
    throw new Error(`DirectSessionHost failed to spawn supervisor for '${input.name}'`);
  }
  let reading = await observeProcessInstance(pid);
  if (reading.state !== 'observed') {
    await Bun.sleep(20);
    reading = await observeProcessInstance(pid);
  }
  if (reading.state !== 'observed') {
    throw new Error(
      `DirectSessionHost could not observe ProcessInstance for '${input.name}' (pid ${pid}, state ${reading.state})`,
    );
  }
  const record: DirectSupervisorRecord = {
    version: 1,
    name: input.name,
    pid,
    instance: reading.instance,
    startedAt: Math.floor(Date.now() / 1000),
    generation: input.generation ?? null,
  };
  await writeDirectRecord(m, record);
  log.info({
    msg: 'direct supervisor started',
    name: input.name,
    pid,
    unit: prepared.unit,
  });
  return record;
}

/** Stop a direct supervisor by verified `ProcessInstance`, never signaling a reused PID. */
export async function stopDirectSupervisor(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const path = directSupervisorPath(m, name);
  const record = readDirectRecord(m, name);
  if (record === null) {
    rmSync(path, { force: true });
    return { killed: false, lingering: null };
  }
  const wasAlive = await isRecordAlive(record);
  if (!wasAlive) {
    rmSync(path, { force: true });
    clearStatus(name);
    return { killed: false, lingering: null };
  }
  signalProcessOrGroup(record.pid, 'SIGTERM');
  let exited = await waitForRecordExit(record, DIRECT_STOP_TERM_MS);
  if (!exited) {
    signalProcessOrGroup(record.pid, 'SIGKILL');
    exited = await waitForRecordExit(record, DIRECT_STOP_KILL_MS);
  }
  rmSync(path, { force: true });
  clearStatus(name);
  return { killed: true, lingering: exited ? null : record.pid };
}

/** Stop a direct supervisor only if its recorded bootstrap generation matches. */
export async function stopDirectSupervisorIfGeneration(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
  generation: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const record = readDirectRecord(m, name);
  if (record === null || record.generation !== generation) {
    return { killed: false, lingering: null };
  }
  return stopDirectSupervisor(m, name);
}

/** Check whether a session is running under either `DirectSessionHost` or `TmuxSessionHost`. */
export async function isSessionHostRunning(
  m: MachineConfig,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (await isDirectSessionRunning(m, name)) return true;
  if (!hasTmuxHost(m)) return false;
  return hasTmuxSession(m, name, signal);
}

/** Stop a session across both `DirectSessionHost` and (if configured) `TmuxSessionHost`. */
export async function stopSessionHost(
  m: MachineConfig,
  name: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const direct = await stopDirectSupervisor(m, name);
  if (!hasTmuxHost(m)) return direct;
  const tmux = await killTmuxSession(m, name);
  return {
    killed: direct.killed || tmux.killed,
    lingering: direct.lingering ?? tmux.lingering,
  };
}

/** Stop a bootstrap session matching `generation` across direct and tmux hosts. */
export async function stopSessionHostIfGeneration(
  m: MachineConfig,
  name: string,
  generation: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const direct = await stopDirectSupervisorIfGeneration(m, name, generation);
  if (!hasTmuxHost(m)) return direct;
  const tmuxKilled = await killTmuxSessionIfGeneration(m, name, generation);
  return {
    killed: direct.killed || tmuxKilled,
    lingering: direct.lingering,
  };
}

/** Running session names across `DirectSessionHost` and (when configured) `TmuxSessionHost`. */
export async function sessionHostRunningNames(m: MachineConfig): Promise<Set<string>> {
  const direct = await listDirectSupervisors(m);
  if (!hasTmuxHost(m)) return direct.live;
  const tmux = await listAgentLiveness(m);
  for (const name of direct.live) tmux.live.add(name);
  return tmux.live;
}

/** Observe liveness across direct supervisors and (when configured) tmux agent panes. */
export async function observeSessionHostLiveness(
  m: MachineConfig,
): Promise<{ live: Set<string>; agentGone: Set<string>; uncertain: Set<string> }> {
  const direct = await listDirectSupervisors(m);
  if (!hasTmuxHost(m)) {
    return { live: direct.live, agentGone: new Set(), uncertain: new Set() };
  }
  const tmux = await listAgentLiveness(m);
  for (const name of direct.live) {
    tmux.live.add(name);
    tmux.agentGone.delete(name);
    tmux.uncertain.delete(name);
  }
  return tmux;
}

/** Apply standard pane/session options when running under `TmuxSessionHost`. */
export async function startTmuxHostSession(
  m: MachineConfig,
  input: {
    name: string;
    dir: string;
    cmd: string[];
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<void> {
  await newTmuxSession(m, input.name, input.dir, input.cmd, input.extraEnv ?? {}, input.signal);
  await applySessionOptionsBatch(
    m,
    input.name,
    [
      ['automatic-rename', 'off'],
      ['allow-rename', 'off'],
      ['mouse', 'on'],
      ['history-limit', '50000'],
    ],
    [['allow-passthrough', 'on']],
    input.signal,
  );
}
