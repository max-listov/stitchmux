import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { settled } from '../../util/fileStamp.ts';
import { log } from '../../util/log.ts';
import { ReadOnlySqliteOpenError } from '../../util/sqliteReadOnly.ts';
import type { UsageProvider, UsageSourceReason } from '../summarySchema.ts';
import { ANTIGRAVITY_PARSER_VERSION, scanAntigravityDb } from './antigravityScanner.ts';
import type { CachedFileRow, CacheFileWrite, UsageSummaryCache } from './cache.ts';
import { CLAUDE_PARSER_VERSION, scanClaudeFile } from './claudeScanner.ts';
import { CODEX_PARSER_VERSION, scanCodexFile } from './codexScanner.ts';
import { CUSTOM_PARSER_VERSION, scanCustomLedgerDb } from './customScanner.ts';
import {
  isOpenCodeDbFileName,
  OPENCODE_PARSER_VERSION,
  scanOpenCodeDb,
  scanOpenCodeLegacyFile,
} from './opencodeScanner.ts';
import {
  classifyFsReason,
  type ScannedFileCandidate,
  type UsageRootSpec,
  walkRegularFiles,
  YieldTimer,
} from './types.ts';

const COMMIT_BATCH_SIZE = 25;

export interface RootWalkSnapshot {
  root: UsageRootSpec;
  files: ScannedFileCandidate[];
  skipped: number;
  walkError: UsageSourceReason | null;
}

export interface RootRefreshOutcome {
  reason: UsageSourceReason | null;
  skippedByScan: number;
  /** Canonical paths that failed during the last scan pass so removals clear sticky errors. */
  failedPaths: Set<string>;
}

export function parserVersionFor(provider: UsageProvider): number {
  switch (provider) {
    case 'claude':
      return CLAUDE_PARSER_VERSION;
    case 'codex':
      return CODEX_PARSER_VERSION;
    case 'antigravity':
      return ANTIGRAVITY_PARSER_VERSION;
    case 'opencode':
      return OPENCODE_PARSER_VERSION;
    case 'custom':
      return CUSTOM_PARSER_VERSION;
  }
}

export function classifyScanError(error: unknown): UsageSourceReason {
  if (error instanceof ReadOnlySqliteOpenError) {
    if (error.code === 'missing') return 'missing';
    if (error.code === 'permission-denied') return 'permission-denied';
    if (error.code === 'corrupt') return 'corrupt-database';
    if (error.code === 'too-large') return 'too-large';
    return 'unreadable';
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  if (
    msg.includes('sqlite_corrupt') ||
    msg.includes('not a database') ||
    msg.includes('malformed')
  ) {
    return 'corrupt-database';
  }
  return 'scan-error';
}

export async function listFilesForRoot(
  root: UsageRootSpec,
  signal?: AbortSignal,
): Promise<RootWalkSnapshot> {
  if (!root.exists) {
    return { root, files: [], skipped: 0, walkError: root.reason };
  }
  if (root.provider === 'claude') {
    const walk = await walkRegularFiles(
      root.rootPath,
      (name) => name.endsWith('.jsonl'),
      {
        signal,
      },
    );
    return {
      root,
      files: walk.files,
      skipped: walk.skipped,
      walkError: walk.errorReason,
    };
  }
  if (root.provider === 'codex') {
    const walk = await walkRegularFiles(
      root.rootPath,
      (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
      { signal },
    );
    return {
      root,
      files: walk.files,
      skipped: walk.skipped,
      walkError: walk.errorReason,
    };
  }
  if (root.provider === 'antigravity') {
    const walk = await walkRegularFiles(root.rootPath, (name) => name.endsWith('.db'), {
      includeWal: true,
      ctime: false,
      maxDepth: 0,
      signal,
    });
    return {
      root,
      files: walk.files,
      skipped: walk.skipped,
      walkError: walk.errorReason,
    };
  }
  if (root.provider === 'custom') {
    const walk = await walkRegularFiles(
      root.rootPath,
      (name) => name.endsWith('.sqlite'),
      {
        includeWal: true,
        ctime: false,
        maxDepth: 0,
        signal,
      },
    );
    return {
      root,
      files: walk.files,
      skipped: walk.skipped,
      walkError: walk.errorReason,
    };
  }

  // OpenCode: root-level `opencode*.db` + optional recursive `storage/message/**/*.json`.
  const dbWalk = await walkRegularFiles(root.rootPath, isOpenCodeDbFileName, {
    includeWal: true,
    ctime: false,
    maxDepth: 0,
    signal,
  });
  const legacyDir = join(root.rootPath, 'storage', 'message');
  let legacyFiles: ScannedFileCandidate[] = [];
  let legacySkipped = 0;
  let legacyError: UsageSourceReason | null = null;
  try {
    const stat = lstatSync(legacyDir);
    if (stat.isDirectory()) {
      const walk = await walkRegularFiles(legacyDir, (name) => name.endsWith('.json'), {
        signal,
      });
      legacyFiles = walk.files;
      legacySkipped = walk.skipped;
      legacyError = walk.errorReason;
    }
  } catch (error) {
    const reason = classifyFsReason(error);
    if (reason !== 'missing') legacyError = reason;
  }
  return {
    root,
    files: [...dbWalk.files, ...legacyFiles],
    skipped: dbWalk.skipped + legacySkipped,
    walkError: dbWalk.errorReason ?? legacyError,
  };
}

/**
 * Determine whether `candidate` can reuse its cached scan rows.
 * Checks `settled()` against real OS wall clock (`Date.now()`), covering BOTH `.db` and `-wal`
 * sidecars so same-tick in-place rewrites never stick in cache.
 */
export function isFileFreshInCache(
  candidate: ScannedFileCandidate,
  cached: CachedFileRow | undefined,
  parserVersion: number,
  wallNowMs = Date.now(),
): boolean {
  if (!cached) return false;
  if (cached.parserVersion !== parserVersion) return false;
  if (cached.stamp !== candidate.stamp || cached.walStamp !== candidate.walStamp)
    return false;
  if (!settled(candidate.stat, wallNowMs)) return false;
  if (candidate.walStat !== null && !settled(candidate.walStat, wallNowMs)) return false;
  return true;
}

/** Scan all stale files inside one provider root and commit them in short SQLite batches. */
export async function runRootRefresh(
  cache: UsageSummaryCache,
  walk: RootWalkSnapshot,
  signal: AbortSignal,
): Promise<RootRefreshOutcome> {
  const { root } = walk;
  const version = parserVersionFor(root.provider);
  const existingRows = cache.listFilesForRoots([root.fingerprint]);
  const livePaths = new Set(walk.files.map((f) => f.path));

  signal.throwIfAborted();
  cache.pruneRootFiles(root.fingerprint, livePaths);

  const yielder = new YieldTimer();
  const batch: CacheFileWrite[] = [];
  let rootError: UsageSourceReason | null = walk.walkError;
  let skippedByScan = 0;
  const failedPaths = new Set<string>();

  const flush = () => {
    signal.throwIfAborted();
    if (batch.length === 0) return;
    cache.commitBatch(batch);
    batch.length = 0;
  };

  const wallNowMs = Date.now();
  for (const file of walk.files) {
    signal.throwIfAborted();
    const cached = existingRows.get(file.path);
    if (isFileFreshInCache(file, cached, version, wallNowMs)) continue;

    try {
      const cursor = cached?.parserVersion === version ? cached.cursorJson : null;
      let write: CacheFileWrite;
      if (root.provider === 'claude') {
        const res = await scanClaudeFile(file.path, cursor, signal);
        signal.throwIfAborted();
        write = {
          provider: 'claude',
          rootFingerprint: root.fingerprint,
          canonicalPath: file.path,
          parserVersion: version,
          stamp: file.stamp,
          walStamp: file.walStamp,
          malformed: res.malformed,
          cursorJson: res.cursorJson ?? null,
          records: res.records,
          ...(res.appended ? { incremental: 'merge' as const } : {}),
        };
      } else if (root.provider === 'codex') {
        const res = await scanCodexFile(file.path, cursor, signal);
        signal.throwIfAborted();
        write = {
          provider: 'codex',
          rootFingerprint: root.fingerprint,
          canonicalPath: file.path,
          parserVersion: version,
          stamp: file.stamp,
          walStamp: file.walStamp,
          malformed: res.malformed,
          cursorJson: res.cursorJson ?? null,
          records: res.records,
          ...(res.appended ? { incremental: 'merge' as const } : {}),
        };
      } else if (root.provider === 'antigravity') {
        const res = await scanAntigravityDb(file.path, file.mtimeMs, signal);
        signal.throwIfAborted();
        write = {
          provider: 'antigravity',
          rootFingerprint: root.fingerprint,
          canonicalPath: file.path,
          parserVersion: version,
          stamp: file.stamp,
          walStamp: file.walStamp,
          malformed: res.malformed,
          cursorJson: null,
          records: res.records,
        };
      } else if (root.provider === 'opencode') {
        if (file.path.endsWith('.json')) {
          const res = scanOpenCodeLegacyFile(file.path);
          signal.throwIfAborted();
          write = {
            provider: 'opencode',
            rootFingerprint: root.fingerprint,
            canonicalPath: file.path,
            parserVersion: version,
            stamp: file.stamp,
            walStamp: file.walStamp,
            malformed: res.malformed,
            cursorJson: null,
            records: res.records,
          };
        } else {
          const res = await scanOpenCodeDb(file.path, cursor, signal);
          signal.throwIfAborted();
          write = {
            provider: 'opencode',
            rootFingerprint: root.fingerprint,
            canonicalPath: file.path,
            parserVersion: version,
            stamp: file.stamp,
            walStamp: file.walStamp,
            malformed: res.malformed,
            cursorJson: res.cursorJson ?? null,
            records: res.records,
            ...(res.incremental ? { incremental: 'replace' as const } : {}),
          };
        }
      } else {
        const res = scanCustomLedgerDb(file.path);
        signal.throwIfAborted();
        write = {
          provider: 'custom',
          rootFingerprint: root.fingerprint,
          canonicalPath: file.path,
          parserVersion: version,
          stamp: file.stamp,
          walStamp: file.walStamp,
          malformed: res.malformed,
          cursorJson: null,
          records: res.records,
        };
      }

      batch.push(write);
      if (batch.length >= COMMIT_BATCH_SIZE) flush();
    } catch (error) {
      if (signal.aborted) throw error;
      skippedByScan++;
      failedPaths.add(file.path);
      const reason = classifyScanError(error);
      if (rootError === null) rootError = reason;
      log.debug({
        msg: 'usage summary file scan skipped',
        provider: root.provider,
        reason,
        err: error instanceof Error ? error.message : String(error),
      });
    }
    await yielder.maybeYield(signal);
  }

  flush();
  return { reason: rootError, skippedByScan, failedPaths };
}
