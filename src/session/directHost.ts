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
import type { MachineConfig } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { selfExecEnv } from '../util/env.ts';
import { LOCK_TIMEOUT_MS, withLock } from '../util/lock.ts';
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

export function directSupervisorsDir(m: Pick<MachineConfig, 'stateDir'>): string {
  return join(m.stateDir, 'direct-supervisors');
}

export function directSupervisorPath(m: Pick<MachineConfig, 'stateDir'>, name: string): string {
  return join(directSupervisorsDir(m), `${name}.json`);
}

function directSupervisorLockPath(m: Pick<MachineConfig, 'stateDir'>, name: string): string {
  return join(directSupervisorsDir(m), `${name}.lock`);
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

/** Check whether a PID currently exists (returns true on EPERM, false on ESRCH). */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the PID exists under another uid; ESRCH means it is gone.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function terminateUnobservedChild(pid: number): Promise<void> {
  signalProcessOrGroup(pid, 'SIGTERM');
  const deadline = Date.now() + 200;
  while (Date.now() < deadline && pidExists(pid)) {
    await Bun.sleep(20);
  }
  if (pidExists(pid)) {
    signalProcessOrGroup(pid, 'SIGKILL');
  }
}

/**
 * Caller-session, plugin-mode, terminal, and provider-internal environment keys stripped before
 * launching a direct supervisor so a child started from inside another managed session or terminal
 * never inherits the caller's identity, plugin mode, tmux pane, config dir, or provider creds.
 */
const DIRECT_STRIPPED_ENV_KEYS = [
  'STITCHMUX_SESSION',
  'STITCHMUX_ADDRESS',
  'STITCHMUX_CHAT_CREDENTIAL',
  'STITCHMUX_BOOTSTRAP_GENERATION',
  'STITCHMUX_PLUGIN_MODE',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CONFIG_DIR',
  'TMUX',
  'TMUX_PANE',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'OPENCODE_SERVER_USERNAME',
  'OPENCODE_SERVER_PASSWORD',
  'IS_SANDBOX',
  'STITCHKIT_WORK_ORIGIN',
] as const;

const DIRECT_STRIPPED_ENV_PREFIXES = ['ANTIGRAVITY_'] as const;

export function buildDirectChildEnv(
  m: Pick<MachineConfig, 'stateDir' | 'pluginMode'>,
  extraEnv: Record<string, string | undefined> = {},
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const base: Record<string, string | undefined> = { ...sourceEnv };
  for (const key of DIRECT_STRIPPED_ENV_KEYS) {
    delete base[key];
  }
  for (const key of Object.keys(base)) {
    if (DIRECT_STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete base[key];
    }
  }
  base.STITCHMUX_STATE_DIR = m.stateDir;
  if (m.pluginMode) {
    base.STITCHMUX_PLUGIN_MODE = '1';
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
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
    extraEnv?: Record<string, string | undefined>;
    generation?: string | null;
    limits?: WorkScopeLimits;
    signal?: AbortSignal;
    observe?: typeof observeProcessInstance;
  },
): Promise<DirectSupervisorRecord> {
  input.signal?.throwIfAborted();
  privateRuntimeDirectory(directSupervisorsDir(m));
  return withLock(
    directSupervisorLockPath(m, input.name),
    async () => {
      input.signal?.throwIfAborted();
      const existing = readDirectRecord(m, input.name);
      if (existing !== null && (await isRecordAlive(existing))) {
        return existing;
      }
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
      // If the registered workspace directory disappeared, start the supervisor from `stateDir`
      // so `_run` can still record its terminal LifecycleBlock instead of failing `nodeSpawn` ENOENT.
      const cwd = existsSync(input.dir) ? input.dir : m.stateDir;
      const spawnState: { error: Error | null } = { error: null };
      const child = nodeSpawn(executable, args, {
        cwd,
        detached: true,
        stdio: 'ignore',
        env: prepared.env,
      });
      child.once('error', (error) => {
        spawnState.error = error;
      });
      const pid = child.pid;
      child.unref();
      if (pid === undefined || pid <= 0) {
        await Bun.sleep(0);
        const detail = spawnState.error === null ? '' : `: ${spawnState.error.message}`;
        throw new Error(
          `DirectSessionHost failed to spawn supervisor for '${input.name}'${detail}`,
          spawnState.error === null ? undefined : { cause: spawnState.error },
        );
      }
      const observe = input.observe ?? observeProcessInstance;
      let reading = await observe(pid);
      if (reading.state !== 'observed') {
        await Bun.sleep(20);
        reading = await observe(pid);
      }
      if (reading.state !== 'observed') {
        await terminateUnobservedChild(pid);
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
      try {
        await writeDirectRecord(m, record);
      } catch (error) {
        await terminateUnobservedChild(pid);
        throw error;
      }
      log.info({
        msg: 'direct supervisor started',
        name: input.name,
        pid,
        unit: prepared.unit,
      });
      return record;
    },
    'direct supervisor start',
    LOCK_TIMEOUT_MS,
    input.signal,
  );
}

async function stopDirectSupervisorUnlocked(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
  expectedGeneration?: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const path = directSupervisorPath(m, name);
  const record = readDirectRecord(m, name);
  if (record === null) {
    if (expectedGeneration === undefined) rmSync(path, { force: true });
    return { killed: false, lingering: null };
  }
  if (expectedGeneration !== undefined && record.generation !== expectedGeneration) {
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

/** Stop a direct supervisor by verified `ProcessInstance`, serialized against concurrent starts. */
export async function stopDirectSupervisor(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const path = directSupervisorPath(m, name);
  const lockPath = directSupervisorLockPath(m, name);
  if (!existsSync(path) && !existsSync(lockPath)) {
    return { killed: false, lingering: null };
  }
  privateRuntimeDirectory(directSupervisorsDir(m));
  return withLock(
    lockPath,
    () => stopDirectSupervisorUnlocked(m, name),
    'direct supervisor stop',
    LOCK_TIMEOUT_MS,
  );
}

/** Stop a direct supervisor only if its recorded bootstrap generation matches (checked under lock). */
export async function stopDirectSupervisorIfGeneration(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
  generation: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const path = directSupervisorPath(m, name);
  const lockPath = directSupervisorLockPath(m, name);
  if (!existsSync(path) && !existsSync(lockPath)) {
    return { killed: false, lingering: null };
  }
  privateRuntimeDirectory(directSupervisorsDir(m));
  return withLock(
    lockPath,
    () => stopDirectSupervisorUnlocked(m, name, generation),
    'direct supervisor stop',
    LOCK_TIMEOUT_MS,
  );
}
