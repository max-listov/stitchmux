import { existsSync } from 'node:fs';
import { readTailLines } from '../../util/readLines.ts';
import { isRecord } from '../../util/record.ts';
import { num, str } from '../transcript/normalize.ts';
import {
  extractAntigravityBackgroundTaskInfo,
  extractAntigravityFinishedTaskIds,
  type PendingRunCommand,
} from './background.ts';
import { decodeAntigravityArgs } from './plan.ts';
import { subagentTranscriptStamp } from './subagents.ts';
import { extractAntigravityExitCode } from './toolExitCode.ts';
import { canonicalToolArgs } from './toolOutputBackfill.ts';

const TAIL_LINES = 160;
const TAIL_BYTES = 512 * 1024;
const MAX_CLAIMED = 256;

interface TranscriptBgTransition {
  readonly pairKey: string;
  readonly callId: string | null;
  readonly command: string | null;
  readonly canonicalArgs: string | null;
  readonly truncatedArgs: boolean;
  readonly genericStepIndex: number;
  readonly taskId: string;
  readonly outputPath: string | null;
}

interface TranscriptBgFinish {
  readonly finishKey: string;
  readonly stepIndex: number;
  readonly taskId: string;
  readonly exitCode: number | null;
}

export interface AntigravityBackgroundTranscriptEvents {
  readonly promoted: ReadonlyArray<{
    readonly callId: string;
    readonly taskId: string;
    readonly outputPath: string | null;
  }>;
  readonly exited: ReadonlyArray<{
    readonly taskId: string;
    readonly exitCode: number | null;
  }>;
}

function scanTranscriptTail(
  transcriptPath: string,
  ownSessionId: string | null,
): {
  readonly maxStepIndex: number;
  readonly transitions: readonly TranscriptBgTransition[];
  readonly finishes: readonly TranscriptBgFinish[];
} {
  let lines: string[];
  try {
    lines = readTailLines(transcriptPath, TAIL_LINES, TAIL_BYTES);
  } catch {
    return { maxStepIndex: 0, transitions: [], finishes: [] };
  }
  let maxStepIndex = 0;
  let pending: Array<{
    plannerStep: number;
    callIndex: number;
    callId: string | null;
    name: string;
    command: string | null;
    canonicalArgs: string | null;
    truncatedArgs: boolean;
  }> = [];
  const transitions: TranscriptBgTransition[] = [];
  const finishes: TranscriptBgFinish[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const stepIndex = num(entry.step_index) ?? 0;
    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
    const type = str(entry.type);

    if (type === 'USER_INPUT') {
      pending = [];
      continue;
    }
    if (type === 'PLANNER_RESPONSE') {
      pending = [];
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      const truncatedArgs =
        Array.isArray(entry.truncated_fields) && entry.truncated_fields.length > 0;
      for (let t = 0; t < calls.length; t++) {
        const call = calls[t];
        if (!isRecord(call)) continue;
        const name = str(call.name) ?? str(call.tool_name);
        if (!name) continue;
        const callId =
          str(call.id) ?? str(call.tool_call_id) ?? str(call.call_id) ?? null;
        const rawArgs = call.arguments ?? call.args ?? call.input;
        const decoded =
          rawArgs === undefined ? undefined : decodeAntigravityArgs(rawArgs);
        const rec = isRecord(decoded) ? decoded : null;
        const command = rec
          ? (str(rec.CommandLine ?? rec.commandLine ?? rec.command)?.slice(0, 1_024) ??
            null)
          : null;
        pending.push({
          plannerStep: stepIndex,
          callIndex: t,
          callId,
          name,
          command,
          canonicalArgs: canonicalToolArgs(decoded),
          truncatedArgs,
        });
      }
      continue;
    }
    if (type === 'GENERIC') {
      const explicitCallId = str(entry.tool_call_id) ?? str(entry.call_id);
      let idx = -1;
      if (explicitCallId !== null) {
        idx = pending.findIndex((item) => item.callId === explicitCallId);
      }
      if (idx < 0 && pending.length > 0) idx = 0;
      const matched = idx >= 0 ? pending.splice(idx, 1)[0] : undefined;
      if (matched === undefined || matched.name !== 'run_command') continue;
      if (str(entry.status) !== 'DONE') continue;
      const content = str(entry.content);
      if (!content) continue;
      const info = extractAntigravityBackgroundTaskInfo(content, ownSessionId);
      if (info === null) continue;
      transitions.push({
        pairKey: `${matched.plannerStep}:${matched.callIndex}:${stepIndex}`,
        callId: explicitCallId ?? matched.callId,
        command: matched.command,
        canonicalArgs: matched.canonicalArgs,
        truncatedArgs: matched.truncatedArgs,
        genericStepIndex: stepIndex,
        taskId: info.taskId,
        outputPath: info.outputPath,
      });
      continue;
    }
    if (type === 'SYSTEM_MESSAGE') {
      const content = str(entry.content);
      if (!content) continue;
      const finishedIds = extractAntigravityFinishedTaskIds(content, ownSessionId);
      if (finishedIds.length === 0) continue;
      const exitCode = extractAntigravityExitCode(content);
      for (const taskId of finishedIds) {
        finishes.push({
          finishKey: `${stepIndex}:${taskId.toLowerCase()}`,
          stepIndex,
          taskId,
          exitCode,
        });
      }
    }
  }

  return { maxStepIndex, transitions, finishes };
}

function matchInFlightCommand(
  transition: TranscriptBgTransition,
  remaining: readonly PendingRunCommand[],
): PendingRunCommand | null {
  if (remaining.length === 0) return null;
  if (transition.callId !== null) {
    const byId = remaining.find((cmd) => cmd.callId === transition.callId);
    if (byId !== undefined) return byId;
  }
  if (transition.canonicalArgs !== null) {
    const byArgs = remaining.find(
      (cmd) =>
        cmd.canonicalInput !== null && cmd.canonicalInput === transition.canonicalArgs,
    );
    if (byArgs !== undefined) return byArgs;
  }
  if (transition.command !== null) {
    const byCmd = remaining.filter((cmd) => cmd.command === transition.command);
    if (byCmd.length === 1 && byCmd[0] !== undefined) return byCmd[0];
  }
  if (
    remaining.length === 1 &&
    remaining[0] !== undefined &&
    (transition.truncatedArgs || transition.command === null)
  ) {
    return remaining[0];
  }
  return null;
}

/**
 * Stamp-gated scanner for Antigravity `transcript.jsonl` that detects when an open ACP
 * `run_command` transitions into a background task (`GENERIC DONE` starting with
 * `Tool is running as a background task with task id: <ownSessionId>/task-<N>`) and when a
 * subsequent `SYSTEM_MESSAGE` reports that task finished.
 */
export class AntigravityBackgroundTranscriptSync {
  private readonly claimedPairs = new Set<string>();
  private readonly claimedFinishes = new Set<string>();
  private baselineStepIndex = 0;
  private lastScannedStamp = 'absent';

  seedBaseline(transcriptPath: string | null, ownSessionId?: string | null): void {
    if (transcriptPath === null || !existsSync(transcriptPath)) {
      this.lastScannedStamp = 'absent';
      return;
    }
    const { maxStepIndex } = scanTranscriptTail(transcriptPath, ownSessionId ?? null);
    if (maxStepIndex > this.baselineStepIndex) this.baselineStepIndex = maxStepIndex;
    this.lastScannedStamp = subagentTranscriptStamp(transcriptPath);
  }

  poll(input: {
    readonly transcriptPath: string | null;
    readonly ownSessionId: string | null;
    readonly pendingCommands: readonly PendingRunCommand[];
    readonly hasRunningTasks: boolean;
    readonly force?: boolean;
  }): AntigravityBackgroundTranscriptEvents {
    const empty: AntigravityBackgroundTranscriptEvents = { promoted: [], exited: [] };
    if (input.pendingCommands.length === 0 && !input.hasRunningTasks) return empty;
    if (input.transcriptPath === null || !existsSync(input.transcriptPath)) return empty;
    const stamp = subagentTranscriptStamp(input.transcriptPath);
    if (stamp === 'absent') return empty;
    if (!input.force && stamp === this.lastScannedStamp) return empty;
    this.lastScannedStamp = stamp;

    const { transitions, finishes } = scanTranscriptTail(
      input.transcriptPath,
      input.ownSessionId,
    );
    const remaining = [...input.pendingCommands];
    const promoted: Array<{ callId: string; taskId: string; outputPath: string | null }> =
      [];
    for (const transition of transitions) {
      if (
        transition.genericStepIndex <= this.baselineStepIndex ||
        this.claimedPairs.has(transition.pairKey)
      ) {
        continue;
      }
      const matched = matchInFlightCommand(transition, remaining);
      if (matched === null) continue;
      this.claim(this.claimedPairs, transition.pairKey);
      const removeIdx = remaining.findIndex((cmd) => cmd.callId === matched.callId);
      if (removeIdx >= 0) remaining.splice(removeIdx, 1);
      promoted.push({
        callId: matched.callId,
        taskId: transition.taskId,
        outputPath: transition.outputPath,
      });
    }

    const exited: Array<{ taskId: string; exitCode: number | null }> = [];
    for (const finish of finishes) {
      if (
        finish.stepIndex <= this.baselineStepIndex ||
        this.claimedFinishes.has(finish.finishKey)
      ) {
        continue;
      }
      this.claim(this.claimedFinishes, finish.finishKey);
      exited.push({ taskId: finish.taskId, exitCode: finish.exitCode });
    }

    return { promoted, exited };
  }

  private claim(set: Set<string>, key: string): void {
    set.add(key);
    while (set.size > MAX_CLAIMED) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }
}
