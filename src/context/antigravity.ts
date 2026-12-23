import { existsSync, readFileSync } from 'node:fs';
import { resolveAntigravityToolOutcome } from '../agent/antigravity/toolExitCode.ts';
import {
  antigravityTranscriptPath,
  parseAntigravityTranscript,
} from '../agent/antigravity/transcript.ts';
import { buildToolPayload } from '../content/toolPayload.ts';
import { observedToolName } from '../content/toolSchema.ts';
import { refusals } from '../control/schema/refusals.ts';
import { steeredTurns } from '../steering/store.ts';
import type { MachineConfig, Session, TranscriptMessage } from '../types.ts';
import { isRecord } from '../util/record.ts';
import { boundedHistoryPage, historyCursor } from './history.ts';
import type { NativeContextApi } from './pump.ts';
import { HISTORY_LIMITS, type NativeHistoryEntry } from './schema.ts';

function parseMaybeJson(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Map one parsed Antigravity transcript record onto a bounded `NativeHistoryEntry`. */
export function antigravityHistoryEntry(message: TranscriptMessage): NativeHistoryEntry {
  const kind: NativeHistoryEntry['kind'] =
    message.kind === 'thinking'
      ? 'reasoning-summary'
      : message.kind === 'tool_call' || message.kind === 'tool_result'
        ? 'tool'
        : message.role === 'user' || message.role === 'assistant'
          ? message.role
          : 'other';
  const name = observedToolName(message.toolName ?? undefined);
  const completed = message.done;
  const fallbackOutcome =
    message.status === 'error' ? ('failed' as const) : ('succeeded' as const);
  const resolvedTool = completed
    ? resolveAntigravityToolOutcome(name, message.resultText, fallbackOutcome)
    : { outcome: 'unknown' as const, exitCode: null };
  const tool =
    kind !== 'tool' || (name === null && message.toolCallId === null)
      ? null
      : {
          callId: message.toolCallId,
          name,
          lifecycle: completed ? ('completed' as const) : ('running' as const),
          outcome: resolvedTool.outcome,
          exitCode: resolvedTool.exitCode,
          ...buildToolPayload({
            toolName: name,
            title: message.title,
            summary: message.text,
            input: parseMaybeJson(message.input),
            output: message.resultText ?? undefined,
          }),
        };
  const status = !completed
    ? 'inProgress'
    : message.status === 'error' || (tool !== null && tool.outcome === 'failed')
      ? 'failed'
      : 'completed';
  return {
    turnId: message.turnId ?? message.id,
    itemId: message.id,
    kind,
    text: message.text ?? null,
    omittedBytes: 0,
    images: [],
    omittedImages: 0,
    status,
    tool,
    ...(message.model === undefined ? {} : { model: message.model }),
    ...(message.provider === undefined ? {} : { provider: message.provider }),
  };
}

const offsetOf = (cursor: string | undefined): number => {
  if (cursor === undefined) return 0;
  const value = Number.parseInt(cursor, 10);
  if (!Number.isInteger(value) || value < 0)
    throw refusals.errors.HISTORY_CURSOR({ message: 'Native history cursor is invalid' });
  return value;
};

/** Extract a stable marker from one completed Antigravity `CHECKPOINT` transcript line. */
export function antigravityCheckpointMarker(raw: string | undefined): string | null {
  if (!raw?.includes('CHECKPOINT')) return null;
  try {
    const entry: unknown = JSON.parse(raw);
    if (!isRecord(entry) || entry.type !== 'CHECKPOINT' || entry.status !== 'DONE')
      return null;
    const step = typeof entry.step_index === 'number' ? String(entry.step_index) : '';
    const createdAt = typeof entry.created_at === 'string' ? entry.created_at : '';
    return step || createdAt ? `${step}:${createdAt}` : null;
  } catch {
    return null;
  }
}

/** Return the latest completed Antigravity `CHECKPOINT` marker in `transcriptPath`, if any. */
export function latestAntigravityCheckpointMarker(
  transcriptPath: string | null,
): string | null {
  if (transcriptPath === null || !existsSync(transcriptPath)) return null;
  let marker: string | null = null;
  for (const raw of readFileSync(transcriptPath, 'utf8').split('\n')) {
    marker = antigravityCheckpointMarker(raw) ?? marker;
  }
  return marker;
}

/** Whether the Antigravity transcript already has at least one completed model turn to compact. */
export function antigravityHasCompactionHistory(transcriptPath: string | null): boolean {
  if (transcriptPath === null || !existsSync(transcriptPath)) return false;
  const lines = readFileSync(transcriptPath, 'utf8').split('\n');
  for (const raw of lines) {
    if (!raw.includes('PLANNER_RESPONSE')) continue;
    try {
      const entry: unknown = JSON.parse(raw);
      if (isRecord(entry) && entry.type === 'PLANNER_RESPONSE') return true;
    } catch {
      // Ignore malformed/partial lines.
    }
  }
  return false;
}

/** Context API for Antigravity native sessions backed by `brain/<id>/.../transcript.jsonl`. */
export function antigravityContextApi(
  m: MachineConfig,
  s: Session,
  compactTurn?: (signal: AbortSignal) => Promise<void>,
): NativeContextApi {
  const path = antigravityTranscriptPath(s, m);
  return {
    async history(query) {
      if (path === null || !existsSync(path))
        return boundedHistoryPage(m, s, [], null, 'complete');
      const allLines = readFileSync(path, 'utf8').split('\n');
      const from = offsetOf(historyCursor(m, s, query.cursor));
      // Parse the whole file once in O(N) so GENERIC tool outputs fold into their PLANNER_RESPONSE
      // calls before pagination, and paginate by entry index so multi-tool responses never lose
      // entries at the HISTORY_LIMITS.entries (64) page boundary.
      const messages = parseAntigravityTranscript(allLines, 1, undefined, undefined, 1, {
        path,
        steers: steeredTurns(m, s),
      });
      if (from > messages.length)
        throw refusals.errors.HISTORY_CURSOR({
          message: 'Native history cursor is out of range',
        });
      const limit = Math.min(query.limit, HISTORY_LIMITS.entries);
      const pageMessages = messages.slice(from, from + limit);
      const entries = pageMessages.map(antigravityHistoryEntry);
      const nextOffset = from + pageMessages.length;
      const done = nextOffset >= messages.length;
      return boundedHistoryPage(
        m,
        s,
        entries,
        done ? null : String(nextOffset),
        done ? 'complete' : 'more',
      );
    },
    async compactionMarker() {
      return latestAntigravityCheckpointMarker(path);
    },
    async compact(signal) {
      if (!compactTurn) {
        throw refusals.errors.UNSUPPORTED({
          message: 'Antigravity runtime does not support manual compaction',
        });
      }
      if (!antigravityHasCompactionHistory(path)) {
        throw refusals.errors.PRECONDITION_FAILED({
          message: 'Conversation has no history to compact yet',
        });
      }
      await compactTurn(signal);
    },
  };
}
