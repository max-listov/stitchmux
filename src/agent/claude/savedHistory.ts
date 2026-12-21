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
import { nativeTranscriptPath } from '../../context/claude.ts';
import { readManagedRuntimeStatus } from '../../runtime/status.ts';
import { readSteeringJournal } from '../../steering/store.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { flattenContent, isRecord, rec, str } from '../transcript/normalize.ts';
import { contentItems } from './content.ts';
import { usageOf } from './transcript.ts';

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_ASSISTANT_CHARS = 16_000;
const MAX_THINKING_CHARS = 4_000;
const MAX_HISTORY_TOOL_BYTES = 512;
const TASK_NOTIFICATION_RE = /^\s*<task-notification>/;

interface ClaudeMessageUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

function buildClaudeUsageBody(steps: ReadonlyMap<string, ClaudeMessageUsage>): string | null {
  if (steps.size === 0) return null;
  let uncachedInput = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  for (const step of steps.values()) {
    uncachedInput += step.inputTokens;
    outputTokens += step.outputTokens;
    cacheReadTokens += step.cacheReadTokens;
    cacheCreationTokens += step.cacheCreationTokens;
  }
  const inputTokens = uncachedInput + cacheReadTokens + cacheCreationTokens;
  if (inputTokens === 0 && outputTokens === 0) return null;
  return JSON.stringify({
    scope: 'run',
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens: cacheReadTokens,
    cacheCreationInputTokens: cacheCreationTokens,
    reasoningOutputTokens: null,
  });
}

function validIso(raw: string | null, fallback: string): string {
  if (raw !== null && Number.isFinite(Date.parse(raw))) {
    return new Date(raw).toISOString();
  }
  return fallback;
}

function compactTool(
  callId: string,
  name: string,
  rawInput: unknown,
  outcome: ToolObservation['outcome'],
): ToolObservation {
  const summary = extractToolSummary(name, rawInput);
  const kind = inferToolKind(name);
  const locations = extractToolLocations(rawInput);
  const input =
    rawInput === undefined || rawInput === null
      ? { text: null, truncated: false }
      : boundToolPayloadValue(rawInput, MAX_HISTORY_TOOL_BYTES);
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
  };
}

/**
 * Replay a native Claude JSONL transcript into `RecordedNativeHistory`.
 * Preserves assistant replies, thinking summaries, tool calls/results, and `messageId → turnId`
 * bindings across supervisor restarts and `ContentBuffer` evictions.
 */
export function buildClaudeSavedHistory(
  lines: readonly string[],
  options: {
    readonly activeTurnId?: string | null;
    readonly steerTurns?: ReadonlyMap<string, string>;
  } = {},
): SavedHistoryResult {
  const collector = createSavedHistoryCollector();
  const activeTurnId = options.activeTurnId ?? null;
  const steerTurns = options.steerTurns;
  let currentTurnId: string | null = null;
  let hasTurnOutput = false;
  let turnUsageSteps = new Map<string, ClaudeMessageUsage>();
  let lastTurnAt = new Date(0).toISOString();

  function emitTurnUsage(): void {
    if (currentTurnId === null) return;
    const body = buildClaudeUsageBody(turnUsageSteps);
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
      status: 'completed',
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
    const entryType = str(entry.type);
    if (entryType === 'attachment') {
      const attachment = rec(entry.attachment);
      if (attachment && str(attachment.type) === 'queued_command') {
        const sourceUuid = str(attachment.source_uuid);
        if (sourceUuid !== null) {
          const targetTurnId = currentTurnId ?? steerTurns?.get(sourceUuid) ?? null;
          if (targetTurnId !== null) {
            collector.bind(`steer:${sourceUuid}`, targetTurnId);
            lastTurnAt = validIso(str(entry.timestamp), lastTurnAt);
          }
        }
      }
      continue;
    }
    if (entryType !== 'user' && entryType !== 'assistant') continue;
    const at = validIso(str(entry.timestamp), lastTurnAt);
    const entryUuid = str(entry.uuid) ?? `claude-line-${i + 1}`;
    const items = contentItems(entry);

    if (entryType === 'user') {
      const toolResults = items.filter((raw) => isRecord(raw) && str(raw.type) === 'tool_result');
      for (const raw of toolResults) {
        const item = rec(raw);
        const callId = str(item?.tool_use_id);
        if (!item || !callId) continue;
        const prior = collector.get(callId);
        if (prior?.tool) {
          const text = flattenContent(item.content)?.trim() ?? '';
          const bounded =
            text === ''
              ? { text: null, truncated: false }
              : boundToolPayloadValue(text, MAX_HISTORY_TOOL_BYTES);
          collector.push({
            ...prior,
            at,
            tool: {
              ...prior.tool,
              outcome: item.is_error === true ? 'failed' : 'succeeded',
              ...(bounded.text !== null ? { output: bounded.text } : {}),
              ...(bounded.truncated ? { outputTruncated: true } : {}),
            },
          });
        }
      }

      if (entry.isMeta === true) continue;
      const nonToolItems = items.filter((raw) => isRecord(raw) && str(raw.type) !== 'tool_result');
      if (nonToolItems.length === 0) continue;
      const userText = nonToolItems
        .map((raw) => (isRecord(raw) && str(raw.type) === 'text' ? (str(raw.text) ?? '') : ''))
        .join('\n')
        .trim();
      if (TASK_NOTIFICATION_RE.test(userText)) continue;

      const envelope = userText !== '' ? parseTranscriptMessageEnvelope(userText) : null;
      const uuid = str(entry.uuid);
      const mergedUuids = Array.isArray(entry.mergedSendUuids)
        ? entry.mergedSendUuids.filter((item): item is string => typeof item === 'string')
        : [];
      const matchedSteerTurn =
        (uuid !== null ? steerTurns?.get(uuid) : undefined) ??
        (envelope?.messageId ? steerTurns?.get(envelope.messageId) : undefined) ??
        mergedUuids.map((id) => steerTurns?.get(id)).find((turn) => turn !== undefined);
      if (matchedSteerTurn !== undefined) {
        const targetTurnId: string = currentTurnId ?? matchedSteerTurn;
        currentTurnId = targetTurnId;
        lastTurnAt = at;
        if (uuid !== null && steerTurns?.has(uuid)) {
          collector.bind(`steer:${uuid}`, targetTurnId);
        }
        if (envelope?.messageId && steerTurns?.has(envelope.messageId)) {
          collector.bind(`steer:${envelope.messageId}`, targetTurnId);
        }
        for (const mergedId of mergedUuids) {
          if (steerTurns?.has(mergedId)) collector.bind(`steer:${mergedId}`, targetTurnId);
          else if (mergedId !== uuid) collector.bind(mergedId, targetTurnId);
        }
        continue;
      }

      finishCurrentTurn();
      const nextTurnId = uuid ?? envelope?.messageId ?? `claude-turn-${i + 1}`;
      currentTurnId = nextTurnId;
      hasTurnOutput = false;
      turnUsageSteps = new Map();
      lastTurnAt = at;
      if (uuid !== null) collector.bind(uuid, nextTurnId);
      if (envelope?.messageId && envelope.messageId !== uuid) {
        collector.bind(envelope.messageId, nextTurnId);
      }
      for (const mergedId of mergedUuids) {
        if (mergedId !== uuid) collector.bind(mergedId, nextTurnId);
      }
      continue;
    }

    // Assistant message
    const messageRec = rec(entry.message);
    const model = str(messageRec?.model);
    if (model === '<synthetic>') continue;
    const turnId: string = currentTurnId ?? `claude-turn-${i + 1}`;
    currentTurnId = turnId;
    lastTurnAt = at;
    if (model !== null && model.trim() !== '') {
      collector.recordTurnModel(turnId, model, 'claude');
    }
    const parsedUsage = usageOf(entry);
    if (parsedUsage !== null) {
      const msgKey = str(messageRec?.id) ?? entryUuid;
      turnUsageSteps.set(msgKey, {
        inputTokens: parsedUsage.inputTokens ?? 0,
        outputTokens: parsedUsage.outputTokens ?? 0,
        cacheReadTokens: parsedUsage.cacheReadTokens ?? 0,
        cacheCreationTokens: parsedUsage.cacheCreationTokens ?? 0,
      });
    }

    items.forEach((raw, idx) => {
      const item = rec(raw);
      if (!item) return;
      const kind = str(item.type);
      if (kind === 'thinking') {
        const thinking = str(item.thinking);
        if (!thinking || thinking.trim() === '') return;
        const text = thinking.slice(0, MAX_THINKING_CHARS);
        const totalBytes = Buffer.byteLength(thinking);
        collector.push({
          ...baseSavedRecord(turnId, `${entryUuid}:thinking:${idx}`, at),
          kind: 'reasoning-summary',
          operation: 'replace',
          text,
          totalBytes,
          omittedBytes: Math.max(0, totalBytes - Buffer.byteLength(text)),
          complete: text === thinking,
        });
        hasTurnOutput = true;
        return;
      }
      if (kind === 'tool_use') {
        const callId = (str(item.id) ?? `${entryUuid}:tool:${idx}`).slice(0, 256);
        const name = observedToolName((str(item.name) ?? 'tool').slice(0, 128)) ?? 'tool';
        collector.push({
          ...baseSavedRecord(turnId, callId, at),
          kind: 'tool',
          operation: 'lifecycle',
          status: 'completed',
          tool: compactTool(callId, name, item.input, 'succeeded'),
        });
        hasTurnOutput = true;
        return;
      }
      if (kind === 'text') {
        const content = str(item.text);
        if (!content || content.trim() === '') return;
        const text = content.slice(0, MAX_ASSISTANT_CHARS);
        const totalBytes = Buffer.byteLength(content);
        collector.push({
          ...baseSavedRecord(turnId, `${entryUuid}:text:${idx}`, at),
          kind: 'assistant',
          operation: 'replace',
          text,
          totalBytes,
          omittedBytes: Math.max(0, totalBytes - Buffer.byteLength(text)),
          complete: text === content,
        });
        hasTurnOutput = true;
      }
    });
  }

  finishCurrentTurn();
  return collector.read();
}

export async function readClaudeSavedHistory(
  m: MachineConfig,
  session: Session,
  signal?: AbortSignal,
): Promise<SavedHistoryResult> {
  signal?.throwIfAborted();
  let path: string;
  try {
    path = nativeTranscriptPath(session, m);
  } catch {
    return { bindings: [], records: [], omitted: 0 };
  }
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
    for (const op of journal.operations) {
      steerTurns.set(op.receipt.operationId, op.receipt.turnId);
    }
  } catch {
    /* Steering journal is optional metadata for steer reconciliation. */
  }
  return buildClaudeSavedHistory(raw.split('\n'), { activeTurnId, steerTurns });
}
