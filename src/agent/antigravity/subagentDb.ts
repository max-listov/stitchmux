import type { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RuntimeSubagentState } from '../../runtime/projectionSchema.ts';
import { errnoCode } from '../../util/errno.ts';
import { withReadOnlySqlite } from '../../util/sqliteReadOnly.ts';
import { antigravityManagedPath } from './managedPath.ts';
import { normalizeIsoTimestamp } from './subagentTelemetry.ts';

export const ANTIGRAVITY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const MAX_SUBAGENTS = 32;
const MAX_LINEAGE_DEPTH = 8;

export interface SubagentDbRow {
  conversationId: string;
  parentConversationId: string;
  nestingDepth: number | null;
  agentName: string | null;
  state: RuntimeSubagentState;
  stepCount: number | null;
  lastModifiedTime: string | null;
}

/** Path to Antigravity's live SQLite summary index under a profile data directory. */
export function antigravitySummariesDbPath(dataDir: string): string {
  return join(dataDir, 'conversation_summaries.db');
}

/** Check whether `conversation_summaries.db` exists, is absent, or cannot be stat'd (fail-closed). */
export function summariesDbPresence(dbPath: string): 'present' | 'absent' | 'unreadable' {
  try {
    const stat = lstatSync(dbPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return 'unreadable';
    return 'present';
  } catch (error) {
    const code = errnoCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable';
  }
}

function resolveNonSymlinkDbPath(dbPath: string): string | null {
  const dir = dirname(dbPath);
  const file = basename(dbPath);
  const resolved = antigravityManagedPath(dir, [file], 'file');
  if (resolved === null) return null;
  try {
    const walStat = lstatSync(`${resolved}-wal`);
    if (walStat.isSymbolicLink() || !walStat.isFile()) return null;
  } catch (error) {
    const code = errnoCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
  }
  return resolved;
}

/**
 * Open a live WAL-mode Antigravity SQLite database strictly read-only via the shared zero-mutation
 * helper. Returns `null` when the file is absent, symlinked, or cannot be read.
 */
export function withReadOnlySummariesDb<T>(
  dbPath: string,
  fn: (db: Database) => T,
): T | null {
  const safePath = resolveNonSymlinkDbPath(dbPath);
  if (safePath === null) return null;
  try {
    return withReadOnlySqlite(safePath, fn, { busyTimeoutMs: 1000 });
  } catch {
    return null;
  }
}

function isTruthyFlag(value: unknown): boolean {
  return value === 1 || value === true || value === '1' || value === 'true';
}

/** Map `conversation_summaries` row columns onto the honest subagent state vocabulary. */
function mapSubagentState(row: {
  status?: unknown;
  not_fully_idle?: unknown;
  killed?: unknown;
}): RuntimeSubagentState {
  if (isTruthyFlag(row.killed)) return 'killed';
  const status = typeof row.status === 'string' ? row.status.toUpperCase() : '';
  if (isTruthyFlag(row.not_fully_idle) || status.includes('RUNNING')) return 'working';
  if (status.includes('IDLE')) return 'idle';
  return 'unknown';
}

interface RawSummaryRow {
  conversation_id: string;
  parent_conversation_id: string;
  nesting_depth: number | null;
  agent_name: string | null;
  status: string | null;
  not_fully_idle: unknown;
  killed: unknown;
  step_count: number | null;
  last_modified_time: string | null;
}

function toDbRow(raw: RawSummaryRow): SubagentDbRow | null {
  const conversationId = raw.conversation_id?.toLowerCase() ?? '';
  const parentConversationId = raw.parent_conversation_id?.toLowerCase() ?? '';
  if (
    !ANTIGRAVITY_UUID_RE.test(conversationId) ||
    !ANTIGRAVITY_UUID_RE.test(parentConversationId)
  )
    return null;
  const agentNameRaw = typeof raw.agent_name === 'string' ? raw.agent_name.trim() : '';
  return {
    conversationId,
    parentConversationId,
    nestingDepth:
      typeof raw.nesting_depth === 'number' &&
      Number.isInteger(raw.nesting_depth) &&
      raw.nesting_depth >= 0
        ? raw.nesting_depth
        : null,
    agentName: agentNameRaw === '' ? null : agentNameRaw.slice(0, 128),
    state: mapSubagentState(raw),
    stepCount:
      typeof raw.step_count === 'number' &&
      Number.isInteger(raw.step_count) &&
      raw.step_count >= 0
        ? raw.step_count
        : null,
    lastModifiedTime: normalizeIsoTimestamp(raw.last_modified_time),
  };
}

/** Query all direct and nested descendant conversations of `parentConversationId` from WAL SQLite. */
export function querySubagentsFromDb(
  dbPath: string,
  parentConversationId: string,
): SubagentDbRow[] {
  if (!ANTIGRAVITY_UUID_RE.test(parentConversationId)) return [];
  const rows = withReadOnlySummariesDb(dbPath, (db) => {
    const stmt = db.query<RawSummaryRow, [string, number, number]>(`
      WITH RECURSIVE tree(
        conversation_id,
        parent_conversation_id,
        nesting_depth,
        agent_name,
        status,
        not_fully_idle,
        killed,
        step_count,
        last_modified_time,
        depth
      ) AS (
        SELECT
          conversation_id,
          parent_conversation_id,
          nesting_depth,
          agent_name,
          status,
          not_fully_idle,
          killed,
          step_count,
          last_modified_time,
          1
        FROM conversation_summaries
        WHERE parent_conversation_id = ?1
        UNION ALL
        SELECT
          cs.conversation_id,
          cs.parent_conversation_id,
          cs.nesting_depth,
          cs.agent_name,
          cs.status,
          cs.not_fully_idle,
          cs.killed,
          cs.step_count,
          cs.last_modified_time,
          t.depth + 1
        FROM conversation_summaries cs
        JOIN tree t ON cs.parent_conversation_id = t.conversation_id
        WHERE t.depth < ?2
      )
      SELECT
        conversation_id,
        parent_conversation_id,
        nesting_depth,
        agent_name,
        status,
        not_fully_idle,
        killed,
        step_count,
        last_modified_time
      FROM tree
      ORDER BY last_modified_time DESC, conversation_id ASC
      LIMIT ?3
    `);
    return stmt.all(parentConversationId, MAX_LINEAGE_DEPTH, MAX_SUBAGENTS);
  });
  if (!rows) return [];
  const out: SubagentDbRow[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const row = toDbRow(raw);
    if (row === null || seen.has(row.conversationId)) continue;
    seen.add(row.conversationId);
    out.push(row);
  }
  return out;
}

/** Batch-read summary state for a known set of conversation UUIDs (used when enriching transcripts). */
export function querySubagentStatesById(
  dataDir: string,
  ids: readonly string[],
): Map<string, SubagentDbRow> {
  const result = new Map<string, SubagentDbRow>();
  const valid = [
    ...new Set(
      ids.map((id) => id.toLowerCase()).filter((id) => ANTIGRAVITY_UUID_RE.test(id)),
    ),
  ];
  if (valid.length === 0) return result;
  const dbPath = antigravityManagedPath(dataDir, ['conversation_summaries.db'], 'file');
  if (dbPath === null) return result;
  withReadOnlySummariesDb(dbPath, (db) => {
    const stmt = db.query<RawSummaryRow, [string]>(`
      SELECT
        conversation_id,
        parent_conversation_id,
        nesting_depth,
        agent_name,
        status,
        not_fully_idle,
        killed,
        step_count,
        last_modified_time
      FROM conversation_summaries
      WHERE conversation_id = ?1
      LIMIT 1
    `);
    for (const id of valid) {
      const raw = stmt.get(id);
      if (!raw) continue;
      const agentNameRaw =
        typeof raw.agent_name === 'string' ? raw.agent_name.trim() : '';
      result.set(id, {
        conversationId: id,
        parentConversationId: raw.parent_conversation_id?.toLowerCase() ?? '',
        nestingDepth:
          typeof raw.nesting_depth === 'number' &&
          Number.isInteger(raw.nesting_depth) &&
          raw.nesting_depth >= 0
            ? raw.nesting_depth
            : null,
        agentName: agentNameRaw === '' ? null : agentNameRaw.slice(0, 128),
        state: mapSubagentState(raw),
        stepCount:
          typeof raw.step_count === 'number' &&
          Number.isInteger(raw.step_count) &&
          raw.step_count >= 0
            ? raw.step_count
            : null,
        lastModifiedTime: normalizeIsoTimestamp(raw.last_modified_time),
      });
    }
  });
  return result;
}

/** Check whether `childId` is a confirmed descendant of `parentId` in `conversation_summaries.db`. */
export function isDescendantInDb(
  dbPath: string,
  parentId: string,
  childId: string,
): boolean {
  if (!ANTIGRAVITY_UUID_RE.test(parentId) || !ANTIGRAVITY_UUID_RE.test(childId))
    return false;
  if (parentId === childId) return false;
  const confirmed = withReadOnlySummariesDb(dbPath, (db) => {
    const stmt = db.query<{ parent_conversation_id: string | null }, [string]>(
      'SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1',
    );
    let current = childId;
    const visited = new Set<string>([childId]);
    for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth++) {
      const row = stmt.get(current);
      const next = row?.parent_conversation_id?.trim().toLowerCase() ?? '';
      if (next === '') return false;
      if (next === parentId) return true;
      if (!ANTIGRAVITY_UUID_RE.test(next) || visited.has(next)) return false;
      visited.add(next);
      current = next;
    }
    return false;
  });
  return confirmed === true;
}

/** Fast filesystem stamp covering both the SQLite DB and its `-wal` journal to avoid idle queries. */
export function subagentDbStamp(dataDir: string): string {
  const part = (segment: string) => {
    const resolved = antigravityManagedPath(dataDir, [segment], 'file');
    if (resolved === null) return 'absent';
    try {
      const s = lstatSync(resolved);
      if (s.isSymbolicLink() || !s.isFile()) return 'absent';
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return 'absent';
    }
  };
  return `${part('conversation_summaries.db')}|${part('conversation_summaries.db-wal')}`;
}

export interface AntigravityIdleCheck {
  readonly status: 'idle' | 'active' | 'unreadable' | 'absent';
  readonly notFullyIdle: boolean;
  readonly activeChildren: number;
  readonly observedDescendantIds: ReadonlySet<string>;
}

interface RawIdleRow {
  status: string | null;
  not_fully_idle: unknown;
  killed: unknown;
  title?: unknown;
}

interface RawDescendantIdleRow extends RawIdleRow {
  conversation_id: string;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

function isRowActive(row: RawIdleRow): boolean {
  if (isTruthyFlag(row.killed)) return false;
  if (isTruthyFlag(row.not_fully_idle)) return true;
  return typeof row.status === 'string' && row.status.toUpperCase().includes('RUNNING');
}

/**
 * WAL-safe read-only idle inspection for sleep proof.
 *
 * Fail-closed: if `conversation_summaries.db` exists on disk but cannot be opened or queried,
 * reports `status: 'unreadable'` so sleep refuses rather than assuming no subagent is running.
 */
export function inspectAntigravityConversationIdle(
  dbPath: string,
  conversationId: string,
): AntigravityIdleCheck {
  const normalized = conversationId.toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalized)) {
    return {
      status: 'absent',
      notFullyIdle: false,
      activeChildren: 0,
      observedDescendantIds: EMPTY_IDS,
    };
  }
  const presence = summariesDbPresence(dbPath);
  if (presence !== 'present') {
    return {
      status: presence,
      notFullyIdle: false,
      activeChildren: 0,
      observedDescendantIds: EMPTY_IDS,
    };
  }
  const result = withReadOnlySummariesDb(dbPath, (db) => {
    const selfRow = db
      .query<RawIdleRow, [string]>(
        'SELECT status, not_fully_idle, killed FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1',
      )
      .get(normalized);
    const notFullyIdle = selfRow !== null && isRowActive(selfRow);
    const descendants = db
      .query<RawDescendantIdleRow, [string, number]>(`
        WITH RECURSIVE tree(conversation_id, status, not_fully_idle, killed, depth) AS (
          SELECT conversation_id, status, not_fully_idle, killed, 1
          FROM conversation_summaries
          WHERE parent_conversation_id = ?1
          UNION ALL
          SELECT cs.conversation_id, cs.status, cs.not_fully_idle, cs.killed, t.depth + 1
          FROM conversation_summaries cs
          JOIN tree t ON cs.parent_conversation_id = t.conversation_id
          WHERE t.depth < ?2
        )
        SELECT conversation_id, status, not_fully_idle, killed FROM tree
      `)
      .all(normalized, MAX_LINEAGE_DEPTH);
    let activeChildren = 0;
    const observedDescendantIds = new Set<string>();
    for (const child of descendants) {
      observedDescendantIds.add(child.conversation_id.toLowerCase());
      if (isRowActive(child)) activeChildren++;
    }
    return {
      status:
        notFullyIdle || activeChildren > 0 ? ('active' as const) : ('idle' as const),
      notFullyIdle,
      activeChildren,
      observedDescendantIds,
    };
  });
  return (
    result ?? {
      status: 'unreadable',
      notFullyIdle: false,
      activeChildren: 0,
      observedDescendantIds: EMPTY_IDS,
    }
  );
}

export interface AntigravityConversationSummaryRow {
  readonly conversationId: string;
  readonly parentConversationId: string;
  readonly nestingDepth: number;
  readonly workspaceUris: string;
  readonly status: string;
  readonly source: string;
  readonly lastModifiedTime: string;
  readonly notFullyIdle: boolean;
  readonly killed: boolean;
  /** The name Antigravity gave the conversation (its list label); `null` while it has none. */
  readonly title: string | null;
}

export interface RawConversationRow {
  conversation_id: string;
  parent_conversation_id: string | null;
  nesting_depth: number | null;
  workspace_uris: string | null;
  status: string | null;
  source: string | null;
  last_modified_time: string | null;
  not_fully_idle: unknown;
  killed: unknown;
  title?: unknown;
}

/** Normalize a raw `conversation_summaries` SQLite row, or return `null` if its UUID is invalid. */
export function normalizeConversationSummaryRow(
  raw: RawConversationRow,
): AntigravityConversationSummaryRow | null {
  const conversationId = raw.conversation_id?.trim().toLowerCase() ?? '';
  if (!ANTIGRAVITY_UUID_RE.test(conversationId)) return null;
  const parentRaw = raw.parent_conversation_id?.trim().toLowerCase() ?? '';
  return {
    conversationId,
    parentConversationId: ANTIGRAVITY_UUID_RE.test(parentRaw) ? parentRaw : '',
    nestingDepth:
      typeof raw.nesting_depth === 'number' && Number.isInteger(raw.nesting_depth)
        ? Math.max(0, raw.nesting_depth)
        : 0,
    workspaceUris: typeof raw.workspace_uris === 'string' ? raw.workspace_uris : '',
    status: typeof raw.status === 'string' ? raw.status : '',
    source: typeof raw.source === 'string' ? raw.source : '',
    lastModifiedTime:
      typeof raw.last_modified_time === 'string' ? raw.last_modified_time : '',
    notFullyIdle: isTruthyFlag(raw.not_fully_idle),
    killed: isTruthyFlag(raw.killed),
    title: conversationTitle(raw.title),
  };
}

/** Antigravity stores "no title yet" as `''`; a title is one line, bounded like the wire's. */
function conversationTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const line = raw.replace(/\s+/g, ' ').trim();
  return line === '' ? null : [...line].slice(0, 256).join('');
}

/**
 * The column list a summary row is read with. `title` is read where the store has it: a store
 * without the column still lists its conversations instead of failing the whole read.
 */
export function conversationSummaryColumns(db: Database): string {
  const hasTitle =
    db
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('conversation_summaries') WHERE name = 'title'",
      )
      .get() !== null;
  return [
    'conversation_id',
    'parent_conversation_id',
    'nesting_depth',
    'workspace_uris',
    'status',
    'source',
    'last_modified_time',
    'not_fully_idle',
    'killed',
    hasTitle ? 'title' : 'NULL AS title',
  ].join(', ');
}

/** Read bounded conversation summary rows from a profile's WAL SQLite DB strictly read-only. */
export function listAntigravityConversations(
  dbPath: string,
  limit = 512,
): AntigravityConversationSummaryRow[] {
  const rows = withReadOnlySummariesDb(dbPath, (db) =>
    db
      .query<RawConversationRow, [number]>(`
        SELECT ${conversationSummaryColumns(db)}
        FROM conversation_summaries
        ORDER BY last_modified_time DESC, conversation_id ASC
        LIMIT ?1
      `)
      .all(limit),
  );
  if (!rows) return [];
  const out: AntigravityConversationSummaryRow[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const normalized = normalizeConversationSummaryRow(raw);
    if (!normalized || seen.has(normalized.conversationId)) continue;
    seen.add(normalized.conversationId);
    out.push(normalized);
  }
  return out;
}
