import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomicSync } from 'stitchkit/files';
import { CACHE_DIR } from '../../config/paths.ts';
import { errnoCode } from '../../util/errno.ts';

import { isSqliteBusy } from '../sqliteBusy.ts';
import type { UsageProvider, UsageSpeed } from '../summarySchema.ts';
import { mergeDuplicateRecords, type ScannedUsageRecord } from './types.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files (
  file_id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  root_fingerprint TEXT NOT NULL,
  canonical_path TEXT NOT NULL UNIQUE,
  parser_version INTEGER NOT NULL,
  stamp TEXT NOT NULL,
  wal_stamp TEXT NOT NULL,
  malformed INTEGER NOT NULL DEFAULT 0,
  cursor_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_root ON files(root_fingerprint);

CREATE TABLE IF NOT EXISTS records (
  file_id INTEGER NOT NULL,
  dedupe_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ts_ms INTEGER,
  model TEXT NOT NULL,
  rate_model TEXT,
  speed TEXT NOT NULL,
  uncached_input INTEGER NOT NULL,
  cached_input INTEGER NOT NULL,
  cache_creation INTEGER NOT NULL,
  cache_creation_1h INTEGER NOT NULL,
  output INTEGER NOT NULL,
  reasoning INTEGER NOT NULL,
  reported_cost_usd REAL,
  PRIMARY KEY (file_id, dedupe_key),
  FOREIGN KEY (file_id) REFERENCES files(file_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_records_ts ON records(ts_ms);
CREATE INDEX IF NOT EXISTS idx_records_file ON records(file_id);
`;

const SCHEMA_OBJECTS = [
  'files',
  'idx_files_root',
  'records',
  'idx_records_ts',
  'idx_records_file',
];

export interface CachedFileRow {
  fileId: number;
  provider: UsageProvider;
  rootFingerprint: string;
  canonicalPath: string;
  parserVersion: number;
  stamp: string;
  walStamp: string;
  malformed: number;
  cursorJson: string | null;
  updatedAt: number;
}

export interface CacheFileWrite {
  provider: UsageProvider;
  rootFingerprint: string;
  canonicalPath: string;
  parserVersion: number;
  stamp: string;
  walStamp: string;
  malformed: number;
  cursorJson: string | null;
  records: readonly ScannedUsageRecord[];
  /** The rows of this file stay and these add to them. A key met again takes the place of its row,
   *  or merges with it where the file holds several copies of one request. */
  incremental?: 'replace' | 'merge';
}

export interface StreamedCachedRecord {
  sourceFingerprint: string;
  record: ScannedUsageRecord;
}

/** Deterministic private cache file path scoped by `stateDir` (isolates tests and instances). */
export function usageSummaryCachePath(stateDir: string): string {
  const key = createHash('sha256').update(stateDir).digest('hex').slice(0, 24);
  return join(CACHE_DIR, 'usage-summary', `${key}.sqlite`);
}

function ensurePrivateDirTree(dir: string): void {
  const missing: string[] = [];
  let cursor = dir;
  while (!existsSync(cursor)) {
    missing.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    const target = missing[i];
    if (!target) continue;
    try {
      mkdirSync(target, { mode: 0o700 });
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
    }
    chmodSync(target, 0o700);
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort tighten if dir already existed with broader permissions.
  }
}

function createPrivateSqliteFile(dbPath: string): void {
  ensurePrivateDirTree(dirname(dbPath));
  try {
    writeFileAtomicSync(dbPath, new Uint8Array(0), { replace: false, mode: 0o600 });
  } catch (error) {
    if (errnoCode(error) !== 'EEXIST') throw error;
  }
}

/**
 * Persistent relational SQLite/WAL scan cache for `usage.summary`.
 *
 * - Created `0o600` at birth inside a `0o700` directory via `writeFileAtomicSync({ replace: false })`.
 * - Pure reads never acquire write locks; schema initialization runs only when objects are missing.
 * - Commits scanned files in short batched transactions so concurrent readers stay responsive.
 */
export class UsageSummaryCache {
  readonly dbPath: string;
  private readonly db: Database;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    createPrivateSqliteFile(dbPath);
    this.db = new Database(dbPath, { create: false });
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      this.walOnce();
      if (!this.schemaPresent()) this.createSchema();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private walOnce(): void {
    const row = this.db.query<{ journal_mode?: string }, []>('PRAGMA journal_mode').get();
    if (row?.journal_mode?.toLowerCase() === 'wal') return;
    try {
      this.db.query('PRAGMA journal_mode = WAL').get();
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
    }
  }

  private schemaPresent(): boolean {
    const rows = this.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'index')",
      )
      .all();
    const present = new Set(rows.map((r) => r.name));
    return SCHEMA_OBJECTS.every((name) => present.has(name));
  }

  private createSchema(): void {
    try {
      this.db.exec(SCHEMA_SQL);
    } catch (error) {
      if (!isSqliteBusy(error) || !this.schemaPresent()) throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** List cached file metadata rows belonging to the given root fingerprints. */
  listFilesForRoots(rootFingerprints: readonly string[]): Map<string, CachedFileRow> {
    const out = new Map<string, CachedFileRow>();
    if (rootFingerprints.length === 0) return out;
    const placeholders = rootFingerprints.map(() => '?').join(',');
    const rows = this.db
      .query<FileRow, string[]>(
        `SELECT file_id, provider, root_fingerprint, canonical_path, parser_version, stamp, wal_stamp, malformed, cursor_json, updated_at
         FROM files WHERE root_fingerprint IN (${placeholders})`,
      )
      .all(...rootFingerprints);
    for (const r of rows) {
      out.set(r.canonical_path, {
        fileId: r.file_id,
        provider: r.provider,
        rootFingerprint: r.root_fingerprint,
        canonicalPath: r.canonical_path,
        parserVersion: r.parser_version,
        stamp: r.stamp,
        walStamp: r.wal_stamp,
        malformed: r.malformed,
        cursorJson: r.cursor_json,
        updatedAt: r.updated_at,
      });
    }
    return out;
  }

  /** Persist a batch of scanned files in one short `BEGIN IMMEDIATE` transaction. */
  commitBatch(writes: readonly CacheFileWrite[]): void {
    if (writes.length === 0) return;
    const now = Date.now();
    const upsertFileStmt = this.db.query<{ file_id: number }, SQLQueryBindings[]>(
      `INSERT INTO files (provider, root_fingerprint, canonical_path, parser_version, stamp, wal_stamp, malformed, cursor_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(canonical_path) DO UPDATE SET
         provider = excluded.provider,
         root_fingerprint = excluded.root_fingerprint,
         parser_version = excluded.parser_version,
         stamp = excluded.stamp,
         wal_stamp = excluded.wal_stamp,
         malformed = excluded.malformed,
         cursor_json = excluded.cursor_json,
         updated_at = excluded.updated_at
       RETURNING file_id`,
    );
    const deleteRecordsStmt = this.db.query('DELETE FROM records WHERE file_id = ?');
    const upsertRecordStmt = this.db.query(
      `INSERT INTO records (
         file_id, dedupe_key, provider, session_id, ts_ms, model, rate_model, speed,
         uncached_input, cached_input, cache_creation, cache_creation_1h, output, reasoning, reported_cost_usd
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(file_id, dedupe_key) DO UPDATE SET
         session_id = excluded.session_id,
         ts_ms = excluded.ts_ms,
         model = excluded.model,
         rate_model = excluded.rate_model,
         speed = excluded.speed,
         uncached_input = excluded.uncached_input,
         cached_input = excluded.cached_input,
         cache_creation = excluded.cache_creation,
         cache_creation_1h = excluded.cache_creation_1h,
         output = excluded.output,
         reasoning = excluded.reasoning,
         reported_cost_usd = excluded.reported_cost_usd`,
    );

    const heldStmt = this.db.query<RecordRow, [number, string]>(
      `SELECT rowid AS at, '' AS root_fingerprint, * FROM records WHERE file_id = ? AND dedupe_key = ?`,
    );

    const runTx = this.db.transaction((batch: readonly CacheFileWrite[]) => {
      for (const item of batch) {
        const row = upsertFileStmt.get(
          item.provider,
          item.rootFingerprint,
          item.canonicalPath,
          item.parserVersion,
          item.stamp,
          item.walStamp,
          item.malformed,
          item.cursorJson,
          now,
        );
        if (row === null) throw new Error('the usage cache kept no row for a file');
        const fileId = row.file_id;
        if (!item.incremental) {
          deleteRecordsStmt.run(fileId);
        }
        for (const read of item.records) {
          const row =
            item.incremental === 'merge' ? heldStmt.get(fileId, read.dedupeKey) : null;
          const rec =
            row === null ? read : mergeDuplicateRecords(streamed(row).record, read);
          upsertRecordStmt.run(
            fileId,
            rec.dedupeKey,
            rec.provider,
            rec.sessionId,
            rec.timestampMs,
            rec.model,
            rec.rateModel,
            rec.speed,
            rec.totals.uncachedInputTokens,
            rec.totals.cachedInputTokens,
            rec.totals.cacheCreationTokens,
            rec.totals.cacheCreation1hTokens,
            rec.totals.outputTokens,
            rec.totals.reasoningTokens,
            rec.reportedCostUsd,
          );
        }
      }
    });
    runTx.immediate(writes);
  }

  /** Remove cached entries for files that no longer exist under a scanned root. */
  pruneRootFiles(rootFingerprint: string, livePaths: ReadonlySet<string>): void {
    const existing = this.db
      .query<{ file_id: number; canonical_path: string }, [string]>(
        'SELECT file_id, canonical_path FROM files WHERE root_fingerprint = ?',
      )
      .all(rootFingerprint);
    const toDelete = existing
      .filter((r) => !livePaths.has(r.canonical_path))
      .map((r) => r.file_id);
    if (toDelete.length === 0) return;
    const delStmt = this.db.query('DELETE FROM files WHERE file_id = ?');
    const tx = this.db.transaction((ids: readonly number[]) => {
      for (const id of ids) delStmt.run(id);
    });
    tx.immediate(toDelete);
  }

  /**
   * Cached normalized records scoped strictly to `rootFingerprints` inside `[sinceMs, untilMs)`
   * (plus timeless `ts_ms IS NULL` when `includeUnattributed` is true), a page at a time.
   *
   * Each page is a finished statement, so the reader may give way to other work between two of them
   * while a refresh writes. A file written again in between is met once or twice, never missed:
   * its new rows come after the old ones, and duplicates are merged by whoever adds them up.
   */
  *recordPages(options: {
    rootFingerprints: readonly string[];
    sinceMs: number;
    untilMs: number;
    includeUnattributed: boolean;
  }): Generator<StreamedCachedRecord[]> {
    if (options.rootFingerprints.length === 0) return;
    const placeholders = options.rootFingerprints.map(() => '?').join(',');
    const page = (where: string) =>
      this.db.query<RecordRow, (string | number)[]>(
        `SELECT r.rowid AS at, f.root_fingerprint, r.dedupe_key, r.provider, r.session_id, r.ts_ms,
                r.model, r.rate_model, r.speed, r.uncached_input, r.cached_input, r.cache_creation,
                r.cache_creation_1h, r.output, r.reasoning, r.reported_cost_usd
         FROM records r INDEXED BY idx_records_ts
         CROSS JOIN files f ON f.file_id = r.file_id
         WHERE ${where} AND f.root_fingerprint IN (${placeholders})
         ORDER BY r.ts_ms, r.rowid LIMIT ${RECORD_PAGE}`,
      );
    const dated = page('(r.ts_ms, r.rowid) > (?, ?) AND r.ts_ms < ?');
    let [time, rowid] = [options.sinceMs, -1];
    for (;;) {
      const rows = dated.all(time, rowid, options.untilMs, ...options.rootFingerprints);
      if (rows.length > 0) yield rows.map(streamed);
      const last = rows.at(-1);
      if (last === undefined || rows.length < RECORD_PAGE) break;
      [time, rowid] = [last.ts_ms ?? time, last.at];
    }
    if (!options.includeUnattributed) return;
    const timeless = page('r.ts_ms IS NULL AND r.rowid > ?');
    for (rowid = -1; ; ) {
      const rows = timeless.all(rowid, ...options.rootFingerprints);
      if (rows.length > 0) yield rows.map(streamed);
      const last = rows.at(-1);
      if (last === undefined || rows.length < RECORD_PAGE) break;
      rowid = last.at;
    }
  }
}

/** A few milliseconds of reading. */
const RECORD_PAGE = 2048;

interface FileRow {
  file_id: number;
  provider: UsageProvider;
  root_fingerprint: string;
  canonical_path: string;
  parser_version: number;
  stamp: string;
  wal_stamp: string;
  malformed: number;
  cursor_json: string | null;
  updated_at: number;
}

interface RecordRow {
  at: number;
  root_fingerprint: string;
  dedupe_key: string;
  provider: UsageProvider;
  session_id: string;
  ts_ms: number | null;
  model: string;
  rate_model: string | null;
  speed: UsageSpeed;
  uncached_input: number;
  cached_input: number;
  cache_creation: number;
  cache_creation_1h: number;
  output: number;
  reasoning: number;
  reported_cost_usd: number | null;
}

const streamed = (row: RecordRow): StreamedCachedRecord => ({
  sourceFingerprint: row.root_fingerprint,
  record: {
    dedupeKey: row.dedupe_key,
    provider: row.provider,
    sessionId: row.session_id,
    timestampMs: row.ts_ms,
    model: row.model,
    rateModel: row.rate_model,
    speed: row.speed,
    totals: {
      uncachedInputTokens: row.uncached_input,
      cachedInputTokens: row.cached_input,
      cacheCreationTokens: row.cache_creation,
      cacheCreation1hTokens: row.cache_creation_1h,
      outputTokens: row.output,
      reasoningTokens: row.reasoning,
    },
    reportedCostUsd: row.reported_cost_usd,
  },
});
