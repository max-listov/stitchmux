import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { extractToolSummary } from '../../content/toolPayload.ts';
import type {
  RuntimeSubagentActiveStep,
  RuntimeSubagentContext,
  RuntimeSubagentState,
} from '../../runtime/projectionSchema.ts';
import { isRecord } from '../../util/record.ts';
import { clipUtf8, redactInlineSecrets } from '../../util/redactText.ts';
import { str } from '../transcript/normalize.ts';
import { decodeAntigravityArgs } from './plan.ts';

const TAIL_MAX_BYTES = 128 * 1024;
const CACHE_LIMIT = 64;

export interface ParentContextWindow {
  readonly model: string | null;
  readonly limitTokens: number;
}

export interface SubagentTranscriptTelemetry {
  readonly usedTokens: number | null;
  readonly model: string | null;
  readonly stepCount: number | null;
  readonly workingStep: RuntimeSubagentActiveStep | null;
  readonly lastCreatedAt: string | null;
}

const EMPTY_TELEMETRY: SubagentTranscriptTelemetry = {
  usedTokens: null,
  model: null,
  stepCount: null,
  workingStep: null,
  lastCreatedAt: null,
};

function clipStepSummary(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const flat = redactInlineSecrets(raw).replace(/\s+/g, ' ').trim();
  if (flat === '') return null;
  return flat.length <= 256 ? flat : clipUtf8(flat, 256, true).text.slice(0, 256);
}

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

/**
 * Normalize SQLite (`YYYY-MM-DD HH:MM:SS.ffffff+00:00`) or ISO-8601 timestamps to RFC-3339 UTC ISO.
 * Returns `null` for absent or invalid values instead of fabricating a timestamp.
 */
export function normalizeIsoTimestamp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const isoLike = /^\d{4}-\d{2}-\d{2} /.test(trimmed)
    ? trimmed.replace(' ', 'T')
    : trimmed;
  const ms = Date.parse(isoLike);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Pick the newer valid RFC-3339 timestamp between two nullable candidates. */
function newerIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** Effort suffixes Antigravity appends to a model id in transcripts (`gemini-4-neon-xhigh`). */
const EFFORT_SUFFIXES = new Set(['low', 'medium', 'high', 'xhigh']);

/**
 * Whether a child's OBSERVED transcript model is the parent's selected model, optionally carrying an
 * effort suffix. Only then is the parent's measured ACP context window the child's window too; a
 * child on any other model, or with no observed model, gets no limit rather than a borrowed one.
 */
export function sameAntigravityModel(
  childModel: string | null,
  parentModel: string | null,
): boolean {
  const parent = parentModel?.trim().toLowerCase() ?? '';
  const child = childModel?.trim().toLowerCase() ?? '';
  if (parent === '' || child === '') return false;
  if (child === parent) return true;
  if (!child.startsWith(`${parent}-`)) return false;
  return EFFORT_SUFFIXES.has(child.slice(parent.length + 1));
}

function readTailLines(path: string): string[] | null {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  if (size <= 0) return [];
  const start = size > TAIL_MAX_BYTES ? size - TAIL_MAX_BYTES : 0;
  const length = size - start;
  const buf = Buffer.allocUnsafe(length);
  let fd: number | null = null;
  let bytesRead = 0;
  try {
    fd = openSync(path, 'r');
    while (bytesRead < length) {
      const n = readSync(fd, buf, bytesRead, length - bytesRead, start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on read-only fd
      }
    }
  }
  if (bytesRead === 0) return [];
  const text = buf.subarray(0, bytesRead).toString('utf8');
  const lines = text.split('\n');
  // If we started mid-file, drop the potentially truncated first line.
  return start > 0 ? lines.slice(1) : lines;
}

interface PendingTool {
  callId: string | null;
  name: string;
  decodedArgs: unknown;
  running: boolean;
}

/**
 * Inspect only the bounded tail of a child subagent's `transcript.jsonl` to measure its latest
 * context fill (`input_tokens + cache_read_tokens + output_tokens`), live step count
 * (`max(step_index) + 1`), active step when working, model id, and last activity timestamp.
 */
export function readSubagentTranscriptTelemetry(
  transcriptPath: string,
): SubagentTranscriptTelemetry {
  const lines = readTailLines(transcriptPath);
  if (lines === null || lines.length === 0) return EMPTY_TELEMETRY;

  let usedTokens: number | null = null;
  let model: string | null = null;
  let maxStepIndex: number | null = null;
  let lastCreatedAt: string | null = null;
  let lastEntryType: string | null = null;
  let lastPlannerHasContent = false;
  let lastPlannerResponseSummary: string | null = null;
  let lastPlannerThinking: string | null = null;
  let pendingTools: PendingTool[] = [];
  let lastCompletedTool: { name: string; summary: string | null } | null = null;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const stepIdx = nonNegInt(entry.step_index);
    if (stepIdx !== null && (maxStepIndex === null || stepIdx > maxStepIndex)) {
      maxStepIndex = stepIdx;
    }
    const type = str(entry.type);
    const createdAt = normalizeIsoTimestamp(str(entry.created_at));
    if (createdAt !== null) lastCreatedAt = newerIsoTimestamp(lastCreatedAt, createdAt);
    if (type !== null) lastEntryType = type;

    if (type === 'PLANNER_RESPONSE') {
      const entryModel = str(entry.model);
      if (entryModel !== null && entryModel.trim() !== '') model = entryModel.trim();
      const inputTokens = nonNegInt(entry.input_tokens);
      const cacheReadTokens = nonNegInt(entry.cache_read_tokens);
      const outputTokens = nonNegInt(entry.output_tokens);
      if (inputTokens !== null || cacheReadTokens !== null || outputTokens !== null) {
        usedTokens = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (outputTokens ?? 0);
      }
      pendingTools = [];
      lastCompletedTool = null;
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const name = str(call.name) ?? str(call.tool_name);
        if (!name) continue;
        const callId =
          str(call.id) ?? str(call.call_id) ?? str(call.tool_call_id) ?? null;
        const rawArgs = call.arguments ?? call.args ?? call.input;
        const decodedArgs =
          rawArgs === undefined ? undefined : decodeAntigravityArgs(rawArgs);
        pendingTools.push({ callId, name, decodedArgs, running: false });
      }
      const content = str(entry.content);
      lastPlannerHasContent = content !== null && content.trim() !== '';
      lastPlannerResponseSummary = lastPlannerHasContent
        ? clipStepSummary(content)
        : null;
      lastPlannerThinking = clipStepSummary(str(entry.thinking));
      continue;
    }

    if (type === 'GENERIC') {
      const status = str(entry.status)?.toUpperCase() ?? '';
      const explicitCallId = str(entry.tool_call_id) ?? str(entry.call_id);
      let idx =
        explicitCallId !== null
          ? pendingTools.findIndex((tool) => tool.callId === explicitCallId)
          : -1;
      if (idx < 0 && pendingTools.length > 0) idx = 0;
      if (idx >= 0) {
        if (status === 'RUNNING') {
          const item = pendingTools[idx];
          if (item !== undefined) item.running = true;
        } else {
          const [completed] = pendingTools.splice(idx, 1);
          if (completed !== undefined) {
            const summary = extractToolSummary(completed.name, completed.decodedArgs);
            lastCompletedTool = {
              name: completed.name.slice(0, 128),
              summary:
                summary !== null && summary.trim() !== ''
                  ? summary.trim().slice(0, 256)
                  : null,
            };
          }
        }
      }
      continue;
    }

    if (type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE') {
      pendingTools = [];
      lastCompletedTool = null;
      lastPlannerHasContent = false;
      lastPlannerResponseSummary = null;
      lastPlannerThinking = null;
    }
  }

  let workingStep: RuntimeSubagentActiveStep | null = null;
  if (pendingTools.length > 0) {
    const running = [...pendingTools].reverse().find((tool) => tool.running);
    const active = running ?? pendingTools.at(-1);
    if (active !== undefined) {
      const summary = extractToolSummary(active.name, active.decodedArgs);
      workingStep = {
        kind: 'tool',
        toolName: active.name.slice(0, 128),
        summary:
          summary !== null && summary.trim() !== '' ? summary.trim().slice(0, 256) : null,
      };
    }
  } else if (lastEntryType === 'PLANNER_RESPONSE' && lastPlannerHasContent) {
    workingStep = {
      kind: 'responding',
      toolName: null,
      summary: lastPlannerResponseSummary,
    };
  } else if (lastEntryType === 'PLANNER_RESPONSE' && lastPlannerThinking !== null) {
    workingStep = { kind: 'thinking', toolName: null, summary: lastPlannerThinking };
  } else if (lastEntryType === 'GENERIC') {
    // Tools from the latest PLANNER_RESPONSE completed and the model is generating the next step:
    // keep `kind: 'thinking'` honest while surfacing the just-finished tool/target so live cards
    // reflect real progress instead of freezing on bare `thinking`.
    workingStep = {
      kind: 'thinking',
      toolName: lastCompletedTool?.name ?? null,
      summary: lastCompletedTool?.summary ?? lastPlannerThinking ?? null,
    };
  } else if (lastEntryType === 'USER_INPUT' || lastEntryType === 'SYSTEM_MESSAGE') {
    workingStep = { kind: 'thinking', toolName: null, summary: null };
  }

  const stepCount = maxStepIndex !== null ? maxStepIndex + 1 : null;
  return { usedTokens, model, stepCount, workingStep, lastCreatedAt };
}

function fileStamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'absent';
  }
}

/** Per-owner stamp cache so unchanged child transcripts never incur repeated disk reads. */
export class SubagentTelemetryCache {
  private entries = new Map<
    string,
    { stamp: string; data: SubagentTranscriptTelemetry }
  >();

  read(transcriptPath: string): SubagentTranscriptTelemetry {
    const stamp = fileStamp(transcriptPath);
    const cached = this.entries.get(transcriptPath);
    if (cached !== undefined && cached.stamp === stamp) return cached.data;
    const data =
      stamp === 'absent'
        ? EMPTY_TELEMETRY
        : readSubagentTranscriptTelemetry(transcriptPath);
    this.entries.set(transcriptPath, { stamp, data });
    while (this.entries.size > CACHE_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return data;
  }

  /** Fast combined `statSync` stamp over tracked child transcripts to detect live updates between DB checkpoints. */
  stampFor(paths: readonly string[]): string {
    if (paths.length === 0) return '';
    return paths.map((p) => fileStamp(p)).join('|');
  }
}

export function buildSubagentEnrichment(input: {
  state: RuntimeSubagentState;
  dbLastModifiedTime: string | null;
  parentContext: ParentContextWindow | null;
  telemetry: SubagentTranscriptTelemetry;
}): {
  context: RuntimeSubagentContext | null;
  activeStep: RuntimeSubagentActiveStep | null;
  updatedAt: string | null;
} {
  const { state, dbLastModifiedTime, parentContext, telemetry } = input;
  const context: RuntimeSubagentContext | null =
    telemetry.usedTokens !== null &&
    parentContext !== null &&
    Number.isInteger(parentContext.limitTokens) &&
    parentContext.limitTokens > 0 &&
    sameAntigravityModel(telemetry.model, parentContext.model)
      ? { usedTokens: telemetry.usedTokens, limitTokens: parentContext.limitTokens }
      : null;
  const activeStep = state === 'working' ? telemetry.workingStep : null;
  const updatedAt = newerIsoTimestamp(dbLastModifiedTime, telemetry.lastCreatedAt);
  return { context, activeStep, updatedAt };
}
