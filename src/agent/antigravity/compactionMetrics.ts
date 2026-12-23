import { lstatSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isRecord } from '../../util/record.ts';
import type { TranscriptCompaction } from '../transcript/messageSchema.ts';
import { str } from '../transcript/normalize.ts';
import { antigravityManagedPath, readManagedFileUtf8 } from './managedPath.ts';

const MAX_PRIOR_SCAN_BYTES = 32 * 1024 * 1024;

/** Return a finite numeric JSON value or `null` when absent (never collapses missing to `0`). */
export function optionalNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

interface PriorCheckpointLookup {
  readonly observed: boolean;
  readonly stepIndex: number | null;
}

function resolveSafeTranscriptPath(transcriptPath: string | undefined): string | null {
  if (!transcriptPath) return null;
  const logsDir = dirname(transcriptPath);
  const sysGenDir = dirname(logsDir);
  const convDir = dirname(sysGenDir);
  const brainDir = dirname(convDir);
  if (
    basename(transcriptPath) === 'transcript.jsonl' &&
    basename(logsDir) === 'logs' &&
    basename(sysGenDir) === '.system_generated' &&
    basename(brainDir) === 'brain'
  ) {
    return antigravityManagedPath(
      dirname(brainDir),
      ['brain', basename(convDir), '.system_generated', 'logs', 'transcript.jsonl'],
      'file',
    );
  }
  try {
    const stat = lstatSync(transcriptPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return transcriptPath;
  } catch {
    return null;
  }
}

/**
 * Scan lines strictly preceding a sliced window (`1 .. beforeLine - 1`) for the most recent
 * `CHECKPOINT` entry's `step_index`. Returns `{ observed: false }` when the transcript file is
 * absent, unreadable, symlinked, or exceeds the bounded scan budget so callers never guess.
 */
function findPriorCheckpointBeforeLine(
  transcriptPath: string | undefined,
  beforeLine: number,
): PriorCheckpointLookup {
  if (beforeLine <= 1) return { observed: true, stepIndex: null };
  const safePath = resolveSafeTranscriptPath(transcriptPath);
  if (safePath === null) return { observed: false, stepIndex: null };
  const raw = readManagedFileUtf8(safePath, MAX_PRIOR_SCAN_BYTES);
  if (raw === null) return { observed: false, stepIndex: null };
  const lines = raw.split('\n');
  const lastIdx = Math.min(lines.length, beforeLine - 1) - 1;
  for (let i = lastIdx; i >= 0; i--) {
    const line = lines[i];
    if (!line?.includes('"CHECKPOINT"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || str(parsed.type) !== 'CHECKPOINT') continue;
    const step = optionalNumber(parsed.step_index);
    if (step !== null && step >= 0) {
      return { observed: true, stepIndex: Math.trunc(step) };
    }
    // A prior CHECKPOINT exists without a numeric step_index; cannot derive exact delta.
    return { observed: false, stepIndex: null };
  }
  return { observed: true, stepIndex: null };
}

/** Total prompt context tokens (`input_tokens + cache_read_tokens`), or `null` when both absent. */
function contextTokensFromRaw(entry: Record<string, unknown>): number | null {
  const input = optionalNumber(entry.input_tokens);
  const cacheRead = optionalNumber(entry.cache_read_tokens);
  if (input === null && cacheRead === null) return null;
  const total = (input ?? 0) + (cacheRead ?? 0);
  return total >= 0 ? Math.trunc(total) : null;
}

/** Compaction summary output tokens (`output_tokens`), or `null` when absent. */
function summaryTokensFromRaw(entry: Record<string, unknown>): number | null {
  const out = optionalNumber(entry.output_tokens);
  return out !== null && out >= 0 ? Math.trunc(out) : null;
}

function parseTimestampMs(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

type PriorBoundary =
  | { readonly state: 'unresolved' }
  | { readonly state: 'unknown' }
  | { readonly state: 'known'; readonly stepIndex: number | null };

interface PendingCheckpointMetrics {
  readonly compaction: TranscriptCompaction;
  readonly createdAtMs: number | null;
  immediateContinuation: boolean;
}

/**
 * Tracks Antigravity `CHECKPOINT` boundaries across one `parseAntigravityTranscript` pass to
 * populate `stepsSummarized`, `beforeTokens`, `afterTokens`, `summaryTokens`, and `durationMs`
 * strictly from observed transcript evidence.
 */
export class AntigravityCompactionTracker {
  private priorBoundary: PriorBoundary;
  private pending: PendingCheckpointMetrics | null = null;

  constructor(
    private readonly startLine: number,
    private readonly baseLine: number,
    private readonly sourcePath: string | undefined,
  ) {
    this.priorBoundary =
      startLine <= 1 && baseLine === 1
        ? { state: 'known', stepIndex: null }
        : { state: 'unresolved' };
  }

  onCheckpoint(
    entry: Record<string, unknown>,
    rawStepIndex: number | null,
    createdAt: string | null,
    done: boolean,
  ): TranscriptCompaction {
    if (this.priorBoundary.state === 'unresolved') {
      const lookup = findPriorCheckpointBeforeLine(
        this.sourcePath,
        Math.max(this.startLine, this.baseLine),
      );
      this.priorBoundary = lookup.observed
        ? { state: 'known', stepIndex: lookup.stepIndex }
        : { state: 'unknown' };
    }

    const validStep =
      rawStepIndex !== null && rawStepIndex >= 0 ? Math.trunc(rawStepIndex) : null;
    let stepsSummarized: number | null = null;
    if (validStep !== null && this.priorBoundary.state === 'known') {
      stepsSummarized =
        this.priorBoundary.stepIndex === null
          ? validStep
          : Math.max(0, validStep - this.priorBoundary.stepIndex - 1);
    }

    this.priorBoundary =
      validStep !== null
        ? { state: 'known', stepIndex: validStep }
        : { state: 'unknown' };

    const compaction: TranscriptCompaction = {
      stepsSummarized,
      beforeTokens: contextTokensFromRaw(entry),
      afterTokens: null,
      summaryTokens: summaryTokensFromRaw(entry),
      durationMs: null,
    };

    // Only completed checkpoints wait for post-compaction `afterTokens` / immediate `durationMs`.
    this.pending = done
      ? {
          compaction,
          createdAtMs: parseTimestampMs(createdAt),
          immediateContinuation: true,
        }
      : null;

    return compaction;
  }

  /** Any intervening step (e.g. `USER_INPUT` after manual `/compact`) breaks immediate duration. */
  onInterveningStep(): void {
    if (this.pending !== null) {
      this.pending.immediateContinuation = false;
    }
  }

  onPlannerResponse(entry: Record<string, unknown>, createdAt: string | null): void {
    if (this.pending === null) return;
    if (this.pending.immediateContinuation) {
      const plannerMs = parseTimestampMs(createdAt);
      if (
        this.pending.createdAtMs !== null &&
        plannerMs !== null &&
        plannerMs >= this.pending.createdAtMs
      ) {
        this.pending.compaction.durationMs = Math.trunc(
          plannerMs - this.pending.createdAtMs,
        );
      }
      this.pending.immediateContinuation = false;
    }
    const after = contextTokensFromRaw(entry);
    if (after !== null) {
      this.pending.compaction.afterTokens = after;
      this.pending = null;
    }
  }
}
