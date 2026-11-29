import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ManagedPeerSchema } from '../chat/identitySchema.ts';
import { refusals } from '../control/schema/refusals.ts';
import { controlTarget } from '../control/target.ts';
import {
  isDescendantProcess,
  type ProcessSnapshot,
  processSnapshotAsync,
} from '../external/processes.ts';
import { loadDeclaredMcpSpecs, matchesAnyMcpSpec } from '../session/sleep/mcpSpecs.ts';
import { isShellExecutable } from '../session/sleep/processTree.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { readRuntimeOwnership } from './ownership.ts';
import type { RuntimeBackgroundTask } from './projectionSchema.ts';
import { managedRuntimeRoot, readManagedRuntimeStatus } from './status.ts';
import { privateRuntimeDirectory, readPrivateJson } from './store.ts';

const STOP_TERM_WAIT_MS = 1_500;
const STOP_KILL_WAIT_MS = 500;
const STOP_POLL_MS = 50;

const BackgroundStopHintSchema = z
  .object({
    operationId: z.uuid(),
    callId: z.string().min(1).max(256).nullable(),
    taskId: z.string().min(1).max(256).nullable(),
    stoppedAt: z.iso.datetime(),
  })
  .strict();

const BackgroundStopReceiptRecordSchema = z
  .object({
    operationId: z.uuid(),
    callId: z.string().min(1).max(256).nullable(),
    taskId: z.string().min(1).max(256).nullable(),
    stopped: z.boolean(),
    killedPids: z.array(z.number().int().positive()).max(64),
    remainingPids: z.array(z.number().int().positive()).max(64),
  })
  .strict();

export type BackgroundStopHint = z.infer<typeof BackgroundStopHintSchema>;

function hintPath(m: MachineConfig, s: Session): string {
  return join(managedRuntimeRoot(m, s), 'background-stop.json');
}

function receiptPath(m: MachineConfig, s: Session): string {
  return join(managedRuntimeRoot(m, s), 'background-stop-receipt.json');
}

export function consumeBackgroundStopHint(m: MachineConfig, s: Session): BackgroundStopHint | null {
  const path = hintPath(m, s);
  const parsed = readPrivateJson(path, BackgroundStopHintSchema, 4_096);
  if (parsed !== null) rmSync(path, { force: true });
  return parsed;
}

function commandTokens(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

function matchesTaskCommand(taskCommand: string, procCommand: string): boolean {
  const t = taskCommand.trim();
  const p = procCommand.trim();
  if (!t || !p) return false;
  if (p.includes(t) || t.includes(p)) return true;
  const tokens = commandTokens(t);
  if (tokens.length === 0) return false;
  let hits = 0;
  for (const token of tokens) {
    if (p.includes(token)) hits += 1;
  }
  return hits >= Math.min(2, tokens.length);
}

/**
 * Enumerate live OS background processes owned by a managed native session, combining:
 * 1. Non-baseline, non-MCP descendants of the session's verified owner/provider process tree.
 * 2. Any detached background task PIDs recorded in the session's live projection whose command
 *    still matches the task (catching detached daemons that escaped the provider process group).
 */
export async function listSessionBackgroundProcesses(
  m: MachineConfig,
  s: Session,
  options: { rows?: readonly ProcessSnapshot[] | null; signal?: AbortSignal } = {},
): Promise<Array<{ pid: number; command: string; processGroup: number }>> {
  const rows =
    options.rows !== undefined ? options.rows : await processSnapshotAsync(options.signal);
  if (rows === null) return [];

  const ownership = readRuntimeOwnership(m, s);
  const snapshot = readManagedRuntimeStatus(m, s).snapshot;
  const found = new Map<number, { pid: number; command: string; processGroup: number }>();

  if (ownership !== null) {
    const owner = rows.find(
      (row) => row.pid === ownership.owner.pid && row.startTime === ownership.owner.startTime,
    );
    const provider = rows.find(
      (row) => row.pid === ownership.provider.pid && row.startTime === ownership.provider.startTime,
    );
    const mcpSpecs = s.delegation === undefined ? loadDeclaredMcpSpecs(s, m) : [];
    const allowedPids = new Set<number>();
    if (provider !== undefined) {
      for (const row of rows) {
        if (
          row.ppid === provider.pid &&
          !isShellExecutable(row.command) &&
          (/(?:^|\/)caffeinate(?:\s|$)/.test(row.command.trim()) ||
            matchesAnyMcpSpec(row.command, mcpSpecs))
        ) {
          allowedPids.add(row.pid);
        }
      }
      let grew = true;
      while (grew) {
        grew = false;
        for (const row of rows) {
          if (allowedPids.has(row.pid) || isShellExecutable(row.command)) continue;
          if (allowedPids.has(row.ppid)) {
            allowedPids.add(row.pid);
            grew = true;
          }
        }
      }
    }
    const candidates = rows.filter(
      (row) =>
        (owner !== undefined && isDescendantProcess(rows, row.pid, owner.pid)) ||
        (provider !== undefined && isDescendantProcess(rows, row.pid, provider.pid)) ||
        row.processGroup === ownership.provider.processGroup,
    );
    for (const row of candidates) {
      if (
        ownership.baseline.some(
          (known) => known.pid === row.pid && known.startTime === row.startTime,
        )
      ) {
        continue;
      }
      if (allowedPids.has(row.pid)) continue;
      if (row.pid === process.pid) continue;
      found.set(row.pid, { pid: row.pid, command: row.command, processGroup: row.processGroup });
    }
  }

  for (const task of snapshot?.backgroundTasks ?? []) {
    if (task.state !== 'running') continue;
    if (task.pid !== null) {
      const row = rows.find((item) => item.pid === task.pid);
      if (
        row !== undefined &&
        row.pid !== process.pid &&
        matchesTaskCommand(task.command, row.command)
      ) {
        found.set(row.pid, { pid: row.pid, command: row.command, processGroup: row.processGroup });
      }
    }
  }

  return [...found.values()];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function terminatePids(
  pids: readonly number[],
  signal?: AbortSignal,
): Promise<{ killedPids: number[]; remainingPids: number[] }> {
  const unique = [...new Set(pids.filter((pid) => pid > 1 && pid !== process.pid))];
  if (unique.length === 0) return { killedPids: [], remainingPids: [] };

  const aliveAtStart = unique.filter(isPidAlive);
  for (const pid of aliveAtStart) signalPid(pid, 'SIGTERM');

  const termDeadline = Date.now() + STOP_TERM_WAIT_MS;
  while (Date.now() < termDeadline) {
    signal?.throwIfAborted();
    if (aliveAtStart.every((pid) => !isPidAlive(pid))) break;
    await Bun.sleep(STOP_POLL_MS);
  }

  const stillAlive = aliveAtStart.filter(isPidAlive);
  if (stillAlive.length > 0) {
    for (const pid of stillAlive) signalPid(pid, 'SIGKILL');
    const killDeadline = Date.now() + STOP_KILL_WAIT_MS;
    while (Date.now() < killDeadline) {
      signal?.throwIfAborted();
      if (stillAlive.every((pid) => !isPidAlive(pid))) break;
      await Bun.sleep(STOP_POLL_MS);
    }
  }

  const remainingPids = aliveAtStart.filter(isPidAlive);
  const remainingSet = new Set(remainingPids);
  const killedPids = aliveAtStart.filter((pid) => !remainingSet.has(pid));
  return { killedPids, remainingPids };
}

/** Terminate all background processes belonging to a session during stop/archive cleanup. */
export async function cleanupSessionBackgroundProcesses(
  m: MachineConfig,
  s: Session,
  signal?: AbortSignal,
): Promise<{ killedPids: number[]; remainingPids: number[] }> {
  const procs = await listSessionBackgroundProcesses(m, s, {
    ...(signal === undefined ? {} : { signal }),
  });
  return terminatePids(
    procs.map((proc) => proc.pid),
    signal,
  );
}

function selectTask(
  tasks: readonly RuntimeBackgroundTask[],
  selector: { callId?: string; taskId?: string },
): RuntimeBackgroundTask | null {
  for (const task of tasks) {
    if (selector.callId !== undefined && task.callId === selector.callId) return task;
    if (selector.taskId !== undefined && task.taskId === selector.taskId) return task;
  }
  return null;
}

/** Control operation: stop one background task of a managed session and return a typed receipt. */
export async function stopControlBackgroundTask(
  m: MachineConfig,
  input: {
    target: z.output<typeof ManagedPeerSchema>;
    operationId: string;
    callId?: string | undefined;
    taskId?: string | undefined;
  },
  signal?: AbortSignal,
) {
  const session = controlTarget(m, input.target);
  const prior = readPrivateJson(receiptPath(m, session), BackgroundStopReceiptRecordSchema, 8_192);
  if (prior !== null && prior.operationId === input.operationId) {
    return { target: input.target, ...prior };
  }

  const read = readManagedRuntimeStatus(m, session);
  const snapshot = read.snapshot;
  const tasks = snapshot?.backgroundTasks ?? [];
  const task = selectTask(tasks, {
    ...(input.callId === undefined ? {} : { callId: input.callId }),
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
  });
  if (task === null) {
    throw refusals.errors.NOT_FOUND({
      message: 'Background task was not found on this session',
    });
  }

  const liveProcs = await listSessionBackgroundProcesses(m, session, {
    ...(signal === undefined ? {} : { signal }),
  });
  const matchingPids: number[] = [];
  if (task.pid !== null) matchingPids.push(task.pid);
  for (const proc of liveProcs) {
    if (matchesTaskCommand(task.command, proc.command)) {
      matchingPids.push(proc.pid);
    }
  }
  // If no single command matched and this is the only running background task, stop all session bg pids.
  const runningTasks = tasks.filter((item) => item.state === 'running');
  if (
    matchingPids.length === 0 &&
    runningTasks.length === 1 &&
    runningTasks[0]?.callId === task.callId
  ) {
    for (const proc of liveProcs) matchingPids.push(proc.pid);
  }

  const { killedPids, remainingPids } = await terminatePids(matchingPids, signal);
  const stopped = remainingPids.length === 0;
  const root = managedRuntimeRoot(m, session);
  privateRuntimeDirectory(root);
  await atomicWrite(
    hintPath(m, session),
    JSON.stringify({
      operationId: input.operationId,
      callId: task.callId,
      taskId: task.taskId,
      stoppedAt: new Date().toISOString(),
    }),
    0o600,
  );
  const record = BackgroundStopReceiptRecordSchema.parse({
    operationId: input.operationId,
    callId: task.callId,
    taskId: task.taskId,
    stopped,
    killedPids,
    remainingPids,
  });
  await atomicWrite(receiptPath(m, session), JSON.stringify(record), 0o600);
  return { target: input.target, ...record };
}
