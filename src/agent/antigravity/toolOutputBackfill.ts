import { existsSync } from 'node:fs';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import { readTailLines } from '../../util/readLines.ts';
import { isRecord, num, str } from '../transcript/normalize.ts';
import { decodeAntigravityArgs } from './plan.ts';
import { subagentTranscriptStamp } from './subagents.ts';
import { stripTimestampHeaders } from './transcript.ts';

const TAIL_LINES = 160;
const TAIL_BYTES = 512 * 1024;
const MAX_IN_FLIGHT = 128;
const MAX_PENDING = 64;
const MAX_CLAIMED = 256;
const PENDING_TTL_MS = 15_000;

export type ToolResultDelta = Extract<ExecutorDelta, { type: 'tool-result' }>;
export type ToolCallDelta = Extract<ExecutorDelta, { type: 'tool-call' }>;

export interface BackfilledToolOutput {
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly outcome: 'succeeded' | 'interrupted' | 'failed';
  readonly output: string;
  readonly provider?: ToolResultDelta['provider'];
}

interface InFlightCall {
  readonly callId: string;
  readonly toolName: string;
  readonly canonicalInput: string | null;
}

interface PendingBackfillEntry {
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly outcome: 'succeeded' | 'interrupted' | 'failed';
  readonly canonicalInput: string | null;
  readonly provider?: ToolResultDelta['provider'];
  readonly completedAtMs: number;
}

interface TranscriptToolPair {
  readonly pairKey: string;
  readonly callId: string | null;
  readonly name: string;
  readonly canonicalArgs: string | null;
  readonly truncatedArgs: boolean;
  readonly genericStepIndex: number;
  readonly output: string;
}

/** Deterministic JSON serialization with sorted object keys for comparing ACP input vs transcript args. */
export function canonicalToolArgs(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const sortKeys = (node: unknown, depth: number): unknown => {
    if (depth > 8 || node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((item) => sortKeys(item, depth + 1));
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(node as Record<string, unknown>).sort()) {
      const entry = (node as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = sortKeys(entry, depth + 1);
    }
    return sorted;
  };
  try {
    return JSON.stringify(sortKeys(value, 0));
  } catch {
    return null;
  }
}

function outcomeOf(delta: ToolResultDelta): 'succeeded' | 'interrupted' | 'failed' {
  if (delta.outcome === 'success') return 'succeeded';
  if (delta.outcome === 'interrupted') return 'interrupted';
  return 'failed';
}

function hasUsableOutput(output: unknown): boolean {
  if (output === undefined || output === null) return false;
  if (typeof output === 'string') return output.trim() !== '';
  return true;
}

function extractGenericText(entry: Record<string, unknown>): string | null {
  const direct = str(entry.content) ?? str(entry.message) ?? str(entry.error);
  if (direct !== null && direct !== '') return direct;
  if (isRecord(entry.error)) {
    const nested = str(entry.error.message) ?? str(entry.error.error);
    if (nested !== null && nested !== '') return nested;
    try {
      return JSON.stringify(entry.error);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Parse completed `(PLANNER_RESPONSE.tool_calls[t], GENERIC)` pairs from a bounded tail of
 * Antigravity's `transcript.jsonl`, along with the highest observed `step_index`.
 */
export function readTranscriptToolPairs(transcriptPath: string | null): {
  readonly maxStepIndex: number;
  readonly pairs: readonly TranscriptToolPair[];
} {
  if (transcriptPath === null || !existsSync(transcriptPath)) {
    return { maxStepIndex: 0, pairs: [] };
  }
  let lines: string[];
  try {
    lines = readTailLines(transcriptPath, TAIL_LINES, TAIL_BYTES);
  } catch {
    return { maxStepIndex: 0, pairs: [] };
  }
  let maxStepIndex = 0;
  let pending: Array<{
    plannerStep: number;
    callIndex: number;
    callId: string | null;
    name: string;
    canonicalArgs: string | null;
    truncatedArgs: boolean;
  }> = [];
  const pairs: TranscriptToolPair[] = [];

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
        const callId = str(call.id) ?? str(call.tool_call_id) ?? str(call.call_id) ?? null;
        const rawArgs = call.arguments ?? call.args ?? call.input;
        const decoded = rawArgs === undefined ? undefined : decodeAntigravityArgs(rawArgs);
        pending.push({
          plannerStep: stepIndex,
          callIndex: t,
          callId,
          name,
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
      if (matched === undefined) continue;
      const rawText = extractGenericText(entry);
      if (rawText === null) continue;
      const cleaned = stripTimestampHeaders(rawText).trim();
      const output = cleaned !== '' ? cleaned : rawText.trim();
      if (output === '') continue;
      pairs.push({
        pairKey: `${matched.plannerStep}:${matched.callIndex}:${stepIndex}`,
        callId: explicitCallId ?? matched.callId,
        name: matched.name,
        canonicalArgs: matched.canonicalArgs,
        truncatedArgs: matched.truncatedArgs,
        genericStepIndex: stepIndex,
        output,
      });
    }
  }
  return { maxStepIndex, pairs };
}

/**
 * Recovers missing `tool.output` for Antigravity ACP tools whose `tool_call_update` omits both
 * `rawOutput` and `content` (such as `search_web`, `manage_task`, `send_message`, `schedule`,
 * `invoke_subagent`) by reading the matching `GENERIC` entry from the local `transcript.jsonl`.
 *
 * Never overrides non-empty ACP output and skips disk reads when no tool is awaiting backfill or
 * the transcript file stamp is unchanged.
 */
export class AntigravityToolOutputBackfill {
  private readonly inFlight = new Map<string, InFlightCall>();
  private readonly pending = new Map<string, PendingBackfillEntry>();
  private readonly claimedPairs = new Set<string>();
  private baselineStepIndex = 0;
  private lastScannedStamp = 'absent';

  /** Record the current transcript tail watermark so pre-existing history is never matched. */
  seedBaseline(transcriptPath: string | null): void {
    const { maxStepIndex } = readTranscriptToolPairs(transcriptPath);
    if (maxStepIndex > this.baselineStepIndex) this.baselineStepIndex = maxStepIndex;
    this.lastScannedStamp = subagentTranscriptStamp(transcriptPath);
  }

  /** Advance watermark at the start of a new turn when no earlier tool is awaiting backfill. */
  beginTurn(transcriptPath: string | null): void {
    if (this.pending.size === 0) {
      this.seedBaseline(transcriptPath);
    }
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  recordCall(delta: ToolCallDelta): void {
    this.inFlight.delete(delta.callId);
    this.inFlight.set(delta.callId, {
      callId: delta.callId,
      toolName: delta.toolName,
      canonicalInput: canonicalToolArgs(delta.input),
    });
    while (this.inFlight.size > MAX_IN_FLIGHT) {
      const oldest = this.inFlight.keys().next().value;
      if (oldest === undefined) break;
      this.inFlight.delete(oldest);
    }
  }

  clearCall(callId: string): void {
    this.inFlight.delete(callId);
    this.pending.delete(callId);
  }

  /**
   * Attempt immediate backfill on a `tool-result` delta.
   *
   * Returns `output` when recovered immediately from `transcript.jsonl`, or `undefined` when ACP
   * already carried output (no backfill needed) or when the result is queued for `pollPending`.
   */
  resolveOnResult(
    delta: ToolResultDelta,
    transcriptPath: string | null,
    nowMs = Date.now(),
  ): string | undefined {
    const remembered = this.inFlight.get(delta.callId);
    this.inFlight.delete(delta.callId);
    if (hasUsableOutput(delta.output)) {
      this.pending.delete(delta.callId);
      return undefined;
    }
    const entry: PendingBackfillEntry = {
      turnId: delta.turnId,
      callId: delta.callId,
      toolName: remembered?.toolName ?? delta.toolName,
      outcome: outcomeOf(delta),
      canonicalInput: remembered?.canonicalInput ?? null,
      provider: delta.provider,
      completedAtMs: nowMs,
    };
    const stamp = subagentTranscriptStamp(transcriptPath);
    if (stamp !== 'absent') {
      const { pairs } = readTranscriptToolPairs(transcriptPath);
      this.lastScannedStamp = stamp;
      const matched = this.matchEntry(entry, pairs);
      if (matched !== null) return matched;
    }
    this.pending.delete(delta.callId);
    this.pending.set(delta.callId, entry);
    while (this.pending.size > MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    return undefined;
  }

  /** Re-check pending calls once `transcript.jsonl` changes on disk (or on forced turn-end poll). */
  pollPending(
    transcriptPath: string | null,
    nowMs = Date.now(),
    force = false,
  ): BackfilledToolOutput[] {
    if (this.pending.size === 0) return [];
    for (const [callId, entry] of this.pending) {
      if (nowMs - entry.completedAtMs > PENDING_TTL_MS) this.pending.delete(callId);
    }
    if (this.pending.size === 0) return [];
    const stamp = subagentTranscriptStamp(transcriptPath);
    if (stamp === 'absent') return [];
    if (!force && stamp === this.lastScannedStamp) return [];
    this.lastScannedStamp = stamp;
    const { pairs } = readTranscriptToolPairs(transcriptPath);
    const resolved: BackfilledToolOutput[] = [];
    for (const [callId, entry] of [...this.pending]) {
      const output = this.matchEntry(entry, pairs);
      if (output !== null) {
        this.pending.delete(callId);
        resolved.push({
          turnId: entry.turnId,
          callId: entry.callId,
          toolName: entry.toolName,
          outcome: entry.outcome,
          output,
          provider: entry.provider,
        });
      }
    }
    return resolved;
  }

  private matchEntry(
    entry: PendingBackfillEntry,
    pairs: readonly TranscriptToolPair[],
  ): string | null {
    const eligible = pairs.filter(
      (pair) =>
        pair.genericStepIndex > this.baselineStepIndex && !this.claimedPairs.has(pair.pairKey),
    );
    if (eligible.length === 0) return null;

    // 1. Exact callId match.
    for (let i = eligible.length - 1; i >= 0; i--) {
      const pair = eligible[i];
      if (pair !== undefined && pair.callId !== null && pair.callId === entry.callId) {
        this.claim(pair.pairKey);
        return pair.output;
      }
    }

    // 2. Exact toolName + canonicalized args match (newest first).
    if (entry.canonicalInput !== null) {
      for (let i = eligible.length - 1; i >= 0; i--) {
        const pair = eligible[i];
        if (
          pair !== undefined &&
          pair.name === entry.toolName &&
          pair.canonicalArgs !== null &&
          pair.canonicalArgs === entry.canonicalInput
        ) {
          this.claim(pair.pairKey);
          return pair.output;
        }
      }
    }

    // 3. Unique unclaimed toolName fallback — fail-closed: only when compact transcript args were
    // truncated or either side omitted arguments, never matching two distinct non-empty arg payloads.
    const sameName = eligible.filter(
      (pair) =>
        pair.name === entry.toolName &&
        (pair.truncatedArgs || entry.canonicalInput === null || pair.canonicalArgs === null),
    );
    if (sameName.length === 1 && sameName[0] !== undefined) {
      this.claim(sameName[0].pairKey);
      return sameName[0].output;
    }

    return null;
  }

  private claim(pairKey: string): void {
    this.claimedPairs.add(pairKey);
    while (this.claimedPairs.size > MAX_CLAIMED) {
      const oldest = this.claimedPairs.values().next().value;
      if (oldest === undefined) break;
      this.claimedPairs.delete(oldest);
    }
  }
}
