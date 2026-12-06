import { lstatSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { isRecord, str } from '../../agent/transcript/normalize.ts';
import { withReadOnlySqliteAsync } from '../../util/sqliteReadOnly.ts';
import {
  isNonZeroTotals,
  nonNegInt,
  parseTimestampMs,
  type ScannedFileOutcome,
  type ScannedUsageRecord,
  YieldTimer,
} from './types.ts';

export const OPENCODE_PARSER_VERSION = 2;

const DB_PAGE_ROWS = 250;
/** Re-read window for in-place `time_updated` edits using the indexed `time_created` column. */
const INCREMENTAL_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_MALFORMED_IDS = 1024;
const OPENCODE_DB_NAME_RE = /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/;
const LITELLM_PREFIXES = new Map<string, string>([['opencode-go', 'opencode_go']]);
const OPENCODE_GATEWAYS = new Set(['opencode', 'opencode-go']);

export const OpenCodeDbCursorSchema = z.strictObject({
  devIno: z.string().min(1),
  hasV2: z.boolean(),
  hasV1: z.boolean(),
  sessionMessageMaxRowid: z.int().nonnegative(),
  sessionMessageCount: z.int().nonnegative(),
  sessionMessageMaxCreated: z.int().nonnegative(),
  messageMaxRowid: z.int().nonnegative(),
  messageCount: z.int().nonnegative(),
  messageMaxCreated: z.int().nonnegative(),
  /** Deduplicated IDs of malformed rows so repeated lookbacks never inflate `malformed`. */
  malformedIds: z.array(z.string().min(1)).max(MAX_TRACKED_MALFORMED_IDS),
});
export type OpenCodeDbCursor = z.infer<typeof OpenCodeDbCursorSchema>;

export function isOpenCodeDbFileName(name: string): boolean {
  return OPENCODE_DB_NAME_RE.test(name);
}

/**
 * SQLite JSON projection pulling only usage/model/cost/time fields instead of full prompt/tool
 * blobs (which can exceed 1 GiB across an OpenCode DB). Falls back to raw `data` on invalid JSON
 * so malformed rows remain observable and counted accurately.
 */
const USAGE_DATA_PROJECTION = `CASE WHEN json_valid(data) THEN json_object(
  'id', json_extract(data, '$.id'),
  'role', json_extract(data, '$.role'),
  'sessionID', json_extract(data, '$.sessionID'),
  'modelID', json_extract(data, '$.modelID'),
  'providerID', json_extract(data, '$.providerID'),
  'model', json_extract(data, '$.model'),
  'tokens', json_extract(data, '$.tokens'),
  'cost', json_extract(data, '$.cost'),
  'time', json_extract(data, '$.time')
) ELSE data END`;

/**
 * Parse one OpenCode message JSON payload (works for `session_message` v2 assistant/compaction,
 * `message` v1, and legacy `storage/message/<sessionId>/<msgId>.json` files).
 *
 * OpenCode stores `tokens.output` EXCLUDING `tokens.reasoning` — we normalize to StitchMux's
 * invariant `outputTokens = output + reasoning` and `reasoningTokens = reasoning`.
 */
export function parseOpenCodeMessageJson(
  source: string,
  fallback: { id?: string; sessionId?: string; timestampMs?: number | null; role?: string },
): ScannedUsageRecord | null | 'malformed' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return 'malformed';
  }
  if (!isRecord(parsed)) return null;
  const role = str(parsed.role) ?? fallback.role;
  if (role !== undefined && role !== 'assistant') return null;

  const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
  if (!tokens) return null;
  const cache = isRecord(tokens.cache) ? tokens.cache : null;

  const modelObj = isRecord(parsed.model) ? parsed.model : null;
  const model =
    str(modelObj?.id)?.trim() ||
    str(modelObj?.modelID)?.trim() ||
    str(parsed.modelID)?.trim() ||
    '';
  if (!model) return null;

  const providerId = str(modelObj?.providerID)?.trim() || str(parsed.providerID)?.trim() || '';
  const timeObj = isRecord(parsed.time) ? parsed.time : null;
  const timestampMs = parseTimestampMs(timeObj?.created) ?? fallback.timestampMs ?? null;

  const rawOutput = nonNegInt(tokens.output);
  const reasoningTokens = nonNegInt(tokens.reasoning);
  const outputTokens = rawOutput + reasoningTokens;
  const totals = {
    uncachedInputTokens: nonNegInt(tokens.input),
    cachedInputTokens: nonNegInt(cache?.read),
    cacheCreationTokens: nonNegInt(cache?.write),
    cacheCreation1hTokens: 0,
    outputTokens,
    reasoningTokens,
  };
  if (!isNonZeroTotals(totals)) return null;

  const id = fallback.id || str(parsed.id)?.trim() || '';
  const sessionId = fallback.sessionId || str(parsed.sessionID)?.trim() || 'unknown';
  const rawCost = parsed.cost;
  const isFreeGateway = OPENCODE_GATEWAYS.has(providerId) && model.endsWith('-free');
  const reportedCostUsd =
    typeof rawCost === 'number' &&
    Number.isFinite(rawCost) &&
    (rawCost > 0 || (isFreeGateway && rawCost === 0))
      ? rawCost
      : null;

  const prefix = LITELLM_PREFIXES.get(providerId);
  const rateModel = prefix && !model.includes('/') ? `${prefix}/${model}` : null;

  return {
    dedupeKey: id ? `opencode:${id}` : `opencode:anon:${sessionId}:${timestampMs ?? 0}`,
    provider: 'opencode',
    sessionId,
    timestampMs,
    model,
    rateModel,
    speed: 'standard',
    totals,
    reportedCostUsd,
  };
}

export interface OpenCodeDbScanResult extends ScannedFileOutcome {
  /** True when only incremental deltas were fetched (caller upserts into cache instead of replacing). */
  incremental: boolean;
}

interface RawDbRow {
  row_id: number;
  id: string;
  session_id: string;
  time_created: number;
  data: string;
}

/**
 * Scan one OpenCode SQLite database (`opencode.db` / `opencode-*.db`) strictly read-only.
 * - Reads BOTH `session_message` (v2: `type IN ('assistant', 'compaction')`) and `message` (v1),
 *   excluding v1 rows already present in v2 via SQL `NOT EXISTS` so v1 never overwrites v2.
 * - Honors `session_v2` fork lineage (`fork_session_id` + `fork_boundary`) when present.
 * - Validates `(dev, ino)` + table presence before enabling incremental scan and tracks exact
 *   idempotent malformed row IDs so repeated lookbacks never inflate `malformed`.
 */
export async function scanOpenCodeDb(
  dbPath: string,
  previousCursorJson: string | null,
  signal?: AbortSignal,
): Promise<OpenCodeDbScanResult> {
  const yielder = new YieldTimer();
  const stat = lstatSync(dbPath, { bigint: true });
  const devIno = `${stat.dev}:${stat.ino}`;

  let previousCursor: OpenCodeDbCursor | null = null;
  if (previousCursorJson) {
    try {
      const parsed = OpenCodeDbCursorSchema.safeParse(JSON.parse(previousCursorJson));
      if (parsed.success) previousCursor = parsed.data;
    } catch {
      previousCursor = null;
    }
  }

  const byKey = new Map<string, ScannedUsageRecord>();
  const malformedIdSet = new Set<string>();
  let extraMalformed = 0;

  const collected = await withReadOnlySqliteAsync(
    dbPath,
    async (db) => {
      const tables = new Set(
        (
          db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      const hasV2 = tables.has('session_message');
      const hasV1 = tables.has('message');
      if (!hasV2 && !hasV1) {
        return {
          v2Rows: [] as RawDbRow[],
          v1Rows: [] as RawDbRow[],
          forkCutoffs: new Map<string, number>(),
          nextCursorBase: {
            devIno,
            hasV2,
            hasV1,
            sessionMessageMaxRowid: 0,
            sessionMessageCount: 0,
            sessionMessageMaxCreated: 0,
            messageMaxRowid: 0,
            messageCount: 0,
            messageMaxCreated: 0,
          },
          incremental: false,
        };
      }

      const tableStats = (table: 'session_message' | 'message') =>
        db
          .query(
            `SELECT COALESCE(MAX(rowid), 0) AS maxRowid, COUNT(*) AS cnt, COALESCE(MAX(time_created), 0) AS maxCreated FROM ${table}`,
          )
          .get() as { maxRowid: number; cnt: number; maxCreated: number };

      const v2Stats = hasV2
        ? tableStats('session_message')
        : { maxRowid: 0, cnt: 0, maxCreated: 0 };
      const v1Stats = hasV1 ? tableStats('message') : { maxRowid: 0, cnt: 0, maxCreated: 0 };

      // Load optional `session_v2` fork boundaries so copied parent messages in forked sessions
      // are skipped when they received newly minted message IDs.
      const forkCutoffs = new Map<string, number>();
      if (tables.has('session_v2')) {
        const cols = new Set(
          (db.query('PRAGMA table_info(session_v2)').all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        if (cols.has('id') && cols.has('fork_session_id') && cols.has('fork_boundary')) {
          const forks = db
            .query(
              'SELECT id, fork_boundary FROM session_v2 WHERE fork_session_id IS NOT NULL AND fork_boundary IS NOT NULL',
            )
            .all() as Array<{ id: string; fork_boundary: number }>;
          for (const f of forks) {
            if (typeof f.id === 'string' && typeof f.fork_boundary === 'number') {
              forkCutoffs.set(f.id, f.fork_boundary);
            }
          }
        }
      }

      const canIncremental =
        previousCursor !== null &&
        previousCursor.devIno === devIno &&
        previousCursor.hasV2 === hasV2 &&
        previousCursor.hasV1 === hasV1 &&
        v2Stats.maxRowid >= previousCursor.sessionMessageMaxRowid &&
        v2Stats.cnt >= previousCursor.sessionMessageCount &&
        v1Stats.maxRowid >= previousCursor.messageMaxRowid &&
        v1Stats.cnt >= previousCursor.messageCount;

      const v2Rows: RawDbRow[] = [];
      if (hasV2) {
        const seenIds = new Set<string>();
        const pushV2 = (page: RawDbRow[]) => {
          for (const r of page) {
            if (!seenIds.has(r.id)) {
              seenIds.add(r.id);
              v2Rows.push(r);
            }
          }
        };
        if (canIncremental && previousCursor !== null) {
          let after = previousCursor.sessionMessageMaxRowid;
          const byRowid = db.query(
            `SELECT rowid AS row_id, id, session_id, time_created, ${USAGE_DATA_PROJECTION} AS data
             FROM session_message
             WHERE rowid > ? AND type IN ('assistant', 'compaction')
             ORDER BY rowid ASC LIMIT ?`,
          );
          for (;;) {
            signal?.throwIfAborted();
            const page = byRowid.all(after, DB_PAGE_ROWS) as RawDbRow[];
            if (page.length === 0) break;
            after = (page[page.length - 1] as RawDbRow).row_id;
            pushV2(page);
            if (page.length < DB_PAGE_ROWS) break;
            await yielder.maybeYield(signal);
          }

          const sinceCreated = Math.max(
            0,
            previousCursor.sessionMessageMaxCreated - INCREMENTAL_LOOKBACK_MS,
          );
          let lookbackAfter = 0;
          const byRecent = db.query(
            `SELECT rowid AS row_id, id, session_id, time_created, ${USAGE_DATA_PROJECTION} AS data
             FROM session_message
             WHERE time_created >= ? AND rowid > ? AND type IN ('assistant', 'compaction')
             ORDER BY rowid ASC LIMIT ?`,
          );
          for (;;) {
            signal?.throwIfAborted();
            const page = byRecent.all(sinceCreated, lookbackAfter, DB_PAGE_ROWS) as RawDbRow[];
            if (page.length === 0) break;
            lookbackAfter = (page[page.length - 1] as RawDbRow).row_id;
            pushV2(page);
            if (page.length < DB_PAGE_ROWS) break;
            await yielder.maybeYield(signal);
          }
        } else {
          let after = 0;
          const stmt = db.query(
            `SELECT rowid AS row_id, id, session_id, time_created, ${USAGE_DATA_PROJECTION} AS data
             FROM session_message
             WHERE rowid > ? AND type IN ('assistant', 'compaction')
             ORDER BY rowid ASC LIMIT ?`,
          );
          for (;;) {
            signal?.throwIfAborted();
            const page = stmt.all(after, DB_PAGE_ROWS) as RawDbRow[];
            if (page.length === 0) break;
            after = (page[page.length - 1] as RawDbRow).row_id;
            pushV2(page);
            if (page.length < DB_PAGE_ROWS) break;
            await yielder.maybeYield(signal);
          }
        }
      }

      const v1Rows: RawDbRow[] = [];
      if (hasV1) {
        const v2Guard = hasV2
          ? 'AND NOT EXISTS (SELECT 1 FROM session_message sm WHERE sm.id = m.id)'
          : '';
        const seenIds = new Set<string>();
        const pushV1 = (page: RawDbRow[]) => {
          for (const r of page) {
            if (!seenIds.has(r.id)) {
              seenIds.add(r.id);
              v1Rows.push(r);
            }
          }
        };
        if (canIncremental && previousCursor !== null) {
          let after = previousCursor.messageMaxRowid;
          const byRowid = db.query(
            `SELECT m.rowid AS row_id, m.id, m.session_id, m.time_created, ${USAGE_DATA_PROJECTION.replaceAll('data', 'm.data')} AS data
             FROM message m
             WHERE m.rowid > ? ${v2Guard}
             ORDER BY m.rowid ASC LIMIT ?`,
          );
          for (;;) {
            signal?.throwIfAborted();
            const page = byRowid.all(after, DB_PAGE_ROWS) as RawDbRow[];
            if (page.length === 0) break;
            after = (page[page.length - 1] as RawDbRow).row_id;
            pushV1(page);
            if (page.length < DB_PAGE_ROWS) break;
            await yielder.maybeYield(signal);
          }

          // Also refresh recently created v1 rows updated in-place after initial insert.
          const sinceCreated = Math.max(
            0,
            previousCursor.messageMaxCreated - INCREMENTAL_LOOKBACK_MS,
          );
          let lookbackAfter = 0;
          const byRecent = db.query(
            `SELECT m.rowid AS row_id, m.id, m.session_id, m.time_created, ${USAGE_DATA_PROJECTION.replaceAll('data', 'm.data')} AS data
             FROM message m
             WHERE m.time_created >= ? AND m.rowid > ? ${v2Guard}
             ORDER BY m.rowid ASC LIMIT ?`,
          );
          for (;;) {
            signal?.throwIfAborted();
            const page = byRecent.all(sinceCreated, lookbackAfter, DB_PAGE_ROWS) as RawDbRow[];
            if (page.length === 0) break;
            lookbackAfter = (page[page.length - 1] as RawDbRow).row_id;
            pushV1(page);
            if (page.length < DB_PAGE_ROWS) break;
            await yielder.maybeYield(signal);
          }
        } else {
          let after = 0;
          const stmt = db.query(
            `SELECT m.rowid AS row_id, m.id, m.session_id, m.time_created, ${USAGE_DATA_PROJECTION.replaceAll('data', 'm.data')} AS data
             FROM message m
             WHERE m.rowid > ? ${v2Guard}
             ORDER BY m.rowid ASC LIMIT ?`,
          );
          for (;;) {
            signal?.throwIfAborted();
            const page = stmt.all(after, DB_PAGE_ROWS) as RawDbRow[];
            if (page.length === 0) break;
            after = (page[page.length - 1] as RawDbRow).row_id;
            pushV1(page);
            if (page.length < DB_PAGE_ROWS) break;
            await yielder.maybeYield(signal);
          }
        }
      }

      return {
        v2Rows,
        v1Rows,
        forkCutoffs,
        nextCursorBase: {
          devIno,
          hasV2,
          hasV1,
          sessionMessageMaxRowid: v2Stats.maxRowid,
          sessionMessageCount: v2Stats.cnt,
          sessionMessageMaxCreated: v2Stats.maxCreated,
          messageMaxRowid: v1Stats.maxRowid,
          messageCount: v1Stats.cnt,
          messageMaxCreated: v1Stats.maxCreated,
        },
        incremental: canIncremental,
      };
    },
    { busyTimeoutMs: 1000 },
  );

  if (collected.incremental && previousCursor !== null) {
    for (const id of previousCursor.malformedIds) malformedIdSet.add(id);
  }

  const recordMalformed = (rowKey: string) => {
    if (malformedIdSet.has(rowKey)) return;
    if (malformedIdSet.size < MAX_TRACKED_MALFORMED_IDS) malformedIdSet.add(rowKey);
    else extraMalformed++;
  };

  for (let i = 0; i < collected.v2Rows.length; i++) {
    const r = collected.v2Rows[i];
    if (!r) continue;
    const forkCutoff = collected.forkCutoffs.get(r.session_id);
    if (forkCutoff !== undefined && r.time_created <= forkCutoff) continue;
    const rowKey = `v2:${r.id}`;
    const rec = parseOpenCodeMessageJson(r.data, {
      id: r.id,
      sessionId: r.session_id,
      timestampMs: r.time_created,
      role: 'assistant',
    });
    if (rec === 'malformed') {
      recordMalformed(rowKey);
    } else {
      malformedIdSet.delete(rowKey);
      if (rec !== null) byKey.set(rec.dedupeKey, rec);
    }
    if ((i & 127) === 127) await yielder.maybeYield(signal);
  }

  for (let i = 0; i < collected.v1Rows.length; i++) {
    const r = collected.v1Rows[i];
    if (!r) continue;
    const key = `opencode:${r.id}`;
    if (byKey.has(key)) continue;
    const rowKey = `v1:${r.id}`;
    const rec = parseOpenCodeMessageJson(r.data, {
      id: r.id,
      sessionId: r.session_id,
      timestampMs: r.time_created,
    });
    if (rec === 'malformed') {
      recordMalformed(rowKey);
    } else {
      malformedIdSet.delete(rowKey);
      if (rec !== null) byKey.set(rec.dedupeKey, rec);
    }
    if ((i & 127) === 127) await yielder.maybeYield(signal);
  }

  const nextCursor: OpenCodeDbCursor = {
    ...collected.nextCursorBase,
    malformedIds: [...malformedIdSet],
  };

  return {
    records: [...byKey.values()],
    malformed: malformedIdSet.size + extraMalformed,
    cursorJson: JSON.stringify(nextCursor),
    incremental: collected.incremental,
  };
}

/** Scan one legacy OpenCode JSON message file (`storage/message/<sessionId>/<msgId>.json`). */
export function scanOpenCodeLegacyFile(filePath: string): ScannedFileOutcome {
  const id = basename(filePath, '.json');
  const raw = readFileSync(filePath, 'utf8');
  const parsed = parseOpenCodeMessageJson(raw, { id });
  if (parsed === 'malformed') return { records: [], malformed: 1 };
  if (parsed === null) return { records: [], malformed: 0 };
  return { records: [parsed], malformed: 0 };
}
