import { basename } from 'node:path';
import { z } from 'zod';
import { str } from '../../agent/transcript/normalize.ts';
import { isRecord } from '../../util/record.ts';
import type { UsageSpeed } from '../summarySchema.ts';
import { readAppended } from './appended.ts';
import {
  isNonZeroTotals,
  mergeDuplicateRecords,
  nonNegInt,
  parseTimestampMs,
  type ScannedFileOutcome,
  type ScannedUsageRecord,
} from './types.ts';

export const CLAUDE_PARSER_VERSION = 2;
const CLAUDE_USAGE_MARKERS = ['"usage"'] as const;

function extractCacheCreation1h(
  usage: Record<string, unknown>,
  totalCacheWrite: number,
): number {
  const split = isRecord(usage.cache_creation) ? usage.cache_creation : null;
  if (!split) return 0;
  return Math.min(totalCacheWrite, nonNegInt(split.ephemeral_1h_input_tokens));
}

function extractReasoning(usage: Record<string, unknown>, outputTokens: number): number {
  const details = isRecord(usage.output_tokens_details)
    ? usage.output_tokens_details
    : null;
  if (!details) return 0;
  return Math.min(outputTokens, nonNegInt(details.thinking_tokens));
}

function parseClaudeSpeed(usage: Record<string, unknown>): UsageSpeed {
  const raw = str(usage.speed);
  if (raw === 'fast') return 'fast';
  if (raw === 'ultrafast') return 'ultrafast';
  return 'standard';
}

function finiteNonNeg(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Parse one Claude JSONL line into zero or more normalized usage records (primary executor + any
 * nested `advisor_message` iterations). Returns `null` when a usage-bearing JSON line is malformed.
 */
function parseClaudeUsageLine(
  line: string,
  fallbackSessionId: string,
  lineNumber: number,
): ScannedUsageRecord[] | 'malformed' {
  if (!line.includes('"usage"')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return 'malformed';
  }
  if (!isRecord(parsed) || parsed.type !== 'assistant') return [];
  const message = isRecord(parsed.message) ? parsed.message : null;
  if (!message) return [];
  const usage = isRecord(message.usage) ? message.usage : null;
  if (!usage) return [];

  const model = str(message.model)?.trim() ?? '';
  if (!model || model === '<synthetic>') return [];

  const timestampMs = parseTimestampMs(parsed.timestamp);
  const sessionId = str(parsed.sessionId)?.trim() || fallbackSessionId;
  const messageId = str(message.id)?.trim() || null;
  const requestId = str(parsed.requestId)?.trim() || null;
  const entryUuid = str(parsed.uuid)?.trim() || null;

  const baseKey =
    messageId !== null || requestId !== null
      ? `claude:${messageId ?? ''}:${requestId ?? ''}`
      : entryUuid !== null
        ? `claude:uuid:${entryUuid}`
        : `claude:line:${fallbackSessionId}:${lineNumber}`;

  const uncachedInputTokens = nonNegInt(usage.input_tokens);
  const cachedInputTokens = nonNegInt(usage.cache_read_input_tokens);
  const cacheCreationTokens = nonNegInt(usage.cache_creation_input_tokens);
  const cacheCreation1hTokens = extractCacheCreation1h(usage, cacheCreationTokens);
  const outputTokens = nonNegInt(usage.output_tokens);
  const reasoningTokens = extractReasoning(usage, outputTokens);
  const reportedCostUsd = finiteNonNeg(parsed.costUSD);
  const speed = parseClaudeSpeed(usage);

  const primaryTotals = {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    cacheCreation1hTokens,
    outputTokens,
    reasoningTokens,
  };

  const out: ScannedUsageRecord[] = [];
  if (
    isNonZeroTotals(primaryTotals) ||
    (reportedCostUsd !== null && reportedCostUsd > 0)
  ) {
    out.push({
      dedupeKey: baseKey,
      provider: 'claude',
      sessionId,
      timestampMs,
      model,
      rateModel: null,
      speed,
      totals: primaryTotals,
      reportedCostUsd,
    });
  }

  // Nested advisor sub-calls carried on `usage.iterations` (distinct from top-level executor usage).
  const iterations = Array.isArray(usage.iterations) ? usage.iterations : [];
  for (let i = 0; i < iterations.length; i++) {
    const iter = iterations[i];
    if (!isRecord(iter) || iter.type !== 'advisor_message') continue;
    const advisorModel = str(iter.model)?.trim() ?? '';
    if (!advisorModel || advisorModel === '<synthetic>') continue;
    const advCacheWrite = nonNegInt(iter.cache_creation_input_tokens);
    const advOutput = nonNegInt(iter.output_tokens);
    const advTotals = {
      uncachedInputTokens: nonNegInt(iter.input_tokens),
      cachedInputTokens: nonNegInt(iter.cache_read_input_tokens),
      cacheCreationTokens: advCacheWrite,
      cacheCreation1hTokens: extractCacheCreation1h(iter, advCacheWrite),
      outputTokens: advOutput,
      reasoningTokens: extractReasoning(iter, advOutput),
    };
    if (!isNonZeroTotals(advTotals)) continue;
    out.push({
      dedupeKey: `${baseKey}:advisor:${i}`,
      provider: 'claude',
      sessionId,
      timestampMs,
      model: advisorModel,
      rateModel: null,
      speed,
      totals: advTotals,
      reportedCostUsd: null,
    });
  }

  return out;
}

/**
 * Scan one Claude `.jsonl` transcript into deduplicated usage records, only what was added to it
 * since `cursorJson` when there is one. Within a file, repeated streaming snapshots sharing
 * `message.id`/`requestId` merge via per-channel maximum so final `output_tokens` always wins over
 * early streaming chunks.
 */
export async function scanClaudeFile(
  filePath: string,
  cursorJson: string | null = null,
  signal?: AbortSignal,
): Promise<ScannedFileOutcome> {
  const fallbackSession = basename(filePath, '.jsonl');
  const byKey = new Map<string, ScannedUsageRecord>();
  const reading = await readAppended(filePath, cursorJson, {
    fresh: () => ({}),
    state: z.object({}),
    markers: CLAUDE_USAGE_MARKERS,
    signal,
    line: (item, number) => {
      if (item.oversized) return item.matchedMarkers.has('"usage"');
      const parsed = parseClaudeUsageLine(item.text, fallbackSession, number);
      if (parsed === 'malformed') return true;
      for (const rec of parsed) {
        const existing = byKey.get(rec.dedupeKey);
        byKey.set(rec.dedupeKey, existing ? mergeDuplicateRecords(existing, rec) : rec);
      }
      return false;
    },
  });
  const { malformed, appended } = reading;
  return {
    records: [...byKey.values()],
    malformed,
    cursorJson: reading.cursorJson,
    appended,
  };
}
