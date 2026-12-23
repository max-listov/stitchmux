import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import { z } from 'zod';
import { parseRolloutName } from '../../agent/codex/rolloutFiles.ts';
import { str } from '../../agent/transcript/normalize.ts';
import { iterateStreamLines, type StreamLineItem } from '../../util/readLines.ts';
import { isRecord } from '../../util/record.ts';
import { type UsageSpeed, UsageSpeedSchema } from '../summarySchema.ts';
import { readAppended } from './appended.ts';
import {
  isNonZeroTotals,
  MAX_JSONL_LINE_BYTES,
  mergeDuplicateRecords,
  nonNegInt,
  parseTimestampMs,
  type ScannedFileOutcome,
  type ScannedUsageRecord,
  YieldTimer,
} from './types.ts';

export const CODEX_PARSER_VERSION = 3;

/** Forks copy and restamp parent history in a tight burst (<1s); genuine child turns follow later. */
const FORK_COPY_MAX_GAP_MS = 1_000;

const RawCodexUsageSchema = z.object({
  input: z.number(),
  cached: z.number(),
  cacheWrite: z.number(),
  output: z.number(),
  reasoning: z.number(),
  total: z.number(),
});
type RawCodexUsage = z.infer<typeof RawCodexUsageSchema>;

const CodexScanStateSchema = z.object({
  sessionId: z.string(),
  model: z.string(),
  speed: UsageSpeedSchema,
  sawSessionMeta: z.boolean(),
  /** True once identified `token_usage_record` ledger entries appear; prevents 2x double-count with `token_count`. */
  requestLedgerActive: z.boolean(),
  /** Pending unidentified `token_usage_record` usage awaiting reconciliation with `token_count`. */
  pendingUnidentifiedSig: z.string().nullable(),
  lastCumulative: RawCodexUsageSchema.nullable(),
  lastCumulativeSig: z.string().nullable(),
  lastFallbackOnlySig: z.string().nullable(),
  suppressingForkCopies: z.boolean(),
  forkCopyAnchorMs: z.number(),
  fallbackSeq: z.number(),
});
type CodexScanState = z.infer<typeof CodexScanStateSchema>;

function readRawCodexUsage(value: unknown): RawCodexUsage | null {
  if (!isRecord(value)) return null;
  const rawInput = value.input_tokens;
  const rawOutput = value.output_tokens;
  if (typeof rawInput !== 'number' || typeof rawOutput !== 'number') return null;
  if (
    !Number.isFinite(rawInput) ||
    !Number.isFinite(rawOutput) ||
    rawInput < 0 ||
    rawOutput < 0
  ) {
    return null;
  }
  const input = Math.trunc(rawInput);
  const output = Math.trunc(rawOutput);
  const cached = nonNegInt(value.cached_input_tokens);
  const cacheWrite = nonNegInt(value.cache_write_input_tokens);
  const reasoning = Math.min(output, nonNegInt(value.reasoning_output_tokens));
  const total =
    typeof value.total_tokens === 'number' && Number.isFinite(value.total_tokens)
      ? Math.trunc(value.total_tokens)
      : input + output;
  if (cached + cacheWrite > input) return null;
  if (total < input + output) return null;
  return { input, cached, cacheWrite, output, reasoning, total };
}

function codexSpeed(serviceTier: unknown): UsageSpeed {
  if (serviceTier === 'priority' || serviceTier === 'fast') return 'fast';
  if (serviceTier === 'ultrafast') return 'ultrafast';
  return 'standard';
}

function isForkedSessionMeta(payload: Record<string, unknown>): boolean {
  if (typeof payload.forked_from_id === 'string' && payload.forked_from_id.length > 0)
    return true;
  const source = isRecord(payload.source) ? payload.source : null;
  const subagent = source && isRecord(source.subagent) ? source.subagent : null;
  const spawn =
    subagent && isRecord(subagent.thread_spawn) ? subagent.thread_spawn : null;
  return typeof spawn?.parent_thread_id === 'string' && spawn.parent_thread_id.length > 0;
}

function isForkCopy(state: CodexScanState, timestampMs: number): boolean {
  if (!state.suppressingForkCopies) return false;
  if (timestampMs - state.forkCopyAnchorMs < FORK_COPY_MAX_GAP_MS) {
    state.forkCopyAnchorMs = Math.max(state.forkCopyAnchorMs, timestampMs);
    return true;
  }
  state.suppressingForkCopies = false;
  state.lastCumulativeSig = null;
  state.lastFallbackOnlySig = null;
  return false;
}

function advanceCumulative(
  prev: RawCodexUsage | null,
  delta: RawCodexUsage,
): RawCodexUsage {
  if (prev === null) return { ...delta };
  return {
    input: prev.input + delta.input,
    cached: prev.cached + delta.cached,
    cacheWrite: prev.cacheWrite + delta.cacheWrite,
    output: prev.output + delta.output,
    reasoning: prev.reasoning + delta.reasoning,
    total: prev.total + delta.total,
  };
}

function rebaseFromTokenCount(
  prev: RawCodexUsage | null,
  observed: RawCodexUsage,
): RawCodexUsage {
  if (prev === null) return { ...observed };
  const cacheWrite =
    observed.cacheWrite > 0
      ? observed.cacheWrite
      : Math.min(Math.max(0, observed.input - observed.cached), prev.cacheWrite);
  const reasoning =
    observed.reasoning > 0
      ? observed.reasoning
      : Math.min(observed.output, prev.reasoning);
  return {
    input: observed.input,
    cached: observed.cached,
    cacheWrite,
    output: observed.output,
    reasoning,
    total: observed.total,
  };
}

function subtractCumulative(
  curr: RawCodexUsage,
  prev: RawCodexUsage,
): RawCodexUsage | null {
  const input = curr.input - prev.input;
  const cached = curr.cached - prev.cached;
  const cacheWrite =
    curr.cacheWrite === 0 && prev.cacheWrite > 0 ? 0 : curr.cacheWrite - prev.cacheWrite;
  const output = curr.output - prev.output;
  const reasoning =
    curr.reasoning === 0 && prev.reasoning > 0 ? 0 : curr.reasoning - prev.reasoning;
  const total = curr.total - prev.total;
  if (
    input < 0 ||
    cached < 0 ||
    cacheWrite < 0 ||
    output < 0 ||
    reasoning < 0 ||
    total < 0
  ) {
    return null;
  }
  if (cached + cacheWrite > input) return null;
  return { input, cached, cacheWrite, output, reasoning, total };
}

function usageSignature(u: RawCodexUsage): string {
  return `${u.input}:${u.cached}:${u.cacheWrite}:${u.output}:${u.reasoning}:${u.total}`;
}

function toRecord(
  state: CodexScanState,
  delta: RawCodexUsage,
  timestampMs: number | null,
  dedupeKey: string,
): ScannedUsageRecord | null {
  const uncachedInputTokens = Math.max(0, delta.input - delta.cached - delta.cacheWrite);
  const totals = {
    uncachedInputTokens,
    cachedInputTokens: delta.cached,
    cacheCreationTokens: delta.cacheWrite,
    cacheCreation1hTokens: 0,
    outputTokens: delta.output,
    reasoningTokens: Math.min(delta.output, delta.reasoning),
  };
  if (!isNonZeroTotals(totals)) return null;
  return {
    dedupeKey,
    provider: 'codex',
    sessionId: state.sessionId,
    timestampMs,
    model: state.model,
    rateModel: null,
    speed: state.speed,
    totals,
    reportedCostUsd: null,
  };
}

const CODEX_MARKERS = [
  '"token_count"',
  '"token_usage_record"',
  '"turn_context"',
  '"thread_settings_applied"',
  '"session_meta"',
];

function hasCodexMarker(line: string): boolean {
  for (const marker of CODEX_MARKERS) if (line.includes(marker)) return true;
  return false;
}

function isOversizedNonUsageCodexLine(line: string): boolean {
  const head = line.slice(0, 4096);
  return head.includes('"type":"compacted"') || head.includes('"type":"response_item"');
}

/**
 * Parse one Codex rollout JSONL line while mutating per-file scan `state`.
 * Returns `null` on no record, `'malformed'` on broken JSON, or a normalized record.
 */
function parseCodexUsageLine(
  line: string,
  state: CodexScanState,
): ScannedUsageRecord | null | 'malformed' {
  if (!hasCodexMarker(line)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return 'malformed';
  }
  if (!isRecord(parsed)) return null;
  const payload = isRecord(parsed.payload) ? parsed.payload : null;
  if (!payload) return null;

  const topType = str(parsed.type);
  const payloadType = str(payload.type);

  if (topType === 'session_meta') {
    if (state.sawSessionMeta) return null;
    state.sawSessionMeta = true;
    const id = str(payload.id) ?? str(payload.session_id);
    if (id) state.sessionId = id;
    const metaTs = parseTimestampMs(parsed.timestamp);
    if (metaTs !== null && isForkedSessionMeta(payload)) {
      state.suppressingForkCopies = true;
      state.forkCopyAnchorMs = metaTs;
    }
    return null;
  }

  if (topType === 'turn_context') {
    state.requestLedgerActive = false;
    state.pendingUnidentifiedSig = null;
    const model = str(payload.model)?.trim();
    if (model) state.model = model;
    if (payload.service_tier !== undefined)
      state.speed = codexSpeed(payload.service_tier);
    return null;
  }

  if (payloadType === 'thread_settings_applied') {
    const settings = isRecord(payload.thread_settings) ? payload.thread_settings : null;
    if (settings && settings.service_tier !== undefined) {
      state.speed = codexSpeed(settings.service_tier);
    }
    return null;
  }

  // Primary identified request ledger: deduplicates globally across forks and split segments.
  if (topType === 'token_usage_record') {
    const timestampMs = parseTimestampMs(parsed.timestamp);
    const usage = readRawCodexUsage(payload.usage);
    if (usage === null || !state.model) return null;
    if (timestampMs !== null && isForkCopy(state, timestampMs)) return null;
    const responseId = str(payload.response_id)?.trim() || null;
    state.lastCumulative = advanceCumulative(state.lastCumulative, usage);
    state.lastCumulativeSig = usageSignature(state.lastCumulative);
    state.lastFallbackOnlySig = null;
    if (responseId) {
      state.requestLedgerActive = true;
      state.pendingUnidentifiedSig = null;
      return toRecord(state, usage, timestampMs, `codex:resp:${responseId}`);
    }
    // Unidentified `token_usage_record`: record once and remember its signature so an immediate
    // paired `token_count` event carrying the same `last_token_usage` does not double-count it.
    state.requestLedgerActive = false;
    state.pendingUnidentifiedSig = usageSignature(usage);
    return toRecord(
      state,
      usage,
      timestampMs,
      `codex:rec:${state.sessionId}:${++state.fallbackSeq}`,
    );
  }

  // Legacy / fallback snapshot path: rebase cumulative baseline even when skipped under
  // `requestLedgerActive` or `isForkCopy` so subsequent genuine fallback turns subtract cleanly.
  if (payloadType !== 'token_count') return null;

  const info = isRecord(payload.info) ? payload.info : null;
  if (!info || !state.model) return null;
  const cumulative = readRawCodexUsage(info.total_token_usage);
  const last = readRawCodexUsage(info.last_token_usage);
  const timestampMs = parseTimestampMs(parsed.timestamp);

  if (timestampMs !== null && isForkCopy(state, timestampMs)) {
    if (cumulative !== null) {
      state.lastCumulative = cumulative;
      state.lastCumulativeSig = usageSignature(cumulative);
    }
    return null;
  }

  if (state.requestLedgerActive) {
    if (cumulative !== null) {
      state.lastCumulative = rebaseFromTokenCount(state.lastCumulative, cumulative);
      state.lastCumulativeSig = usageSignature(cumulative);
    }
    return null;
  }

  // Suppress the immediate companion `token_count` for an already-emitted unidentified
  // `token_usage_record` while rebasing `lastCumulative` to the authoritative counter.
  if (state.pendingUnidentifiedSig !== null) {
    const lastSig = last !== null ? usageSignature(last) : null;
    const cumSig = cumulative !== null ? usageSignature(cumulative) : null;
    if (lastSig === state.pendingUnidentifiedSig || cumSig === state.lastCumulativeSig) {
      state.pendingUnidentifiedSig = null;
      if (cumulative !== null) {
        state.lastCumulative = rebaseFromTokenCount(state.lastCumulative, cumulative);
        state.lastCumulativeSig = usageSignature(cumulative);
      }
      return null;
    }
    state.pendingUnidentifiedSig = null;
  }

  let delta: RawCodexUsage | null = null;
  if (cumulative !== null) {
    const sig = usageSignature(cumulative);
    if (sig === state.lastCumulativeSig) return null;
    if (state.lastCumulative === null) {
      delta = last ?? cumulative;
    } else {
      delta = subtractCumulative(cumulative, state.lastCumulative) ?? last;
    }
    state.lastCumulative = cumulative;
    state.lastCumulativeSig = sig;
    state.lastFallbackOnlySig = null;
  } else if (last !== null) {
    const sig = usageSignature(last);
    if (sig === state.lastFallbackOnlySig) return null;
    state.lastFallbackOnlySig = sig;
    delta = last;
  }

  if (delta === null) return null;
  const key = `codex:cnt:${state.sessionId}:${timestampMs ?? 0}:${++state.fallbackSeq}`;
  return toRecord(state, delta, timestampMs, key);
}

const freshState = (sessionId: string): CodexScanState => ({
  sessionId,
  model: '',
  speed: 'standard',
  sawSessionMeta: false,
  requestLedgerActive: false,
  pendingUnidentifiedSig: null,
  lastCumulative: null,
  lastCumulativeSig: null,
  lastFallbackOnlySig: null,
  suppressingForkCopies: false,
  forkCopyAnchorMs: 0,
  fallbackSeq: 0,
});

/**
 * Scan one Codex rollout with constant memory: a `.jsonl` only from where `cursorJson` stopped, a
 * `.jsonl.zst` (which can expand to 700+ MiB, and is not added to any more) through
 * `createZstdDecompress()`.
 */
export async function scanCodexFile(
  filePath: string,
  cursorJson: string | null = null,
  signal?: AbortSignal,
): Promise<ScannedFileOutcome> {
  const baseName = basename(filePath);
  const session =
    parseRolloutName(baseName)?.thread ?? baseName.replace(/\.jsonl(?:\.zst)?$/, '');
  const byKey = new Map<string, ScannedUsageRecord>();
  const line = (
    item: StreamLineItem,
    _number: number,
    state: CodexScanState,
  ): boolean => {
    if (item.oversized)
      return !isOversizedNonUsageCodexLine(item.head) && item.matchedMarkers.size > 0;
    const rec = parseCodexUsageLine(item.text, state);
    if (rec === 'malformed') return true;
    if (rec !== null) {
      const existing = byKey.get(rec.dedupeKey);
      byKey.set(rec.dedupeKey, existing ? mergeDuplicateRecords(existing, rec) : rec);
    }
    return false;
  };
  if (!filePath.endsWith('.zst')) {
    const { malformed, appended, ...reading } = await readAppended(filePath, cursorJson, {
      fresh: () => freshState(session),
      state: CodexScanStateSchema,
      markers: CODEX_MARKERS,
      line,
      signal,
    });
    return {
      records: [...byKey.values()],
      malformed,
      cursorJson: reading.cursorJson,
      appended,
    };
  }

  const state = freshState(session);
  let malformed = 0;
  const yielder = new YieldTimer();
  signal?.throwIfAborted();
  const rawStream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  const inputStream = rawStream.pipe(createZstdDecompress());
  const onRawError = (error: Error) => {
    inputStream.destroy(error);
  };
  rawStream.on('error', onRawError);
  try {
    let number = 0;
    for await (const item of iterateStreamLines(inputStream, {
      signal,
      maxLineBytes: MAX_JSONL_LINE_BYTES,
      markers: CODEX_MARKERS,
    })) {
      signal?.throwIfAborted();
      number++;
      if (line(item, number, state)) malformed++;
      if (item.oversized || hasCodexMarker(item.text) || (number & 255) === 0)
        await yielder.maybeYield(signal);
    }
    signal?.throwIfAborted();
  } finally {
    rawStream.off('error', onRawError);
    rawStream.destroy();
    inputStream.destroy();
  }
  return { records: [...byKey.values()], malformed };
}
