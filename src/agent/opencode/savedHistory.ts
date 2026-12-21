import { parseTranscriptMessageEnvelope } from '../../chat/envelope.ts';
import {
  baseSavedRecord,
  createSavedHistoryCollector,
  type SavedHistoryResult,
} from '../../content/savedHistoryCollector.ts';
import { completeNativeHistory } from '../../context/nativeTranscriptHistory.ts';
import { HISTORY_LIMITS, type NativeHistoryEntry } from '../../context/schema.ts';
import { readNativeHistory } from '../../context/service.ts';
import { readManagedRuntimeStatus } from '../../runtime/status.ts';
import type { MachineConfig, Session } from '../../types.ts';

const MAX_ASSISTANT_CHARS = 16_000;

/**
 * Project OpenCode's native history entries (`NativeHistoryEntry[]`, oldest first) into
 * `RecordedNativeHistory` so backfill and message-to-turn bindings work uniformly with file-backed
 * runtimes while the OpenCode owner is live.
 */
export function buildOpenCodeSavedHistory(
  entries: readonly NativeHistoryEntry[],
  options: { readonly activeTurnId?: string | null; readonly nowIso?: string } = {},
): SavedHistoryResult {
  const collector = createSavedHistoryCollector();
  const activeTurnId = options.activeTurnId ?? null;
  const fallbackAt = options.nowIso ?? new Date(0).toISOString();
  const turnOutcome = new Map<string, 'completed' | 'failed'>();

  for (const entry of entries) {
    const turnId = entry.turnId;
    if (!turnId || turnId.length > 128) continue;

    if (entry.kind === 'user') {
      if (entry.text !== null && entry.text.trim() !== '') {
        const envelope = parseTranscriptMessageEnvelope(entry.text);
        if (envelope?.messageId) collector.bind(envelope.messageId, turnId);
      }
      continue;
    }

    if (entry.kind === 'tool' && entry.tool !== null) {
      collector.push({
        ...baseSavedRecord(turnId, entry.itemId, fallbackAt),
        kind: 'tool',
        operation: 'lifecycle',
        status: entry.status === 'failed' ? 'failed' : 'completed',
        tool: entry.tool,
      });
      if (entry.status === 'failed') turnOutcome.set(turnId, 'failed');
      else if (!turnOutcome.has(turnId)) turnOutcome.set(turnId, 'completed');
      continue;
    }

    if (entry.kind === 'assistant' && entry.text !== null && entry.text.trim() !== '') {
      const text = entry.text.slice(0, MAX_ASSISTANT_CHARS);
      const totalBytes = Buffer.byteLength(entry.text);
      collector.push({
        ...baseSavedRecord(turnId, entry.itemId, fallbackAt),
        kind: 'assistant',
        operation: 'replace',
        text,
        totalBytes,
        omittedBytes: Math.max(0, totalBytes - Buffer.byteLength(text)),
        complete: text === entry.text,
      });
      if (entry.status === 'failed') turnOutcome.set(turnId, 'failed');
      else if (!turnOutcome.has(turnId)) turnOutcome.set(turnId, 'completed');
    }
  }

  for (const [turnId, status] of turnOutcome) {
    if (turnId === activeTurnId) continue;
    collector.push({
      ...baseSavedRecord(turnId, `${turnId}:end`, fallbackAt),
      kind: 'terminal',
      operation: 'lifecycle',
      status,
    });
  }

  return collector.read();
}

export async function readOpenCodeSavedHistory(
  m: MachineConfig,
  session: Session,
  signal?: AbortSignal,
): Promise<SavedHistoryResult> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(HISTORY_LIMITS.deadlineMs);
  const budget = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  let entries: NativeHistoryEntry[];
  try {
    entries = await completeNativeHistory(
      (cursor) =>
        readNativeHistory(
          m,
          session,
          { limit: HISTORY_LIMITS.entries, ...(cursor === undefined ? {} : { cursor }) },
          budget,
        ),
      budget,
    );
  } catch {
    return { bindings: [], records: [], omitted: 0 };
  }
  const status = readManagedRuntimeStatus(m, session);
  const liveTurn = status.status === 'live' ? status.snapshot?.turn : null;
  const activeTurnId = liveTurn?.status === 'inProgress' ? liveTurn.id : null;
  return buildOpenCodeSavedHistory(entries, {
    activeTurnId,
    nowIso: new Date().toISOString(),
  });
}
