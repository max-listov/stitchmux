import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isAntigravityProfileBinding } from '../../config/antigravityProfileSchema.ts';
import { type RuntimeSubagent, RuntimeSubagentSchema } from '../../runtime/projectionSchema.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { isRecord, str } from '../transcript/normalize.ts';
import { antigravityProfileDataDir } from './namedProfiles.ts';
import { decodeAntigravityArgs } from './plan.ts';
import { antigravityDataDir } from './preflight.ts';
import {
  ANTIGRAVITY_UUID_RE,
  antigravitySummariesDbPath,
  inspectAntigravityConversationIdle,
  isDescendantInDb,
  MAX_SUBAGENTS,
  querySubagentsFromDb,
  subagentDbStamp,
} from './subagentDb.ts';

export {
  ANTIGRAVITY_UUID_RE,
  type AntigravityConversationSummaryRow,
  type AntigravityIdleCheck,
  antigravitySummariesDbPath,
  inspectAntigravityConversationIdle,
  isDescendantInDb,
  listAntigravityConversations,
  mapSubagentState,
  querySubagentStatesById,
  querySubagentsFromDb,
  type SubagentDbRow,
  subagentDbStamp,
} from './subagentDb.ts';

const CONVERSATION_ID_RE =
  /"?conversationId"?\s*[:=]\s*"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"?/i;

export interface SubagentInvocationMeta {
  role: string | null;
  typeName: string | null;
  model: string | null;
  startedAt: string | null;
}

/** Tracks live `invoke_subagent` tool calls and merges them with transcript-recovered metadata. */
export class SubagentMetaTracker {
  private pending = new Map<string, SubagentInvocationMeta>();
  private known = new Map<string, SubagentInvocationMeta>();

  get all(): ReadonlyMap<string, SubagentInvocationMeta> {
    return this.known;
  }

  seed(entries: ReadonlyMap<string, SubagentInvocationMeta>): void {
    for (const [id, meta] of entries) {
      const existing = this.known.get(id);
      if (existing === undefined) {
        this.known.set(id, meta);
        continue;
      }
      const merged: SubagentInvocationMeta = {
        role: existing.role ?? meta.role,
        typeName: existing.typeName ?? meta.typeName,
        model: existing.model ?? meta.model,
        startedAt: existing.startedAt ?? meta.startedAt,
      };
      if (
        merged.role !== existing.role ||
        merged.typeName !== existing.typeName ||
        merged.model !== existing.model ||
        merged.startedAt !== existing.startedAt
      ) {
        this.known.set(id, merged);
      }
    }
  }

  recordCall(callId: string, rawInput: unknown): void {
    const decoded = decodeAntigravityArgs(rawInput);
    if (!isRecord(decoded)) return;
    this.pending.set(callId, {
      role: (str(decoded.Role) ?? str(decoded.role))?.slice(0, 256) ?? null,
      typeName: (str(decoded.TypeName) ?? str(decoded.typeName))?.slice(0, 128) ?? null,
      model: (str(decoded.Model) ?? str(decoded.model))?.slice(0, 128) ?? null,
      startedAt: new Date().toISOString(),
    });
    while (this.pending.size > 128) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  recordResult(callId: string, rawOutput: unknown): void {
    const childId = extractSubagentConversationId(rawOutput);
    const meta = this.pending.get(callId);
    this.pending.delete(callId);
    if (childId !== null) {
      this.known.set(childId, meta ?? { role: null, typeName: null, model: null, startedAt: null });
    }
  }
}

/** Resolve the Antigravity data directory owning a session's `brain/` and `conversation_summaries.db`. */
export function antigravitySessionDataDir(
  s: Pick<Session, 'profile'>,
  m: Pick<MachineConfig, 'antigravityDataDir'>,
): string {
  return isAntigravityProfileBinding(s.profile)
    ? antigravityProfileDataDir(m, s.profile)
    : antigravityDataDir(m);
}

/** Fast filesystem stamp for a session's `transcript.jsonl` to skip unchanged idle re-scans. */
export function subagentTranscriptStamp(transcriptPath: string | null): string {
  if (transcriptPath === null) return 'absent';
  try {
    const s = statSync(transcriptPath);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'absent';
  }
}

/** Path to a conversation's JSONL transcript under a profile data directory. */
export function antigravityChildTranscriptPath(dataDir: string, conversationId: string): string {
  return join(dataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

/** Extract a spawned subagent `conversationId` UUID from an `invoke_subagent` result payload. */
export function extractSubagentConversationId(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  if (typeof output === 'string') {
    const match = CONVERSATION_ID_RE.exec(output);
    return match?.[1] ? match[1].toLowerCase() : null;
  }
  if (isRecord(output)) {
    const direct = str(output.conversationId) ?? str(output.conversation_id);
    if (direct && ANTIGRAVITY_UUID_RE.test(direct.toLowerCase())) return direct.toLowerCase();
  }
  try {
    const serialized = JSON.stringify(output);
    const match = CONVERSATION_ID_RE.exec(serialized);
    return match?.[1] ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Scan a parent session's `transcript.jsonl` for `invoke_subagent` calls and their paired `GENERIC`
 * outputs to recover child `conversationId → { role, typeName, model, startedAt }` metadata.
 */
export function extractSubagentInvocationsFromTranscript(
  transcriptPath: string | null,
): Map<string, SubagentInvocationMeta> {
  const map = new Map<string, SubagentInvocationMeta>();
  if (transcriptPath === null || !existsSync(transcriptPath)) return map;
  let content: string;
  try {
    content = readFileSync(transcriptPath, 'utf8');
  } catch {
    return map;
  }
  const lines = content.split('\n');
  let pending: Array<{
    callId: string | null;
    name: string;
    role: string | null;
    typeName: string | null;
    model: string | null;
    startedAt: string | null;
  }> = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const type = str(entry.type);
    if (type === 'PLANNER_RESPONSE') {
      pending = [];
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      const createdAt = str(entry.created_at);
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const name = str(call.name) ?? str(call.tool_name) ?? '';
        const callId = str(call.id) ?? str(call.call_id) ?? str(call.tool_call_id) ?? null;
        const decoded =
          name === 'invoke_subagent'
            ? decodeAntigravityArgs(call.arguments ?? call.args ?? call.input)
            : null;
        const rec = isRecord(decoded) ? decoded : null;
        pending.push({
          callId,
          name,
          role: rec ? ((str(rec.Role) ?? str(rec.role))?.slice(0, 256) ?? null) : null,
          typeName: rec ? ((str(rec.TypeName) ?? str(rec.typeName))?.slice(0, 128) ?? null) : null,
          model: rec ? ((str(rec.Model) ?? str(rec.model))?.slice(0, 128) ?? null) : null,
          startedAt: createdAt,
        });
      }
      continue;
    }
    if (type === 'GENERIC') {
      const resultCallId = str(entry.tool_call_id) ?? str(entry.call_id) ?? null;
      const childId = extractSubagentConversationId(entry.content);
      let matchIndex =
        resultCallId !== null ? pending.findIndex((item) => item.callId === resultCallId) : -1;
      if (matchIndex < 0 && childId !== null && pending[0]?.name !== 'invoke_subagent') {
        matchIndex = pending.findIndex((item) => item.name === 'invoke_subagent');
      }
      const next = matchIndex >= 0 ? pending.splice(matchIndex, 1)[0] : pending.shift();
      if (next?.name === 'invoke_subagent' && childId !== null) {
        map.set(childId, {
          role: next.role,
          typeName: next.typeName,
          model: next.model,
          startedAt: next.startedAt,
        });
      }
      continue;
    }
    if (type === 'USER_INPUT') {
      pending = [];
    }
  }
  return map;
}

/**
 * Discover bounded child subagent summaries for a parent Antigravity session by merging live
 * WAL-safe `conversation_summaries.db` state with `invoke_subagent` role/typeName metadata.
 */
export function discoverAntigravitySubagents(
  dataDir: string,
  parentSessionId: string,
  knownMeta: ReadonlyMap<string, SubagentInvocationMeta>,
): RuntimeSubagent[] {
  if (!ANTIGRAVITY_UUID_RE.test(parentSessionId)) return [];
  const dbPath = antigravitySummariesDbPath(dataDir);
  const dbRows = querySubagentsFromDb(dbPath, parentSessionId);
  const byId = new Map<string, RuntimeSubagent>();

  for (const row of dbRows) {
    const meta = knownMeta.get(row.conversationId);
    const parsed = RuntimeSubagentSchema.safeParse({
      conversationId: row.conversationId,
      parentSessionId: row.parentConversationId,
      role: meta?.role ?? null,
      typeName: meta?.typeName ?? null,
      agentName: row.agentName,
      state: row.state,
      stepCount: row.stepCount,
      nestingDepth: row.nestingDepth,
      directInput: false,
    });
    if (parsed.success) byId.set(row.conversationId, parsed.data);
  }

  // Include freshly spawned subagents observed from `invoke_subagent` before SQLite flushes.
  for (const [conversationId, meta] of knownMeta) {
    if (byId.size >= MAX_SUBAGENTS) break;
    if (byId.has(conversationId) || !ANTIGRAVITY_UUID_RE.test(conversationId)) continue;
    const parsed = RuntimeSubagentSchema.safeParse({
      conversationId,
      parentSessionId,
      role: meta.role,
      typeName: meta.typeName,
      agentName: null,
      state: 'unknown',
      stepCount: null,
      nestingDepth: 1,
      directInput: false,
    });
    if (parsed.success) byId.set(conversationId, parsed.data);
  }

  return [...byId.values()].slice(0, MAX_SUBAGENTS);
}

/**
 * Reconcile live `subagents[]` from `conversation_summaries.db` and, only when a discovered
 * child still lacks confirmed `role`/`typeName` and `transcript.jsonl` has changed, re-scan the
 * parent transcript (live ACP `tool_call_update` for `invoke_subagent` may omit `rawOutput`).
 */
export function syncAntigravitySubagents(input: {
  dataDir: string;
  parentId: string;
  transcriptPath: string | null;
  force: boolean;
  stamps: { db: string; transcript: string };
  current: readonly RuntimeSubagent[];
  known: ReadonlyMap<string, SubagentInvocationMeta>;
  seed: (entries: ReadonlyMap<string, SubagentInvocationMeta>) => void;
}): RuntimeSubagent[] | null {
  const dbStamp = subagentDbStamp(input.dataDir);
  const transcriptStamp = subagentTranscriptStamp(input.transcriptPath);
  const hasMissingMeta = input.current.some((sub) => sub.role === null && sub.typeName === null);
  const transcriptChanged = transcriptStamp !== input.stamps.transcript;
  if (!input.force && dbStamp === input.stamps.db && (!hasMissingMeta || !transcriptChanged)) {
    return null;
  }
  input.stamps.db = dbStamp;
  let subagents = discoverAntigravitySubagents(input.dataDir, input.parentId, input.known);
  if (
    input.transcriptPath !== null &&
    transcriptChanged &&
    subagents.some((sub) => sub.role === null && sub.typeName === null)
  ) {
    input.stamps.transcript = transcriptStamp;
    const recovered = extractSubagentInvocationsFromTranscript(input.transcriptPath);
    if (recovered.size > 0) {
      input.seed(recovered);
      subagents = subagents.map((sub) => {
        const meta = input.known.get(sub.conversationId);
        if (!meta) return sub;
        return {
          ...sub,
          role: sub.role ?? meta.role,
          typeName: sub.typeName ?? meta.typeName,
        };
      });
    }
  }
  return subagents.length > 0 || input.current.length > 0 ? subagents : null;
}

export type AntigravitySubagentResolution =
  | { ok: true; path: string; childId: string }
  | { ok: false; reason: 'invalid-id' | 'parent-absent' | 'not-descendant'; message: string };

function isDescendantInTranscripts(
  dataDir: string,
  parentId: string,
  targetChildId: string,
  depth = 0,
  visited = new Set<string>([parentId]),
): boolean {
  if (depth >= 3) return false;
  const invocations = extractSubagentInvocationsFromTranscript(
    antigravityChildTranscriptPath(dataDir, parentId),
  );
  if (invocations.has(targetChildId)) return true;
  for (const childId of invocations.keys()) {
    if (visited.has(childId)) continue;
    visited.add(childId);
    if (isDescendantInTranscripts(dataDir, childId, targetChildId, depth + 1, visited)) return true;
  }
  return false;
}

/**
 * Whether `childId` is a descendant of `parentId` in `conversation_summaries.db` or parent
 * transcripts. Fails closed (`true`) if the DB exists on disk for this managed profile but cannot
 * be opened/read, so an unreadable DB never opens a bypass into managed subagent transcripts.
 */
export function isManagedAntigravityDescendant(
  dataDir: string,
  parentId: string,
  childId: string,
  dbPath: string = antigravitySummariesDbPath(dataDir),
): boolean {
  const normalizedParent = parentId.toLowerCase();
  const normalizedChild = childId.toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalizedChild) || !ANTIGRAVITY_UUID_RE.test(normalizedParent)) {
    return false;
  }
  if (normalizedChild === normalizedParent) return true;
  if (existsSync(dbPath)) {
    const check = inspectAntigravityConversationIdle(dbPath, normalizedParent);
    if (check.status === 'unreadable') return true;
  }
  return (
    isDescendantInDb(dbPath, normalizedParent, normalizedChild) ||
    isDescendantInTranscripts(dataDir, normalizedParent, normalizedChild)
  );
}

/**
 * Strictly verify that `agentId` is a confirmed descendant of `session.nativeSession.id` before
 * resolving its `transcript.jsonl` path. Refuses unrelated UUIDs even when their files exist on disk.
 */
export function resolveAntigravitySubagentTranscript(
  m: Pick<MachineConfig, 'antigravityDataDir'>,
  session: Pick<Session, 'nativeSession' | 'profile'>,
  agentId: string,
): AntigravitySubagentResolution {
  const normalizedChild = agentId.toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalizedChild)) {
    return {
      ok: false,
      reason: 'invalid-id',
      message: 'agent id is not one this runtime issues',
    };
  }
  const parentId = session.nativeSession?.id?.toLowerCase();
  if (!parentId || !ANTIGRAVITY_UUID_RE.test(parentId)) {
    return {
      ok: false,
      reason: 'parent-absent',
      message: 'native transcript identity is absent',
    };
  }
  if (normalizedChild === parentId) {
    return {
      ok: false,
      reason: 'not-descendant',
      message: 'requested agent does not belong to this session',
    };
  }
  const dataDir = antigravitySessionDataDir(session, m);
  const dbPath = antigravitySummariesDbPath(dataDir);
  const confirmed =
    isDescendantInDb(dbPath, parentId, normalizedChild) ||
    isDescendantInTranscripts(dataDir, parentId, normalizedChild);
  if (!confirmed) {
    return {
      ok: false,
      reason: 'not-descendant',
      message: 'requested agent does not belong to this session',
    };
  }
  return {
    ok: true,
    path: antigravityChildTranscriptPath(dataDir, normalizedChild),
    childId: normalizedChild,
  };
}

/**
 * Evaluate whether an Antigravity session has active subagents or an un-idle conversation row
 * in `conversation_summaries.db` (or in its live snapshot). Fails closed when the DB exists
 * on disk but cannot be read.
 */
export function checkAntigravitySleepChildren(
  m: Pick<MachineConfig, 'antigravityDataDir'>,
  session: Pick<Session, 'nativeSession' | 'profile'>,
  liveSubagents?: readonly RuntimeSubagent[],
): { readonly blocked: boolean; readonly count: number | null; readonly state: string } {
  const liveWorking = (liveSubagents ?? []).filter((sub) => sub.state === 'working').length;
  const nativeId = session.nativeSession?.id;
  if (!nativeId) {
    return {
      blocked: liveWorking > 0,
      count: liveWorking,
      state: liveWorking > 0 ? `live:${liveWorking}` : 'no-native-id',
    };
  }
  const dbPath = antigravitySummariesDbPath(antigravitySessionDataDir(session, m));
  const check = inspectAntigravityConversationIdle(dbPath, nativeId);
  if (check.status === 'unreadable') {
    return { blocked: true, count: null, state: 'db-unreadable' };
  }
  // `liveSubagents` comes from the cached status snapshot, which can lag live WAL SQLite writes by
  // up to one owner tick. Only count a `working` snapshot entry when SQLite does not already hold
  // an authoritative row for that descendant (before first DB flush or when the DB is absent).
  const unconfirmedLiveWorking = (liveSubagents ?? []).filter(
    (sub) =>
      sub.state === 'working' && !check.observedDescendantIds.has(sub.conversationId.toLowerCase()),
  ).length;
  const activeCount = Math.max(
    check.activeChildren + unconfirmedLiveWorking,
    check.notFullyIdle ? 1 : 0,
  );
  const blocked = check.status === 'active' || unconfirmedLiveWorking > 0;
  return {
    blocked,
    count: activeCount,
    state: `${check.status}:${check.notFullyIdle ? 1 : 0}:${activeCount}`,
  };
}
