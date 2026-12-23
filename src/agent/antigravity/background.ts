import type {
  RuntimeBackgroundTask,
  RuntimeScheduleWait,
  RuntimeSubagent,
  TurnWakeupReason,
} from '../../runtime/projectionSchema.ts';
import { isRecord } from '../../util/record.ts';
import { str } from '../transcript/normalize.ts';
import { decodeAntigravityArgs } from './plan.ts';
import { extractAntigravityExitCode } from './toolExitCode.ts';
import { canonicalToolArgs } from './toolOutputBackfill.ts';
import { stripTimestampHeaders } from './transcript.ts';

const MAX_BACKGROUND_TASKS = 32;
const MAX_SCHEDULED_WAITS = 32;
const WAKEUP_TRIGGER_WINDOW_MS = 15_000;
const PROCESS_RECONCILE_GRACE_MS = 2_000;

const BG_TASK_ID_RE =
  /^\s*Tool is running as a background task with task id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/task-\d+)(?=$|[\r\n])/i;
const BG_TASK_LOG_RE =
  /(?:^|\r?\n)Task logs are available at:\s*(?:file:\/\/)?([^\s"'<>]+)/i;
const TASK_FINISHED_RE =
  /Task id\s+"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/task-\d+)"\s+finished with result/gi;
const ALL_STOPPED_RE = /All your subagents and background tasks have been stopped/i;
const QUOTA_REACHED_RE =
  /^\s*⚠?\s*(?:(?:Individual|Account|Model)\s+)?quota\s+(?:reached|exceeded)\b/i;
const QUOTA_RESETS_RE = /\bresets\s+in\b/i;

export interface AntigravityBackgroundTaskInfo {
  readonly taskId: string;
  readonly outputPath: string | null;
}

/**
 * Strictly parse Antigravity's background-task handoff header from the start of a `run_command`
 * result (after optional `Created At:` / `Completed At:` headers). Rejects mid-stdout mentions and
 * foreign session UUIDs whenever `ownSessionId` is known.
 */
export function extractAntigravityBackgroundTaskInfo(
  rawText: string,
  ownSessionId?: string | null,
): AntigravityBackgroundTaskInfo | null {
  if (!rawText) return null;
  const cleaned = stripTimestampHeaders(rawText);
  const bgMatch = BG_TASK_ID_RE.exec(cleaned);
  if (bgMatch === null || !bgMatch[1]) return null;
  const taskId = bgMatch[1].slice(0, 256);
  const normalizedOwn = ownSessionId?.trim().toLowerCase() ?? '';
  if (normalizedOwn.length > 0 && !taskId.toLowerCase().startsWith(`${normalizedOwn}/`)) {
    return null;
  }
  const logMatch = BG_TASK_LOG_RE.exec(cleaned);
  const outputPath = logMatch?.[1]?.slice(0, 1_024) ?? null;
  return { taskId, outputPath };
}

/**
 * Extract finished background task IDs from an Antigravity `SYSTEM_MESSAGE`, scoped strictly to
 * `ownSessionId` when known so foreign logs echoed into a message never close local tasks.
 */
export function extractAntigravityFinishedTaskIds(
  rawText: string,
  ownSessionId?: string | null,
): string[] {
  if (!rawText?.includes('finished with result')) return [];
  const normalizedOwn = ownSessionId?.trim().toLowerCase() ?? '';
  const ids: string[] = [];
  const seen = new Set<string>();
  TASK_FINISHED_RE.lastIndex = 0;
  for (
    let match = TASK_FINISHED_RE.exec(rawText);
    match !== null;
    match = TASK_FINISHED_RE.exec(rawText)
  ) {
    const taskId = match[1]?.slice(0, 256);
    if (!taskId) continue;
    const lowered = taskId.toLowerCase();
    if (normalizedOwn.length > 0 && !lowered.startsWith(`${normalizedOwn}/`)) continue;
    if (seen.has(lowered)) continue;
    seen.add(lowered);
    ids.push(taskId);
  }
  return ids;
}

export interface LiveBackgroundProcess {
  readonly pid: number;
  readonly command: string;
}

export interface PendingRunCommand {
  readonly callId: string;
  readonly command: string;
  readonly canonicalInput: string | null;
  readonly cwd: string | null;
  readonly isDaemon: boolean;
  readonly startedAt: string;
}

interface PendingManageTask {
  readonly action: string;
  readonly taskId: string | null;
}

interface RecentTrigger {
  readonly kind: Exclude<TurnWakeupReason, 'unknown'>;
  readonly at: number;
}

function boolFlag(value: unknown): boolean {
  return value === true || value === 'true';
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function extractOutputText(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput;
  if (!isRecord(rawOutput)) return '';
  for (const key of ['output', 'stdout', 'text', 'message', 'content']) {
    const candidate = rawOutput[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return '';
}

function isEmptyOutput(rawOutput: unknown): boolean {
  if (rawOutput === undefined || rawOutput === null) return true;
  if (typeof rawOutput === 'string') return rawOutput.trim().length === 0;
  if (Array.isArray(rawOutput)) return rawOutput.length === 0;
  if (isRecord(rawOutput)) return Object.keys(rawOutput).length === 0;
  return false;
}

function normalizeCommandTokens(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

function commandMatchesProcess(taskCommand: string, procCommand: string): boolean {
  const normalizedTask = taskCommand.trim();
  const normalizedProc = procCommand.trim();
  if (!normalizedTask || !normalizedProc) return false;
  if (
    normalizedProc.includes(normalizedTask) ||
    normalizedTask.includes(normalizedProc)
  ) {
    return true;
  }
  const tokens = normalizeCommandTokens(normalizedTask);
  if (tokens.length === 0) return false;
  let hits = 0;
  for (const token of tokens) {
    if (normalizedProc.includes(token)) hits += 1;
  }
  return hits >= Math.min(2, tokens.length);
}

/**
 * Detect Antigravity ACP quota exhaustion notices emitted as ordinary `agent_message_chunk`
 * text followed by `stopReason: "end_turn"`. Only classifies turns without tool calls whose
 * full assistant response is a quota exhaustion banner.
 */
export function detectAntigravityQuotaError(
  assistantText: string,
  hadToolCalls: boolean,
): string | null {
  if (hadToolCalls) return null;
  const trimmed = assistantText.trim();
  if (trimmed.length === 0 || trimmed.length > 600) return null;
  if (
    QUOTA_REACHED_RE.test(trimmed) ||
    (/quota\s+(?:reached|exceeded)/i.test(trimmed) && QUOTA_RESETS_RE.test(trimmed))
  ) {
    return `quota-exceeded: ${trimmed.replace(/\s+/g, ' ').slice(0, 220)}`;
  }
  return null;
}

/**
 * Pure state tracker for Antigravity background shell tasks, `schedule` waits, between-turns
 * wakeup attribution, and enrichment of empty `manage_task`/`invoke_subagent` tool results.
 */
export class AntigravityBackgroundTracker {
  private tasks = new Map<string, RuntimeBackgroundTask>();
  private inFlightCommands = new Map<string, PendingRunCommand>();
  private waits = new Map<string, RuntimeScheduleWait>();
  private pendingManage = new Map<string, PendingManageTask>();
  private triggers: RecentTrigger[] = [];
  private ownSessionId: string | null;

  constructor(ownSessionId?: string | null) {
    const normalized = ownSessionId?.trim().toLowerCase() ?? '';
    this.ownSessionId = normalized.length > 0 ? normalized : null;
  }

  get backgroundTasks(): RuntimeBackgroundTask[] {
    return [...this.tasks.values()];
  }

  get scheduledWaits(): RuntimeScheduleWait[] {
    return [...this.waits.values()];
  }

  getPendingInFlightCommands(): PendingRunCommand[] {
    return [...this.inFlightCommands.values()];
  }

  hasRunningTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.state === 'running') return true;
    }
    return false;
  }

  hasWaitingSchedules(): boolean {
    for (const wait of this.waits.values()) {
      if (wait.state === 'waiting') return true;
    }
    return false;
  }

  hasInFlightCommands(): boolean {
    return this.inFlightCommands.size > 0;
  }

  hasActiveBackgroundWork(): boolean {
    return this.hasRunningTasks() || this.hasWaitingSchedules();
  }

  recordToolCall(
    callId: string,
    toolName: string | null,
    rawInput: unknown,
    defaultCwd: string,
    nowIso: string,
  ): { changedTasks: boolean; changedWaits: boolean } {
    const decoded = decodeAntigravityArgs(rawInput);
    if (!isRecord(decoded)) return { changedTasks: false, changedWaits: false };

    if (
      toolName === 'run_command' ||
      this.tasks.has(callId) ||
      this.inFlightCommands.has(callId)
    ) {
      const command = str(decoded.CommandLine ?? decoded.commandLine ?? decoded.command);
      if (!command) return { changedTasks: false, changedWaits: false };
      const cwd = str(decoded.Cwd ?? decoded.cwd) ?? defaultCwd;
      const isDaemon = boolFlag(decoded.IsDaemon ?? decoded.isDaemon);
      const pending: PendingRunCommand = {
        callId: callId.slice(0, 256),
        command: command.slice(0, 1_024),
        canonicalInput: canonicalToolArgs(decoded),
        cwd: cwd.slice(0, 1_024),
        isDaemon,
        startedAt: nowIso,
      };
      this.inFlightCommands.set(callId, pending);
      if (isDaemon) {
        this.upsertTask({
          callId: pending.callId,
          taskId: null,
          command: pending.command,
          cwd: pending.cwd,
          isDaemon: true,
          startedAt: nowIso,
          state: 'running',
          endedAt: null,
          exitCode: null,
          outputPath: null,
          outputPreview: null,
          pid: null,
        });
        return { changedTasks: true, changedWaits: false };
      }
      return { changedTasks: false, changedWaits: false };
    }

    if (toolName === 'schedule' || this.waits.has(callId)) {
      const prompt = str(decoded.Prompt ?? decoded.prompt)?.slice(0, 1_024) ?? null;
      const durationSeconds = positiveInt(
        decoded.DurationSeconds ?? decoded.durationSeconds,
      );
      const cronExpression =
        str(decoded.CronExpression ?? decoded.cronExpression)?.slice(0, 128) ?? null;
      const startedMs = Date.parse(nowIso);
      const expectedAt =
        durationSeconds !== null && Number.isFinite(startedMs)
          ? new Date(startedMs + durationSeconds * 1_000).toISOString()
          : null;
      this.upsertWait({
        callId: callId.slice(0, 256),
        prompt,
        durationSeconds,
        cronExpression,
        startedAt: nowIso,
        expectedAt,
        state: 'waiting',
        firedAt: null,
      });
      return { changedTasks: false, changedWaits: true };
    }

    if (toolName === 'manage_task' || this.pendingManage.has(callId)) {
      const action = str(decoded.Action ?? decoded.action)?.toLowerCase() ?? '';
      const taskId = str(decoded.TaskId ?? decoded.taskId) ?? null;
      if (action) this.pendingManage.set(callId, { action, taskId });
      return { changedTasks: false, changedWaits: false };
    }

    return { changedTasks: false, changedWaits: false };
  }

  recordToolResult(
    callId: string,
    toolName: string | null,
    rawOutput: unknown,
    outcome: 'succeeded' | 'interrupted' | 'failed',
    nowIso: string,
    subagents: readonly RuntimeSubagent[],
  ): {
    changedTasks: boolean;
    changedWaits: boolean;
    enrichedOutput: unknown;
  } {
    const nowMs = Date.parse(nowIso);
    const text = extractOutputText(rawOutput);
    let changedTasks = false;
    let changedWaits = false;
    let enrichedOutput = rawOutput;

    if (text && ALL_STOPPED_RE.test(text)) {
      const stopped = this.stopAll(nowIso);
      changedTasks ||= stopped.changedTasks;
      changedWaits ||= stopped.changedWaits;
    }

    if (
      toolName === 'run_command' ||
      this.tasks.has(callId) ||
      this.inFlightCommands.has(callId)
    ) {
      const inFlight = this.inFlightCommands.get(callId);
      const bgInfo = extractAntigravityBackgroundTaskInfo(text, this.ownSessionId);
      const taskId = bgInfo?.taskId ?? null;
      const outputPath = bgInfo?.outputPath ?? null;
      const existing = this.tasks.get(callId);

      if (bgInfo !== null && (existing === undefined || existing.taskId === null)) {
        const base = existing ?? {
          callId: callId.slice(0, 256),
          taskId,
          command: inFlight?.command ?? 'run_command',
          cwd: inFlight?.cwd ?? null,
          isDaemon: inFlight?.isDaemon ?? false,
          startedAt: inFlight?.startedAt ?? nowIso,
          state: 'running' as const,
          endedAt: null,
          exitCode: null,
          outputPath,
          outputPreview: null,
          pid: null,
        };
        this.upsertTask({
          ...base,
          taskId: taskId ?? base.taskId,
          outputPath: outputPath ?? base.outputPath,
          state:
            existing?.state === 'exited' || existing?.state === 'stopped'
              ? existing.state
              : 'running',
        });
        this.inFlightCommands.delete(callId);
        changedTasks = true;
      } else if (existing !== undefined) {
        const nextState = outcome === 'interrupted' ? 'stopped' : 'exited';
        const exitCode = extractAntigravityExitCode(rawOutput);
        const alreadyTerminal =
          existing.state === 'exited' || existing.state === 'stopped';
        this.upsertTask({
          ...existing,
          taskId: taskId ?? existing.taskId,
          outputPath: outputPath ?? existing.outputPath,
          state: alreadyTerminal ? existing.state : nextState,
          endedAt: existing.endedAt ?? nowIso,
          exitCode: exitCode ?? existing.exitCode,
          outputPreview:
            text && bgInfo === null ? text.slice(-2_048) : existing.outputPreview,
        });
        this.inFlightCommands.delete(callId);
        changedTasks = true;
        if (!alreadyTerminal) this.pushTrigger('background-task', nowMs);
      } else {
        this.inFlightCommands.delete(callId);
      }
      return { changedTasks, changedWaits, enrichedOutput };
    }

    if (toolName === 'schedule' || this.waits.has(callId)) {
      const wait = this.waits.get(callId);
      if (wait !== undefined) {
        this.upsertWait({
          ...wait,
          state: outcome === 'interrupted' ? 'cancelled' : 'fired',
          firedAt: nowIso,
        });
        changedWaits = true;
        if (outcome !== 'interrupted') this.pushTrigger('timer', nowMs);
      }
      return { changedTasks, changedWaits, enrichedOutput };
    }

    if (toolName === 'invoke_subagent') {
      this.pushTrigger('subagent', nowMs);
      if (isEmptyOutput(rawOutput) && subagents.length > 0) {
        const newest = subagents[subagents.length - 1];
        if (newest !== undefined) {
          enrichedOutput = {
            conversationId: newest.conversationId,
            role: newest.role,
            typeName: newest.typeName,
            agentName: newest.agentName,
            state: newest.state,
          };
        }
      }
      return { changedTasks, changedWaits, enrichedOutput };
    }

    if (toolName === 'manage_task' || this.pendingManage.has(callId)) {
      const pending = this.pendingManage.get(callId);
      this.pendingManage.delete(callId);
      if (pending?.action === 'kill' && pending.taskId !== null) {
        if (this.markStopped({ taskId: pending.taskId }, nowIso)) {
          changedTasks = true;
        }
      }
      if (pending?.action === 'list' && isEmptyOutput(rawOutput)) {
        enrichedOutput = {
          backgroundTasks: this.backgroundTasks.map((task) => ({
            callId: task.callId,
            taskId: task.taskId,
            command: task.command,
            state: task.state,
            startedAt: task.startedAt,
            endedAt: task.endedAt,
            exitCode: task.exitCode,
          })),
          scheduledWaits: this.scheduledWaits.map((wait) => ({
            callId: wait.callId,
            prompt: wait.prompt,
            state: wait.state,
            expectedAt: wait.expectedAt,
          })),
        };
      }
      return { changedTasks, changedWaits, enrichedOutput };
    }

    return { changedTasks, changedWaits, enrichedOutput };
  }

  /**
   * Promote an open `run_command` to `backgroundTasks[]` (`state: 'running'`) once `transcript.jsonl`
   * confirms `Tool is running as a background task with task id: <ownSessionId>/task-<N>`.
   */
  promoteCommandToBackground(input: {
    readonly callId: string;
    readonly taskId: string;
    readonly outputPath: string | null;
    readonly nowIso: string;
  }): boolean {
    const inFlight = this.inFlightCommands.get(input.callId);
    const existing = this.tasks.get(input.callId);
    if (inFlight === undefined && existing === undefined) return false;
    if (
      existing !== undefined &&
      (existing.state === 'exited' || existing.state === 'stopped')
    ) {
      this.inFlightCommands.delete(input.callId);
      return false;
    }
    const base = existing ?? {
      callId: (inFlight?.callId ?? input.callId).slice(0, 256),
      taskId: null,
      command: inFlight?.command ?? 'run_command',
      cwd: inFlight?.cwd ?? null,
      isDaemon: inFlight?.isDaemon ?? false,
      startedAt: inFlight?.startedAt ?? input.nowIso,
      state: 'running' as const,
      endedAt: null,
      exitCode: null,
      outputPath: null,
      outputPreview: null,
      pid: null,
    };
    const nextTaskId = input.taskId.slice(0, 256);
    const nextOutputPath = input.outputPath?.slice(0, 1_024) ?? base.outputPath;
    const unchanged =
      existing !== undefined &&
      existing.state === 'running' &&
      existing.taskId === nextTaskId &&
      existing.outputPath === nextOutputPath &&
      inFlight === undefined;
    this.inFlightCommands.delete(input.callId);
    if (unchanged) return false;
    this.upsertTask({
      ...base,
      taskId: nextTaskId,
      outputPath: nextOutputPath,
      state: 'running',
    });
    return true;
  }

  /**
   * Mark a running background task as `'exited'` when a matching `SYSTEM_MESSAGE` reports
   * `Task id "<ownSessionId>/task-<N>" finished with result`.
   */
  markTaskExited(
    taskId: string,
    nowIso: string,
    exitCode: number | null = null,
  ): boolean {
    const lowered = taskId.trim().toLowerCase();
    if (lowered.length === 0) return false;
    const nowMs = Date.parse(nowIso);
    let changed = false;
    for (const [key, task] of this.tasks) {
      if (task.state !== 'running') continue;
      if (task.taskId?.toLowerCase() !== lowered) continue;
      this.tasks.set(key, {
        ...task,
        state: 'exited',
        endedAt: nowIso,
        exitCode: exitCode ?? task.exitCode,
      });
      this.pushTrigger('background-task', nowMs);
      changed = true;
    }
    return changed;
  }

  /**
   * Promote non-daemon `run_command` calls still open at `turn-end` into `backgroundTasks[]`
   * without closing already-running background tasks.
   */
  onTurnEnd(): boolean {
    let changed = false;
    for (const [callId, cmd] of this.inFlightCommands) {
      if (!this.tasks.has(callId)) {
        this.upsertTask({
          callId: cmd.callId,
          taskId: null,
          command: cmd.command,
          cwd: cmd.cwd,
          isDaemon: cmd.isDaemon,
          startedAt: cmd.startedAt,
          state: 'running',
          endedAt: null,
          exitCode: null,
          outputPath: null,
          outputPreview: null,
          pid: null,
        });
        changed = true;
      }
    }
    this.inFlightCommands.clear();
    return changed;
  }

  observeSystemText(
    text: string,
    nowIso: string,
  ): { changedTasks: boolean; changedWaits: boolean } {
    if (!ALL_STOPPED_RE.test(text)) return { changedTasks: false, changedWaits: false };
    return this.stopAll(nowIso);
  }

  markStopped(
    selector: { callId?: string | null; taskId?: string | null },
    nowIso: string,
  ): boolean {
    let changed = false;
    for (const [key, task] of this.tasks) {
      if (task.state !== 'running') continue;
      const matchCall = selector.callId && task.callId === selector.callId;
      const matchTask = selector.taskId && task.taskId === selector.taskId;
      if (matchCall || matchTask) {
        this.tasks.set(key, { ...task, state: 'stopped', endedAt: nowIso });
        changed = true;
      }
    }
    return changed;
  }

  reconcileProcesses(
    liveProcesses: readonly LiveBackgroundProcess[],
    nowMs: number,
  ): boolean {
    let changed = false;
    const liveByPid = new Map(liveProcesses.map((proc) => [proc.pid, proc]));
    const nowIso = new Date(nowMs).toISOString();

    for (const [key, task] of this.tasks) {
      if (task.state !== 'running') continue;
      const startedMs = Date.parse(task.startedAt);
      const pastGrace =
        Number.isFinite(startedMs) && nowMs - startedMs >= PROCESS_RECONCILE_GRACE_MS;

      if (task.pid !== null) {
        if (!liveByPid.has(task.pid)) {
          this.tasks.set(key, { ...task, state: 'exited', endedAt: nowIso });
          this.pushTrigger('background-task', nowMs);
          changed = true;
        }
        continue;
      }

      const matched = liveProcesses.find((proc) =>
        commandMatchesProcess(task.command, proc.command),
      );
      if (matched !== undefined) {
        this.tasks.set(key, { ...task, pid: matched.pid });
        changed = true;
        continue;
      }

      if (pastGrace && liveProcesses.length === 0) {
        this.tasks.set(key, { ...task, state: 'exited', endedAt: nowIso });
        this.pushTrigger('background-task', nowMs);
        changed = true;
      }
    }
    return changed;
  }

  consumeWakeupReason(nowMs: number): TurnWakeupReason {
    this.triggers = this.triggers.filter(
      (item) => nowMs - item.at <= WAKEUP_TRIGGER_WINDOW_MS,
    );
    const newest = this.triggers.pop();
    return newest?.kind ?? 'unknown';
  }

  private stopAll(nowIso: string): { changedTasks: boolean; changedWaits: boolean } {
    let changedTasks = false;
    let changedWaits = false;
    for (const [key, task] of this.tasks) {
      if (task.state === 'running') {
        this.tasks.set(key, { ...task, state: 'stopped', endedAt: nowIso });
        changedTasks = true;
      }
    }
    for (const [key, wait] of this.waits) {
      if (wait.state === 'waiting') {
        this.waits.set(key, { ...wait, state: 'cancelled', firedAt: nowIso });
        changedWaits = true;
      }
    }
    return { changedTasks, changedWaits };
  }

  private pushTrigger(kind: Exclude<TurnWakeupReason, 'unknown'>, at: number): void {
    if (!Number.isFinite(at)) return;
    this.triggers.push({ kind, at });
    if (this.triggers.length > 16) this.triggers.shift();
  }

  private upsertTask(task: RuntimeBackgroundTask): void {
    this.tasks.set(task.callId, task);
    while (this.tasks.size > MAX_BACKGROUND_TASKS) {
      const oldest = this.tasks.keys().next().value;
      if (oldest === undefined) break;
      this.tasks.delete(oldest);
    }
  }

  private upsertWait(wait: RuntimeScheduleWait): void {
    this.waits.set(wait.callId, wait);
    while (this.waits.size > MAX_SCHEDULED_WAITS) {
      const oldest = this.waits.keys().next().value;
      if (oldest === undefined) break;
      this.waits.delete(oldest);
    }
  }
}
