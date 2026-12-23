import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { NativeUsage } from '../../runtime/projectionSchema.ts';
import { isRecord } from '../../util/record.ts';
import { str } from '../transcript/normalize.ts';

const MAX_READ_BYTES = 4 * 1024 * 1024;

export interface LiveTurnUsageSnapshot {
  turnId: string;
  body: Record<string, unknown>;
  usage: NativeUsage;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function fileSizeOf(path: string | null): number {
  if (path === null) return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Read only newly appended complete UTF-8 lines starting at `offset` from an append-only JSONL file.
 * Returns the lines plus the next safe byte offset (never cutting across a partial trailing line).
 */
function readAppendedLines(
  path: string,
  offset: number,
): { lines: string[]; nextOffset: number } | null {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  if (size <= offset) return null;
  const start = size - offset > MAX_READ_BYTES ? size - MAX_READ_BYTES : offset;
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
  if (bytesRead === 0) return null;
  const slice = buf.subarray(0, bytesRead);
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline < 0) return null;
  const complete = slice.subarray(0, lastNewline + 1);
  const text = complete.toString('utf8');
  const rawLines = text.split('\n');
  // If we jumped forward past `offset` because a chunk exceeded MAX_READ_BYTES, drop the partial first line.
  const lines = start > offset ? rawLines.slice(1) : rawLines;
  return { lines, nextOffset: start + lastNewline + 1 };
}

/**
 * Incrementally accumulates live per-turn token and cache counters from Antigravity's on-disk
 * `transcript.jsonl` (`PLANNER_RESPONSE` rows) while a `session/prompt` turn is still running.
 *
 * ACP v1 delivers authoritative prompt `usage` only on `end_turn`; during long multi-step turns
 * this tracker emits normalized intermediate `usage` records on the same `${turnId}:usage` item
 * (matching `usageInputIncludesCachedRead: false`) so clients see live cache hit metrics instead
 * of "unknown" until turn completion.
 */
export class LiveTurnUsageTracker {
  private turnId: string | null = null;
  private offset = 0;
  private seenSteps = new Set<number>();
  private hasInput = false;
  private hasCacheRead = false;
  private hasCacheWrite = false;
  private hasOutput = false;
  private hasReasoning = false;
  private uncachedInput = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private output = 0;
  private reasoning = 0;
  private publishedKey = '';

  beginTurn(turnId: string, transcriptPath: string | null): void {
    this.turnId = turnId;
    this.offset = fileSizeOf(transcriptPath);
    this.seenSteps.clear();
    this.hasInput = false;
    this.hasCacheRead = false;
    this.hasCacheWrite = false;
    this.hasOutput = false;
    this.hasReasoning = false;
    this.uncachedInput = 0;
    this.cacheRead = 0;
    this.cacheWrite = 0;
    this.output = 0;
    this.reasoning = 0;
    this.publishedKey = '';
  }

  clear(): void {
    this.turnId = null;
    this.seenSteps.clear();
    this.publishedKey = '';
  }

  poll(transcriptPath: string | null): LiveTurnUsageSnapshot | null {
    if (this.turnId === null || transcriptPath === null) return null;
    const chunk = readAppendedLines(transcriptPath, this.offset);
    if (chunk === null) return null;
    this.offset = chunk.nextOffset;

    for (const raw of chunk.lines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(entry) || str(entry.type) !== 'PLANNER_RESPONSE') continue;
      const stepIndex = nonNegInt(entry.step_index);
      if (stepIndex !== null) {
        if (this.seenSteps.has(stepIndex)) continue;
        this.seenSteps.add(stepIndex);
      }
      const inputTokens = nonNegInt(entry.input_tokens);
      const cacheReadTokens = nonNegInt(entry.cache_read_tokens);
      const outputTokens = nonNegInt(entry.output_tokens);
      const cacheWriteTokens =
        nonNegInt(entry.cache_write_tokens) ??
        nonNegInt(entry.cache_creation_input_tokens);
      const reasoningTokens =
        nonNegInt(entry.thought_tokens) ?? nonNegInt(entry.reasoning_tokens);

      if (inputTokens !== null) {
        this.hasInput = true;
        this.uncachedInput += inputTokens;
      }
      if (cacheReadTokens !== null) {
        this.hasCacheRead = true;
        this.cacheRead += cacheReadTokens;
      }
      if (cacheWriteTokens !== null) {
        this.hasCacheWrite = true;
        this.cacheWrite += cacheWriteTokens;
      }
      if (outputTokens !== null) {
        this.hasOutput = true;
        this.output += outputTokens;
      }
      if (reasoningTokens !== null) {
        this.hasReasoning = true;
        this.reasoning += reasoningTokens;
      }
    }

    if (!this.hasInput && !this.hasCacheRead && !this.hasOutput && !this.hasCacheWrite) {
      return null;
    }

    const inputTokens =
      this.hasInput || this.hasCacheRead ? this.uncachedInput + this.cacheRead : null;
    const cachedInputTokens = this.hasCacheRead ? this.cacheRead : null;
    const cacheCreationInputTokens = this.hasCacheWrite ? this.cacheWrite : null;
    const outputTokens = this.hasOutput ? this.output : null;
    const reasoningOutputTokens = this.hasReasoning ? this.reasoning : null;
    const totalTokens =
      inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;

    const key = `${inputTokens}|${cachedInputTokens}|${cacheCreationInputTokens}|${outputTokens}|${reasoningOutputTokens}`;
    if (key === this.publishedKey) return null;
    this.publishedKey = key;

    const usage: NativeUsage = {
      totalTokens,
      inputTokens,
      cachedInputTokens,
      cacheCreationInputTokens,
      outputTokens,
      reasoningOutputTokens,
    };
    const body: Record<string, unknown> = {
      scope: 'run',
      totalTokens,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      cacheCreationInputTokens,
      reasoningOutputTokens,
    };
    return { turnId: this.turnId, body, usage };
  }
}
