import {
  ANTIGRAVITY_UUID_RE,
  type AntigravityConversationSummaryRow,
  antigravitySummariesDbPath,
  normalizeConversationSummaryRow,
  type RawConversationRow,
  summariesDbPresence,
  withReadOnlySummariesDb,
} from './subagentDb.ts';

const DEFAULT_MAX_DEPTH = 8;
const MAX_DESCENDANTS_CAP = 1024;

export type AntigravityLookupStatus = 'ok' | 'absent' | 'unreadable';

export interface AntigravityIdListResult {
  readonly status: AntigravityLookupStatus;
  readonly ids: string[];
}

export interface AntigravityRootIdsResult {
  readonly status: AntigravityLookupStatus;
  readonly roots: Map<string, string>;
}

/** Direct point query for one conversation UUID (no `LIMIT 512` list truncation). */
export function getAntigravityConversation(
  dataDir: string,
  threadId: string,
): AntigravityConversationSummaryRow | null {
  const normalized = threadId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalized)) return null;
  const dbPath = antigravitySummariesDbPath(dataDir);
  const raw = withReadOnlySummariesDb(dbPath, (db) =>
    db
      .query<RawConversationRow, [string]>(`
        SELECT
          conversation_id,
          parent_conversation_id,
          nesting_depth,
          workspace_uris,
          status,
          source,
          last_modified_time,
          not_fully_idle,
          killed
        FROM conversation_summaries
        WHERE lower(conversation_id) = lower(?1)
        LIMIT 1
      `)
      .get(normalized),
  );
  return raw ? normalizeConversationSummaryRow(raw) : null;
}

/** Walk `parent_conversation_id` upward from `threadId` and return ancestor UUIDs (parent first). */
export function listAntigravityAncestorIds(
  dataDir: string,
  threadId: string,
  maxDepth = DEFAULT_MAX_DEPTH,
): AntigravityIdListResult {
  const normalized = threadId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalized)) return { status: 'absent', ids: [] };
  const dbPath = antigravitySummariesDbPath(dataDir);
  const presence = summariesDbPresence(dbPath);
  if (presence !== 'present') return { status: presence, ids: [] };
  const depthLimit = Math.max(0, Math.floor(maxDepth));
  const ancestors = withReadOnlySummariesDb(dbPath, (db) => {
    const stmt = db.query<{ parent_conversation_id: string | null }, [string]>(
      'SELECT parent_conversation_id FROM conversation_summaries WHERE lower(conversation_id) = lower(?1) LIMIT 1',
    );
    const out: string[] = [];
    const visited = new Set<string>([normalized]);
    let current = normalized;
    for (let depth = 0; depth < depthLimit; depth++) {
      const row = stmt.get(current);
      const next = row?.parent_conversation_id?.trim().toLowerCase() ?? '';
      if (!ANTIGRAVITY_UUID_RE.test(next) || visited.has(next)) break;
      visited.add(next);
      out.push(next);
      current = next;
    }
    return out;
  });
  return ancestors === null ? { status: 'unreadable', ids: [] } : { status: 'ok', ids: ancestors };
}

/** Collapse a conversation or subagent UUID to its root conversation UUID via SQLite lineage. */
export function resolveAntigravityRootId(
  dataDir: string,
  threadId: string,
  maxDepth = DEFAULT_MAX_DEPTH,
): string {
  const normalized = threadId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalized)) return normalized;
  const res = listAntigravityAncestorIds(dataDir, normalized, maxDepth);
  return res.status === 'ok' ? (res.ids.at(-1) ?? normalized) : normalized;
}

/** Batch-resolve root conversation UUIDs for a set of thread IDs in one DB open (fail-closed on unreadable DB). */
export function resolveAntigravityRootIds(
  dataDir: string,
  threadIds: readonly string[],
  maxDepth = DEFAULT_MAX_DEPTH,
): AntigravityRootIdsResult {
  const unique = [
    ...new Set(
      threadIds.map((id) => id.trim().toLowerCase()).filter((id) => ANTIGRAVITY_UUID_RE.test(id)),
    ),
  ];
  if (unique.length === 0) return { status: 'ok', roots: new Map() };
  const dbPath = antigravitySummariesDbPath(dataDir);
  const presence = summariesDbPresence(dbPath);
  if (presence === 'absent') {
    const out = new Map<string, string>();
    for (const id of unique) out.set(id, id);
    return { status: 'absent', roots: out };
  }
  if (presence === 'unreadable') return { status: 'unreadable', roots: new Map() };
  const depthLimit = Math.max(0, Math.floor(maxDepth));
  const resolved = withReadOnlySummariesDb(dbPath, (db) => {
    const stmt = db.query<{ parent_conversation_id: string | null }, [string]>(
      'SELECT parent_conversation_id FROM conversation_summaries WHERE lower(conversation_id) = lower(?1) LIMIT 1',
    );
    const parentCache = new Map<string, string>();
    const readParent = (id: string): string => {
      const cached = parentCache.get(id);
      if (cached !== undefined) return cached;
      const row = stmt.get(id);
      const raw = row?.parent_conversation_id?.trim().toLowerCase() ?? '';
      const parent = ANTIGRAVITY_UUID_RE.test(raw) ? raw : '';
      parentCache.set(id, parent);
      return parent;
    };
    const roots = new Map<string, string>();
    for (const id of unique) {
      let current = id;
      const visited = new Set<string>([id]);
      for (let depth = 0; depth < depthLimit; depth++) {
        const next = readParent(current);
        if (next === '' || visited.has(next)) break;
        visited.add(next);
        current = next;
      }
      roots.set(id, current);
    }
    return roots;
  });
  return resolved === null
    ? { status: 'unreadable', roots: new Map() }
    : { status: 'ok', roots: resolved };
}

/** Find all direct and nested child subagent conversation UUIDs under `rootId` (cycle-safe, fail-closed on unreadable DB). */
export function listAntigravityDescendantIds(
  dataDir: string,
  rootId: string,
  maxDepth = DEFAULT_MAX_DEPTH,
): AntigravityIdListResult {
  const normalized = rootId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalized)) return { status: 'absent', ids: [] };
  const dbPath = antigravitySummariesDbPath(dataDir);
  const presence = summariesDbPresence(dbPath);
  if (presence !== 'present') return { status: presence, ids: [] };
  const depthLimit = Math.max(1, Math.floor(maxDepth));
  const rows = withReadOnlySummariesDb(dbPath, (db) =>
    db
      .query<{ conversation_id: string }, [string, number, number]>(`
        WITH RECURSIVE tree(conversation_id, depth, path) AS (
          SELECT
            lower(conversation_id),
            1,
            ',' || lower(?1) || ',' || lower(conversation_id) || ','
          FROM conversation_summaries
          WHERE lower(parent_conversation_id) = lower(?1)
          UNION ALL
          SELECT
            lower(cs.conversation_id),
            t.depth + 1,
            t.path || lower(cs.conversation_id) || ','
          FROM conversation_summaries cs
          JOIN tree t ON lower(cs.parent_conversation_id) = t.conversation_id
          WHERE t.depth < ?2
            AND instr(t.path, ',' || lower(cs.conversation_id) || ',') = 0
        )
        SELECT DISTINCT conversation_id
        FROM tree
        ORDER BY conversation_id ASC
        LIMIT ?3
      `)
      .all(normalized, depthLimit, MAX_DESCENDANTS_CAP),
  );
  if (rows === null) return { status: 'unreadable', ids: [] };
  const out: string[] = [];
  for (const row of rows) {
    const id = row.conversation_id?.trim().toLowerCase() ?? '';
    if (ANTIGRAVITY_UUID_RE.test(id) && id !== normalized) out.push(id);
  }
  return { status: 'ok', ids: out };
}
