import { lstatSync, readFileSync } from 'node:fs';
import { parseTranscriptMessageEnvelope } from '../../chat/envelope.ts';
import {
  baseSavedRecord,
  createSavedHistoryCollector,
  type SavedHistoryResult,
} from '../../content/savedHistoryCollector.ts';
import {
  boundToolPayloadValue,
  extractToolLocations,
  extractToolSummary,
  inferToolKind,
} from '../../content/toolPayload.ts';
import { observedToolName, type ToolObservation } from '../../content/toolSchema.ts';
import { readManagedRuntimeStatus } from '../../runtime/status.ts';
import { readSteeringJournal } from '../../steering/store.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { isRecord, str } from '../transcript/normalize.ts';
import { optionalNumber } from './compactionMetrics.ts';
import { decodeAntigravityArgs } from './plan.ts';
import { antigravityTranscriptPath, stripTimestampHeaders } from './transcript.ts';
import {
  createFullTranscriptLookup,
  isAntigravityContentTruncated,
  isAntigravityToolCallsTruncated,
  unwrapAntigravityUserInput,
} from './userInput.ts';

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_ASSISTANT_CHARS = 16_000;
const MAX_THINKING_CHARS = 4_000;
const MAX_HISTORY_TOOL_BYTES = 512;

interface PendingTool {
  readonly callId: string;
  readonly name: string;
  readonly turnId: string;
}

interface TurnUsageTotals {
  seenSteps: Set<number>;
  hasInput: boolean;
  hasCacheRead: boolean;
  hasCacheWrite: boolean;
  hasOutput: boolean;
  hasReasoning: boolean;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

function emptyTurnUsage(): TurnUsageTotals {
  return {
    seenSteps: new Set(),
    hasInput: false,
    hasCacheRead: false,
    hasCacheWrite: false,
    hasOutput: false,
    hasReasoning: false,
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
  };
}

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function accumulateTurnUsage(
  totals: TurnUsageTotals,
  entry: Record<string, unknown>,
  stepIndex: number,
): void {
  if (totals.seenSteps.has(stepIndex)) return;
  totals.seenSteps.add(stepIndex);
  const inputTokens = nonNegInt(entry.input_tokens);
  const cacheReadTokens = nonNegInt(entry.cache_read_tokens);
  const outputTokens = nonNegInt(entry.output_tokens);
  const cacheWriteTokens =
    nonNegInt(entry.cache_write_tokens) ?? nonNegInt(entry.cache_creation_input_tokens);
  const reasoningTokens = nonNegInt(entry.thought_tokens) ?? nonNegInt(entry.reasoning_tokens);
  if (inputTokens !== null) {
    totals.hasInput = true;
    totals.uncachedInput += inputTokens;
  }
  if (cacheReadTokens !== null) {
    totals.hasCacheRead = true;
    totals.cacheRead += cacheReadTokens;
  }
  if (cacheWriteTokens !== null) {
    totals.hasCacheWrite = true;
    totals.cacheWrite += cacheWriteTokens;
  }
  if (outputTokens !== null) {
    totals.hasOutput = true;
    totals.output += outputTokens;
  }
  if (reasoningTokens !== null) {
    totals.hasReasoning = true;
    totals.reasoning += reasoningTokens;
  }
}

function buildUsageBody(totals: TurnUsageTotals): string | null {
  if (!totals.hasInput && !totals.hasCacheRead && !totals.hasOutput && !totals.hasCacheWrite) {
    return null;
  }
  const inputTokens =
    totals.hasInput || totals.hasCacheRead ? totals.uncachedInput + totals.cacheRead : null;
  const cachedInputTokens = totals.hasCacheRead ? totals.cacheRead : null;
  const cacheCreationInputTokens = totals.hasCacheWrite ? totals.cacheWrite : null;
  const outputTokens = totals.hasOutput ? totals.output : null;
  const reasoningOutputTokens = totals.hasReasoning ? totals.reasoning : null;
  const totalTokens =
    inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  return JSON.stringify({
    scope: 'run',
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningOutputTokens,
  });
}

function validIso(raw: string | null, fallback: string): string {
  if (raw !== null && Number.isFinite(Date.parse(raw))) {
    return new Date(raw).toISOString();
  }
  return fallback;
}

function extractErrorText(entry: Record<string, unknown>): string | null {
  const direct = str(entry.content) ?? str(entry.message) ?? str(entry.error);
  if (direct !== null && direct !== '') return direct;
  if (isRecord(entry.error)) {
    const nested = str(entry.error.message) ?? str(entry.error.error);
    if (nested !== null && nested !== '') return nested;
  }
  return null;
}

function compactToolObservation(
  callId: string,
  name: string,
  decodedArgs: unknown,
  outcome: ToolObservation['outcome'],
  rawOutput?: string,
): ToolObservation {
  const summary = extractToolSummary(name, decodedArgs);
  const kind = inferToolKind(name);
  const locations = extractToolLocations(decodedArgs);
  const input =
    decodedArgs === undefined
      ? { text: null, truncated: false }
      : boundToolPayloadValue(decodedArgs, MAX_HISTORY_TOOL_BYTES);
  const output =
    rawOutput === undefined
      ? { text: null, truncated: false }
      : boundToolPayloadValue(rawOutput, MAX_HISTORY_TOOL_BYTES);
  return {
    callId,
    name,
    lifecycle: 'completed',
    outcome,
    exitCode: null,
    ...(summary !== null ? { summary } : {}),
    ...(kind !== null ? { kind } : {}),
    ...(locations.length > 0 ? { locations } : {}),
    ...(input.text !== null ? { input: input.text } : {}),
    ...(input.truncated ? { inputTruncated: true } : {}),
    ...(output.text !== null ? { output: output.text } : {}),
    ...(output.truncated ? { outputTruncated: true } : {}),
  };
}

/**
 * Replay an Antigravity session's durable `transcript.jsonl` into `RecordedNativeHistory`.
 * Preserves per-turn assistant replies, tool observations, thinking summaries, and `messageId → turnId`
 * bindings across supervisor restarts and `ContentBuffer` ring-buffer evictions.
 */
export function buildAntigravitySavedHistory(
  lines: readonly string[],
  options: {
    readonly sourcePath?: string;
    readonly activeTurnId?: string | null;
    readonly steerTurns?: ReadonlyMap<string, string>;
  } = {},
): SavedHistoryResult {
  const collector = createSavedHistoryCollector();
  const fullLookup = createFullTranscriptLookup(options.sourcePath);
  const pendingTools: PendingTool[] = [];
  const activeTurnId = options.activeTurnId ?? null;
  const steerTurns = options.steerTurns;
  let currentTurnId: string | null = null;
  let hasTurnOutput = false;
  let turnFailed = false;
  let turnUsage = emptyTurnUsage();
  let lastTurnAt = new Date(0).toISOString();

  function emitTurnUsage(): void {
    if (currentTurnId === null) return;
    const body = buildUsageBody(turnUsage);
    if (body === null) return;
    collector.push({
      ...baseSavedRecord(currentTurnId, `${currentTurnId}:usage`, lastTurnAt),
      kind: 'usage',
      operation: 'lifecycle',
      status: 'updated',
      text: body,
      totalBytes: Buffer.byteLength(body),
    });
  }

  function finishCurrentTurn(): void {
    if (currentTurnId === null || !hasTurnOutput) return;
    emitTurnUsage();
    if (currentTurnId === activeTurnId) return;
    collector.push({
      ...baseSavedRecord(currentTurnId, `${currentTurnId}:end`, lastTurnAt),
      kind: 'terminal',
      operation: 'lifecycle',
      status: turnFailed ? 'failed' : 'completed',
    });
  }

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]?.trim();
    if (!rawLine) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const type = str(entry.type);
    const lineNo = i + 1;
    const stepIndex = optionalNumber(entry.step_index) ?? lineNo;
    const at = validIso(str(entry.created_at), lastTurnAt);

    if (type === 'USER_INPUT') {
      pendingTools.length = 0;
      const compactContent = str(entry.content);
      const rawContent = isAntigravityContentTruncated(entry)
        ? (fullLookup.content(lineNo, stepIndex, 'USER_INPUT') ?? compactContent)
        : compactContent;
      if (rawContent === null || rawContent === '') continue;
      const unwrapped = unwrapAntigravityUserInput(rawContent);
      if (unwrapped === '') continue;
      const envelope = parseTranscriptMessageEnvelope(unwrapped);
      const msgId = envelope?.messageId ?? null;
      const steeredTurn = msgId !== null ? steerTurns?.get(msgId) : undefined;
      if (steeredTurn !== undefined && msgId !== null) {
        collector.bind(`steer:${msgId}`, steeredTurn);
        currentTurnId = steeredTurn;
        lastTurnAt = at;
        continue;
      }
      finishCurrentTurn();
      const nextTurnId = msgId ?? `agy-turn-${stepIndex}`;
      currentTurnId = nextTurnId;
      hasTurnOutput = false;
      turnFailed = false;
      turnUsage = emptyTurnUsage();
      lastTurnAt = at;
      if (msgId !== null) collector.bind(msgId, nextTurnId);
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      pendingTools.length = 0;
      const turnId: string = currentTurnId ?? `agy-turn-${stepIndex}`;
      currentTurnId = turnId;
      lastTurnAt = at;
      accumulateTurnUsage(turnUsage, entry, stepIndex);
      const model = str(entry.model);
      if (model !== null && model.trim() !== '') {
        collector.recordTurnModel(turnId, model, 'antigravity');
      }

      const thinking = str(entry.thinking);
      if (thinking !== null && thinking.trim() !== '') {
        const text = thinking.slice(0, MAX_THINKING_CHARS);
        const totalBytes = Buffer.byteLength(thinking);
        collector.push({
          ...baseSavedRecord(turnId, `agy-${stepIndex}:thinking`, at),
          kind: 'reasoning-summary',
          operation: 'replace',
          text,
          totalBytes,
          omittedBytes: Math.max(0, totalBytes - Buffer.byteLength(text)),
          complete: text === thinking,
        });
        hasTurnOutput = true;
      }

      const compactCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      const toolCalls = isAntigravityToolCallsTruncated(entry)
        ? (fullLookup.toolCalls(lineNo, stepIndex) ?? compactCalls)
        : compactCalls;
      for (let t = 0; t < toolCalls.length; t += 1) {
        const call = toolCalls[t];
        if (!isRecord(call)) continue;
        const rawName = str(call.name) ?? str(call.tool_name) ?? 'tool';
        const name = observedToolName(rawName.slice(0, 128)) ?? 'tool';
        const callId = (
          str(call.id) ??
          str(call.tool_call_id) ??
          `agy-${stepIndex}:tool:${t}`
        ).slice(0, 256);
        const rawArgs = call.arguments ?? call.args ?? call.input;
        const decodedArgs = rawArgs === undefined ? undefined : decodeAntigravityArgs(rawArgs);
        collector.push({
          ...baseSavedRecord(turnId, callId, at),
          kind: 'tool',
          operation: 'lifecycle',
          status: 'completed',
          tool: compactToolObservation(callId, name, decodedArgs, 'succeeded'),
        });
        pendingTools.push({ callId, name, turnId });
        hasTurnOutput = true;
      }

      const compactContent = str(entry.content);
      const content = isAntigravityContentTruncated(entry)
        ? (fullLookup.content(lineNo, stepIndex, 'PLANNER_RESPONSE') ?? compactContent)
        : compactContent;
      if (content !== null && content.trim() !== '') {
        const text = content.slice(0, MAX_ASSISTANT_CHARS);
        const totalBytes = Buffer.byteLength(content);
        collector.push({
          ...baseSavedRecord(turnId, `agy-${stepIndex}:text`, at),
          kind: 'assistant',
          operation: 'replace',
          text,
          totalBytes,
          omittedBytes: Math.max(0, totalBytes - Buffer.byteLength(text)),
          complete: text === content,
        });
        hasTurnOutput = true;
      }
      continue;
    }

    if (type === 'GENERIC') {
      lastTurnAt = at;
      const rawOutput = extractErrorText(entry) ?? '';
      const isError =
        str(entry.status) === 'ERROR' ||
        (entry.error !== undefined && entry.error !== null && entry.error !== '');
      const explicitCallId = str(entry.tool_call_id) ?? str(entry.call_id);
      let idx =
        explicitCallId !== null
          ? pendingTools.findIndex((item) => item.callId === explicitCallId)
          : -1;
      if (idx < 0 && pendingTools.length > 0) idx = 0;
      const pending = idx >= 0 ? pendingTools.splice(idx, 1)[0] : undefined;
      if (pending !== undefined) {
        const prior = collector.get(pending.callId);
        if (prior?.tool) {
          const cleaned = stripTimestampHeaders(rawOutput).trim();
          const bounded =
            cleaned === ''
              ? { text: null, truncated: false }
              : boundToolPayloadValue(cleaned, MAX_HISTORY_TOOL_BYTES);
          collector.push({
            ...prior,
            at,
            tool: {
              ...prior.tool,
              outcome: isError ? 'failed' : 'succeeded',
              ...(bounded.text !== null ? { output: bounded.text } : {}),
              ...(bounded.truncated ? { outputTruncated: true } : {}),
            },
          });
        }
      }
      continue;
    }

    if (type === 'ERROR_MESSAGE' && currentTurnId !== null) {
      turnFailed = true;
      lastTurnAt = at;
    }
  }

  finishCurrentTurn();
  return collector.read();
}

export async function readAntigravitySavedHistory(
  m: MachineConfig,
  session: Session,
  signal?: AbortSignal,
): Promise<SavedHistoryResult> {
  signal?.throwIfAborted();
  const path = antigravityTranscriptPath(session, m);
  if (path === null) return { bindings: [], records: [], omitted: 0 };
  let raw: string;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) {
      return { bindings: [], records: [], omitted: 0 };
    }
    raw = readFileSync(path, 'utf8');
  } catch {
    return { bindings: [], records: [], omitted: 0 };
  }
  signal?.throwIfAborted();
  const status = readManagedRuntimeStatus(m, session);
  const liveTurn = status.status === 'live' ? status.snapshot?.turn : null;
  const activeTurnId = liveTurn?.status === 'inProgress' ? liveTurn.id : null;
  const steerTurns = new Map<string, string>();
  try {
    const journal = readSteeringJournal(m, session);
    if (journal) {
      for (const op of journal.operations) {
        steerTurns.set(op.receipt.operationId, op.receipt.turnId);
      }
    }
  } catch {
    /* Steering journal is optional metadata for steer reconciliation. */
  }
  return buildAntigravitySavedHistory(raw.split('\n'), {
    sourcePath: path,
    activeTurnId,
    steerTurns,
  });
}
