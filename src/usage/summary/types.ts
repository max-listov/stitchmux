import { type BigIntStats, lstatSync, opendirSync } from 'node:fs';
import { join } from 'node:path';
import { errnoCode } from '../../util/errno.ts';
import { statStamp } from '../../util/fileStamp.ts';

import type {
  MachineUsageTokenTotals,
  UsageProvider,
  UsageSourceReason,
  UsageSpeed,
} from '../summarySchema.ts';

/** Event-loop yield cadence during multi-file or multi-page scans so daemon IPC never stalls. */
const SCAN_YIELD_BUDGET_MS = 15;

/** Maximum directory recursion depth when walking provider history roots. */
const MAX_WALK_DEPTH = 12;

/** Maximum directory entries inspected per provider root during one scan pass. */
const MAX_WALK_ENTRIES = 50_000;

/** Maximum byte length accepted for one usage-bearing JSONL line before marking it malformed. */
export const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024;

export interface UsageRootSpec {
  provider: UsageProvider;
  /** Canonical path on disk (never emitted in public responses). */
  rootPath: string;
  /** Non-path display label (`default` or named profile slug). */
  profileLabel: string;
  /** Opaque SHA-256 hex source identity (host + provider + canonical path + dev). */
  fingerprint: string;
  /** Opaque SHA-256 hex same-host physical directory identity (device and inode), null if root missing. */
  physicalSourceId: string | null;
  exists: boolean;
  reason: UsageSourceReason | null;
}

export interface ScannedUsageRecord {
  dedupeKey: string;
  provider: UsageProvider;
  sessionId: string;
  /** Event timestamp in epoch ms, or `null` when the source carried no timestamp (`unattributed`). */
  timestampMs: number | null;
  model: string;
  rateModel: string | null;
  speed: UsageSpeed;
  totals: MachineUsageTokenTotals;
  /** Provider-reported USD when explicitly present on the record (including `0` for free tiers). */
  reportedCostUsd: number | null;
}

export interface ScannedFileOutcome {
  records: ScannedUsageRecord[];
  malformed: number;
  /** Optional provider-specific incremental cursor JSON persisted beside the file stamp. */
  cursorJson?: string | null;
  /** Only what was added to the file since the cursor given; see `CacheFileWrite.incremental`. */
  appended?: boolean;
}

export interface ScannedFileCandidate {
  path: string;
  mtimeMs: number;
  stat: BigIntStats;
  walStat: BigIntStats | null;
  stamp: string;
  walStamp: string;
}

export function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Heuristic: values under 1e11 are epoch seconds; above are epoch milliseconds.
    return value < 1e11 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isNonZeroTotals(totals: MachineUsageTokenTotals): boolean {
  return (
    totals.uncachedInputTokens > 0 ||
    totals.cachedInputTokens > 0 ||
    totals.cacheCreationTokens > 0 ||
    totals.outputTokens > 0
  );
}

export function classifyFsReason(error: unknown): UsageSourceReason {
  const code = errnoCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (code === 'EACCES' || code === 'EPERM') return 'permission-denied';
  return 'unreadable';
}

export interface WalkResult {
  files: ScannedFileCandidate[];
  skipped: number;
  errorReason: UsageSourceReason | null;
}

/**
 * Bounded, symlink-safe recursive directory walker collecting regular files matching `match`.
 * Yields periodically so scanning large history trees never stalls the event loop.
 */
export async function walkRegularFiles(
  rootDir: string,
  match: (name: string) => boolean,
  options: {
    includeWal?: boolean;
    ctime?: boolean;
    maxDepth?: number;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<WalkResult> {
  const maxDepth = options.maxDepth ?? MAX_WALK_DEPTH;
  const files: ScannedFileCandidate[] = [];
  let skipped = 0;
  let errorReason: UsageSourceReason | null = null;
  let inspected = 0;
  let lastYield = performance.now();

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    options.signal?.throwIfAborted();
    if (performance.now() - lastYield >= SCAN_YIELD_BUDGET_MS) {
      await Bun.sleep(0);
      lastYield = performance.now();
    }
    const current = stack.pop();
    if (!current) break;

    let handle: ReturnType<typeof opendirSync>;
    try {
      handle = opendirSync(current.dir);
    } catch (error) {
      const reason = classifyFsReason(error);
      if (reason !== 'missing' && errorReason === null) errorReason = reason;
      continue;
    }

    const subdirs: Array<{ dir: string; depth: number }> = [];
    try {
      for (;;) {
        const entry = handle.readSync();
        if (entry === null) break;
        if (++inspected > MAX_WALK_ENTRIES) {
          skipped++;
          if (errorReason === null) errorReason = 'scan-error';
          break;
        }
        const full = join(current.dir, entry.name);
        let stat: BigIntStats;
        try {
          stat = lstatSync(full, { bigint: true });
        } catch (error) {
          skipped++;
          if (errorReason === null) errorReason = classifyFsReason(error);
          continue;
        }
        if (stat.isSymbolicLink()) {
          skipped++;
          continue;
        }
        if (stat.isDirectory()) {
          if (current.depth < maxDepth) {
            subdirs.push({ dir: full, depth: current.depth + 1 });
          } else if (maxDepth > 0) {
            skipped++;
          }
          continue;
        }
        if (!stat.isFile() || !match(entry.name)) continue;
        let walStamp = '';
        let walStat: BigIntStats | null = null;
        if (options.includeWal) {
          try {
            const wal = lstatSync(`${full}-wal`, { bigint: true });
            if (wal.isFile()) {
              walStat = wal;
              walStamp = statStamp(wal, { ctime: false });
            } else {
              walStamp = 'non-file';
            }
          } catch {
            walStamp = 'missing';
          }
        }
        files.push({
          path: full,
          mtimeMs: Number(stat.mtimeNs / 1_000_000n),
          stat,
          walStat,
          stamp: statStamp(stat, { ctime: options.ctime ?? true }),
          walStamp,
        });
      }
    } finally {
      handle.closeSync();
    }

    subdirs.sort((a, b) => b.dir.localeCompare(a.dir));
    for (const sub of subdirs) stack.push(sub);
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, skipped, errorReason };
}

function pickDeterministicNonEmpty(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a <= b ? a : b;
}

function pickDeterministicNullable(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a <= b ? a : b;
}

function speedRank(speed: UsageSpeed): number {
  if (speed === 'ultrafast') return 2;
  if (speed === 'fast') return 1;
  return 0;
}

/**
 * Merge two records sharing a `dedupeKey` by keeping the per-channel max and deterministic
 * identity. Commutative and associative so aggregation is strictly independent of SQLite scan order.
 */
export function mergeDuplicateRecords(
  held: ScannedUsageRecord,
  copy: ScannedUsageRecord,
): ScannedUsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const cacheCreationTokens = Math.max(a.cacheCreationTokens, b.cacheCreationTokens);
  const cacheCreation1hTokens = Math.min(
    cacheCreationTokens,
    Math.max(a.cacheCreation1hTokens, b.cacheCreation1hTokens),
  );
  const outputTokens = Math.max(a.outputTokens, b.outputTokens);
  const reasoningTokens = Math.min(
    outputTokens,
    Math.max(a.reasoningTokens, b.reasoningTokens),
  );
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd);
  const timestampMs =
    held.timestampMs === null
      ? copy.timestampMs
      : copy.timestampMs === null
        ? held.timestampMs
        : Math.min(held.timestampMs, copy.timestampMs);
  return {
    ...held,
    timestampMs,
    sessionId: pickDeterministicNonEmpty(held.sessionId, copy.sessionId),
    model: pickDeterministicNonEmpty(held.model, copy.model),
    rateModel: pickDeterministicNullable(held.rateModel, copy.rateModel),
    speed: speedRank(copy.speed) > speedRank(held.speed) ? copy.speed : held.speed,
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens,
      cacheCreation1hTokens,
      outputTokens,
      reasoningTokens,
    },
    reportedCostUsd,
  };
}

/** Cooperative yield helper bounded by `SCAN_YIELD_BUDGET_MS`. */
export class YieldTimer {
  private last = performance.now();
  async maybeYield(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const now = performance.now();
    if (now - this.last >= SCAN_YIELD_BUDGET_MS) {
      await Bun.sleep(0);
      this.last = performance.now();
      // What was withdrawn meanwhile may have closed the files this work reads.
      signal?.throwIfAborted();
    }
  }
}
