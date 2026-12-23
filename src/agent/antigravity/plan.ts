import { existsSync, readFileSync } from 'node:fs';
import type { ExecutorPlanDelta } from 'stitchkit/agent-executor';
import type {
  PlanStep,
  PlanStepStatus,
  RuntimePlan,
} from '../../runtime/projectionSchema.ts';
import { isRecord } from '../../util/record.ts';
import { str } from '../transcript/normalize.ts';

const MAX_PLAN_STEPS = 32;
const MAX_STEP_TITLE_CHARS = 256;

const JSON_SCALAR_OR_CONTAINER_RE =
  /^(?:"[\s\S]*"|\{[\s\S]*\}|\[[\s\S]*\]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

function decodeSingleJsonProperty(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed === '' || !JSON_SCALAR_OR_CONTAINER_RE.test(trimmed)) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * Decode Antigravity `tool_calls[].args` values.
 *
 * Antigravity CLI `transcript.jsonl` commonly stores each property inside `args` as its own
 * JSON-encoded string (e.g. `{ Path: "\"/a/b.ts\"", steps: "[{\"title\":...}]" }`), and some
 * producers stringify the whole `args` object once or twice. Unwrap up to two outer JSON string
 * layers, then decode each JSON-encoded property value once so plain strings stay intact.
 */
export function decodeAntigravityArgs(raw: unknown): unknown {
  if (raw === undefined || raw === null) return raw;
  let current = raw;
  for (let depth = 0; depth < 2 && typeof current === 'string'; depth++) {
    const trimmed = current.trim();
    if (trimmed === '') break;
    try {
      current = JSON.parse(trimmed);
    } catch {
      break;
    }
  }
  if (!isRecord(current)) return current;
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    decoded[key] = decodeSingleJsonProperty(value);
  }
  return decoded;
}

/** Normalize Antigravity `update_steps` and ACP `plan` statuses into the unified plan vocabulary. */
function normalizePlanStatus(raw: unknown): PlanStepStatus | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/-/g, '_');
  switch (key) {
    case 'done':
    case 'completed':
    case 'complete':
    case 'finished':
      return 'completed';
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
      return 'in_progress';
    case 'pending':
    case 'todo':
    case 'queued':
    case 'not_started':
      return 'pending';
    case 'skipped':
    case 'cancelled':
    case 'canceled':
      return 'skipped';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return null;
  }
}

function parseStepList(rawList: unknown): PlanStep[] | null {
  if (!Array.isArray(rawList)) return null;
  const steps: PlanStep[] = [];
  for (const item of rawList) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    if (!isRecord(item)) continue;
    const rawTitle = str(item.title) ?? str(item.content) ?? str(item.description);
    if (rawTitle === null) continue;
    const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, MAX_STEP_TITLE_CHARS);
    if (title === '') continue;
    const status = normalizePlanStatus(item.status);
    if (status === null) continue;
    steps.push({ title, status });
  }
  return steps;
}

/** Extract a bounded `RuntimePlan` from an `update_steps` tool input payload. */
export function extractPlanFromUpdateSteps(
  input: unknown,
  updatedAt?: string,
): RuntimePlan | null {
  const decoded = decodeAntigravityArgs(input);
  if (!isRecord(decoded)) return null;
  const steps = parseStepList(decoded.steps);
  if (steps === null) return null;
  const ts = updatedAt && !Number.isNaN(Date.parse(updatedAt)) ? updatedAt : undefined;
  return ts === undefined ? { steps } : { steps, updatedAt: ts };
}

/**
 * Map a structured `ExecutorPlanDelta` emitted by `stitchkit/agent-executor/acp` onto `RuntimePlan`.
 * Used alongside `update_steps` tool calls when an ACP agent emits native `plan`/`plan_update`/`plan_removed`.
 */
export function extractPlanFromExecutorDelta(
  delta: ExecutorPlanDelta,
  updatedAt?: string,
): { kind: 'set'; plan: RuntimePlan } | { kind: 'remove' } | null {
  if (delta.action === 'remove') return { kind: 'remove' };
  const steps = parseStepList(delta.entries);
  if (steps === null) return null;
  const ts = updatedAt && !Number.isNaN(Date.parse(updatedAt)) ? updatedAt : undefined;
  return { kind: 'set', plan: ts === undefined ? { steps } : { steps, updatedAt: ts } };
}

/**
 * Restore the latest `update_steps` checklist from an Antigravity `transcript.jsonl` on resume.
 * Scans from the end of the file so recovery stops at the newest valid plan immediately.
 */
export function restoreAntigravityPlanFromTranscript(
  path: string | null,
): RuntimePlan | null {
  if (path === null || !existsSync(path)) return null;
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const rawLine = lines[i]?.trim();
    if (!rawLine?.includes('update_steps')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.type !== 'PLANNER_RESPONSE') continue;
    const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    const createdAt = str(entry.created_at) ?? undefined;
    for (let t = toolCalls.length - 1; t >= 0; t--) {
      const call = toolCalls[t];
      if (!isRecord(call)) continue;
      const name = str(call.name) ?? str(call.tool_name);
      if (name !== 'update_steps') continue;
      const plan = extractPlanFromUpdateSteps(
        call.arguments ?? call.args ?? call.input,
        createdAt,
      );
      if (plan !== null) return plan;
    }
  }
  return null;
}
