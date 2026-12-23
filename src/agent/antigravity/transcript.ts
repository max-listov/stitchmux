import { basename, dirname } from 'node:path';
import {
  boundToolPayloadValue,
  extractToolSummary,
  toolInputMaxBytes,
} from '../../content/toolPayload.ts';
import type { MachineConfig, Session, TranscriptMessage } from '../../types.ts';
import { isRecord } from '../../util/record.ts';
import type { TranscriptAgent } from '../transcript/messageSchema.ts';
import { clip, DEFAULT_TEXT_LIMIT, str } from '../transcript/normalize.ts';
import { resultSummary } from '../transcript/toolSummary.ts';
import { NO_TURN, type ParseSource } from '../transcript/turns.ts';
import { AntigravityCompactionTracker, optionalNumber } from './compactionMetrics.ts';
import { antigravityManagedPath } from './managedPath.ts';
import { decodeAntigravityArgs } from './plan.ts';
import {
  ANTIGRAVITY_UUID_RE,
  querySubagentStatesById,
  type SubagentDbRow,
} from './subagentDb.ts';
import {
  antigravityChildTranscriptPath,
  antigravitySessionDataDir,
  extractSubagentConversationId,
} from './subagents.ts';
import { antigravityTurnMark } from './turns.ts';
import {
  createFullTranscriptLookup,
  isAntigravityContentTruncated,
  isAntigravityToolCallsTruncated,
  unwrapAntigravityUserInput,
} from './userInput.ts';

const SYSTEM_SENDER_RE =
  /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

/** Where Antigravity CLI writes a conversation's JSONL transcript under its data root. */
export function antigravityTranscriptPath(
  s: Pick<Session, 'nativeSession' | 'profile'>,
  m: Pick<MachineConfig, 'antigravityDataDir'>,
): string | null {
  const id = s.nativeSession?.id;
  if (!id) return null;
  return antigravityChildTranscriptPath(antigravitySessionDataDir(s, m), id);
}

function dataDirFromTranscriptPath(path: string | undefined): string | null {
  if (!path) return null;
  // `<dataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
  const brainDir = dirname(dirname(dirname(dirname(path))));
  if (basename(brainDir) !== 'brain') return null;
  return dirname(brainDir);
}

function parseUsage(raw: Record<string, unknown>): TranscriptMessage['usage'] {
  const input = optionalNumber(raw.input_tokens);
  const output = optionalNumber(raw.output_tokens);
  const cacheRead = optionalNumber(raw.cache_read_tokens);
  if (input === null && output === null && cacheRead === null) return null;
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: cacheRead ?? 0,
    cacheCreationTokens: 0,
  };
}

function toolCallName(call: Record<string, unknown>): string {
  return str(call.name) ?? str(call.tool_name) ?? 'tool';
}

function toolCallId(call: Record<string, unknown>, fallback: string): string {
  return str(call.id) ?? str(call.tool_call_id) ?? fallback;
}

function extractErrorText(entry: Record<string, unknown>): string | null {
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

/** Strip Antigravity's leading `Created At:` / `Completed At:` lines when summarizing a GENERIC result. */
export function stripTimestampHeaders(text: string): string {
  const lines = text.split('\n');
  let start = 0;
  while (start < lines.length) {
    const trimmed = lines[start]?.trim() ?? '';
    if (trimmed === '' || /^(?:Created At|Completed At):/i.test(trimmed)) start++;
    else break;
  }
  return lines.slice(start).join('\n');
}

function baseRecord(
  id: string,
  seq: number,
  createdAt: string | null,
  rawType: string,
  overrides: Partial<TranscriptMessage>,
): TranscriptMessage {
  return {
    id,
    seq,
    createdAt,
    role: 'system',
    kind: 'event',
    text: null,
    title: null,
    toolName: null,
    toolCallId: null,
    status: null,
    rawType,
    done: true,
    result: null,
    input: null,
    resultText: null,
    image: null,
    usage: null,
    doneAt: null,
    agent: null,
    ...overrides,
  };
}

interface PendingToolEntry {
  msg: TranscriptMessage;
  name: string;
  callId: string;
  decodedArgs: Record<string, unknown> | null;
}

/**
 * Parse Antigravity CLI `transcript.jsonl` lines into StitchMux's unified `TranscriptMessage[]`.
 *
 * Keeps line-based `seq` monotonic, decodes Antigravity's JSON-encoded `tool_calls[].args`,
 * populates concise tool target summaries on `text`, folds `type: "GENERIC"` tool outputs into
 * their corresponding `tool_call` entries (and enriches `invoke_subagent` `agent` metadata), and
 * parses `type: "SYSTEM_MESSAGE"` and `type: "CHECKPOINT"` entries instead of silently dropping them.
 */
export function parseAntigravityTranscript(
  lines: string[],
  startLine: number,
  textLimit = DEFAULT_TEXT_LIMIT,
  endLine?: number,
  baseLine = 1,
  source?: ParseSource,
): TranscriptMessage[] {
  let { turnId } = source?.turn ?? NO_TURN;
  const messages: TranscriptMessage[] = [];
  const pendingTools: PendingToolEntry[] = [];
  const spawnedById = new Map<string, TranscriptAgent>();
  const mentionedAgentIds = new Set<string>();
  const lastLine = endLine ?? baseLine + lines.length - 1;
  const dataDir = dataDirFromTranscriptPath(source?.path);
  const fullLookup = createFullTranscriptLookup(source?.path);
  const compactionTracker = new AntigravityCompactionTracker(
    startLine,
    baseLine,
    source?.path,
  );

  const buildAgentRecord = (
    id: string,
    opts: {
      type: string | null;
      description: string | null;
      model: string | null;
      startedAt: string | null;
      finishedAt: string | null;
    },
  ): TranscriptAgent => {
    mentionedAgentIds.add(id);
    const available =
      dataDir !== null &&
      antigravityManagedPath(
        dataDir,
        ['brain', id, '.system_generated', 'logs', 'transcript.jsonl'],
        'file',
      ) !== null;
    return {
      id,
      type: opts.type,
      description: opts.description,
      model: opts.model,
      state: 'running',
      startedAt: opts.startedAt,
      finishedAt: opts.finishedAt,
      toolCalls: null,
      usage: null,
      available,
    };
  };

  const push = (message: TranscriptMessage): void => {
    message.turnId = turnId;
    messages.push(message);
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = baseLine + i;
    if (lineNo < startLine || lineNo > lastLine) continue;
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
    const createdAt = str(entry.created_at);
    const rawStepIndex = optionalNumber(entry.step_index);
    const stepIndex = rawStepIndex ?? lineNo;
    const baseId = `agy-${stepIndex}`;
    const status = str(entry.status) === 'ERROR' ? 'error' : null;
    const model = str(entry.model)?.trim() || null;
    const answer = model === null ? {} : { model, provider: 'antigravity' };

    if (type === 'USER_INPUT') {
      pendingTools.length = 0;
      compactionTracker.onInterveningStep();
      const compactContent = str(entry.content);
      const rawContent = isAntigravityContentTruncated(entry)
        ? (fullLookup.content(lineNo, stepIndex, 'USER_INPUT') ?? compactContent)
        : compactContent;
      if (rawContent === null || rawContent === '') continue;
      const content = unwrapAntigravityUserInput(rawContent);
      const mark = antigravityTurnMark(rawContent, stepIndex, source?.steers);
      if (mark === null) continue;
      turnId = mark.kind === 'steer' ? (turnId ?? mark.turnId) : mark.turnId;
      push(
        baseRecord(baseId, lineNo, createdAt, type, {
          role: 'user',
          kind: 'message',
          text: clip(content, textLimit),
          status,
        }),
      );
      continue;
    }

    if (type === 'CHECKPOINT') {
      pendingTools.length = 0;
      const compactContent = str(entry.content);
      const content = isAntigravityContentTruncated(entry)
        ? (fullLookup.content(lineNo, stepIndex, 'CHECKPOINT') ?? compactContent)
        : compactContent;
      const done = str(entry.status) !== 'RUNNING';
      const compaction = compactionTracker.onCheckpoint(
        entry,
        rawStepIndex,
        createdAt,
        done,
      );
      push(
        baseRecord(baseId, lineNo, createdAt, type, {
          text: content === null || content === '' ? null : clip(content, textLimit),
          title: 'compaction-checkpoint',
          status,
          done,
          usage: parseUsage(entry),
          doneAt: done ? createdAt : null,
          compaction,
        }),
      );
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      compactionTracker.onInterveningStep();
      const compactContent = str(entry.content);
      const content = isAntigravityContentTruncated(entry)
        ? (fullLookup.content(lineNo, stepIndex, 'SYSTEM_MESSAGE') ?? compactContent)
        : compactContent;
      if (content === null || content === '') continue;
      const senderMatch = SYSTEM_SENDER_RE.exec(content);
      const senderId = senderMatch?.[1]?.toLowerCase() ?? null;
      let agent: TranscriptAgent | null = null;
      if (senderId !== null && ANTIGRAVITY_UUID_RE.test(senderId)) {
        const known = spawnedById.get(senderId);
        if (known !== undefined) {
          known.finishedAt = known.finishedAt ?? createdAt;
          agent = { ...known };
        } else {
          agent = buildAgentRecord(senderId, {
            type: null,
            description: null,
            model: null,
            startedAt: null,
            finishedAt: createdAt,
          });
        }
      }
      push(
        baseRecord(baseId, lineNo, createdAt, type, {
          text: clip(content, textLimit),
          title: 'system-message',
          status,
          agent,
        }),
      );
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      pendingTools.length = 0;
      compactionTracker.onPlannerResponse(entry, createdAt);
      const stepUsage = parseUsage(entry);
      const compactContent = str(entry.content);
      const content = isAntigravityContentTruncated(entry)
        ? (fullLookup.content(lineNo, stepIndex, 'PLANNER_RESPONSE') ?? compactContent)
        : compactContent;
      const hasTextContent = content !== null && content.trim() !== '';

      const compactToolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      const toolCalls = isAntigravityToolCallsTruncated(entry)
        ? (fullLookup.toolCalls(lineNo, stepIndex) ?? compactToolCalls)
        : compactToolCalls;

      let usageAttached = false;
      const thinking = str(entry.thinking);
      let thinkingMsg: TranscriptMessage | null = null;
      if (thinking && thinking.trim() !== '') {
        thinkingMsg = baseRecord(`${baseId}:thinking`, lineNo, createdAt, type, {
          role: 'assistant',
          kind: 'thinking',
          ...answer,
          text: clip(thinking, textLimit),
        });
        push(thinkingMsg);
      }
      for (let t = 0; t < toolCalls.length; t++) {
        const call = toolCalls[t];
        if (!isRecord(call)) continue;
        const name = toolCallName(call);
        const callId = toolCallId(call, `${baseId}:tool:${t}`);
        const rawArgs = call.arguments ?? call.args ?? call.input;
        const decodedArgs =
          rawArgs === undefined ? undefined : decodeAntigravityArgs(rawArgs);
        const argsRec = isRecord(decodedArgs) ? decodedArgs : null;
        const summary = extractToolSummary(name, decodedArgs);
        const boundedInput =
          decodedArgs === undefined
            ? null
            : boundToolPayloadValue(decodedArgs, toolInputMaxBytes(name)).text;
        // When a PLANNER_RESPONSE carries no text message (e.g. tool-only step right after
        // CHECKPOINT), attach its usage once to the first emitted tool_call so context telemetry
        // is preserved without double-counting parallel tool calls.
        const toolUsage = !hasTextContent && !usageAttached ? stepUsage : null;
        if (toolUsage !== null) usageAttached = true;
        const msg = baseRecord(callId, lineNo, createdAt, type, {
          role: 'tool',
          kind: 'tool_call',
          ...answer,
          text: summary === null ? null : clip(summary, textLimit),
          title: name,
          toolName: name,
          toolCallId: callId,
          status,
          done: false,
          input: boundedInput,
          usage: toolUsage,
        });
        push(msg);
        pendingTools.push({ msg, name, callId, decodedArgs: argsRec });
      }
      if (hasTextContent) {
        push(
          baseRecord(`${baseId}:text`, lineNo, createdAt, type, {
            role: 'assistant',
            kind: 'message',
            text: clip(content, textLimit),
            status,
            usage: stepUsage,
            ...answer,
          }),
        );
      } else if (!usageAttached && thinkingMsg !== null && stepUsage !== null) {
        thinkingMsg.usage = stepUsage;
      }
      continue;
    }

    if (type === 'GENERIC') {
      compactionTracker.onInterveningStep();
      const rawOutput = extractErrorText(entry) ?? '';
      const isError =
        str(entry.status) === 'ERROR' ||
        (entry.error !== undefined && entry.error !== null && entry.error !== '');
      const explicitCallId = str(entry.tool_call_id) ?? str(entry.call_id);
      let pendingIdx = -1;
      if (explicitCallId !== null) {
        pendingIdx = pendingTools.findIndex((item) => item.callId === explicitCallId);
      }
      if (pendingIdx < 0 && pendingTools.length > 0) pendingIdx = 0;
      const pending = pendingIdx >= 0 ? pendingTools.splice(pendingIdx, 1)[0] : undefined;

      if (pending !== undefined) {
        const cleaned = stripTimestampHeaders(rawOutput);
        pending.msg.done = true;
        pending.msg.doneAt = createdAt;
        pending.msg.status = isError ? 'error' : null;
        pending.msg.result = resultSummary(
          pending.name,
          pending.decodedArgs,
          cleaned,
          isError,
        );
        pending.msg.resultText = rawOutput === '' ? null : clip(rawOutput, textLimit);
        if (pending.name === 'invoke_subagent') {
          const childId = extractSubagentConversationId(rawOutput);
          if (childId !== null) {
            const agent = buildAgentRecord(childId, {
              type:
                str(pending.decodedArgs?.TypeName) ?? str(pending.decodedArgs?.typeName),
              description:
                str(pending.decodedArgs?.Role) ?? str(pending.decodedArgs?.role),
              model: str(pending.decodedArgs?.Model) ?? str(pending.decodedArgs?.model),
              startedAt: pending.msg.createdAt,
              finishedAt: null,
            });
            pending.msg.agent = agent;
            spawnedById.set(childId, agent);
          }
        }
      } else if (rawOutput !== '') {
        // Standalone GENERIC at the start of a sliced window whose PLANNER_RESPONSE lies earlier.
        push({
          id: baseId,
          seq: lineNo,
          createdAt,
          role: 'tool',
          kind: 'tool_result',
          text: clip(rawOutput, textLimit),
          title: 'tool result',
          toolName: null,
          toolCallId: explicitCallId,
          status: isError ? 'error' : null,
          rawType: type,
          done: true,
          result: isError ? 'error' : 'ok',
          input: null,
          resultText: clip(rawOutput, textLimit),
          image: null,
          usage: null,
          doneAt: createdAt,
          agent: null,
        });
      }
      continue;
    }

    if (type === 'ERROR_MESSAGE') {
      compactionTracker.onInterveningStep();
      const content = extractErrorText(entry);
      if (!content) continue;
      push({
        id: baseId,
        seq: lineNo,
        createdAt,
        role: 'system',
        kind: 'event',
        text: clip(content, textLimit),
        title: 'error',
        toolName: null,
        toolCallId: null,
        status: 'error',
        rawType: type,
        done: true,
        result: 'error',
        input: null,
        resultText: null,
        image: null,
        usage: null,
        doneAt: null,
        agent: null,
      });
    }
  }

  // Enrich spawned/referenced `TranscriptAgent` records from SQLite in one single read when available.
  if (dataDir !== null && mentionedAgentIds.size > 0) {
    const states: Map<string, SubagentDbRow> = querySubagentStatesById(dataDir, [
      ...mentionedAgentIds,
    ]);
    for (const msg of messages) {
      if (msg.agent === null) continue;
      const row = states.get(msg.agent.id);
      if (row === undefined) continue;
      const finishedInDb =
        row.state === 'killed' ||
        (row.state === 'idle' &&
          ((row.stepCount ?? 0) > 0 || msg.agent.finishedAt !== null));
      msg.agent = {
        ...msg.agent,
        state: finishedInDb ? 'finished' : 'running',
        ...(row.agentName && msg.agent.type === null ? { type: row.agentName } : {}),
      };
    }
  }

  return messages;
}
