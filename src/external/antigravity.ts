import { lstatSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityConversation,
  listAntigravityAncestorIds,
} from '../agent/antigravity/conversationLookup.ts';
import {
  antigravityProfileDataDir,
  namedAntigravityProfiles,
} from '../agent/antigravity/namedProfiles.ts';
import {
  ANTIGRAVITY_UUID_RE,
  type AntigravityConversationSummaryRow,
  antigravitySummariesDbPath,
  listAntigravityConversations,
} from '../agent/antigravity/subagentDb.ts';
import { antigravityChildTranscriptPath } from '../agent/antigravity/subagents.ts';
import { parseAntigravityTranscript } from '../agent/antigravity/transcript.ts';
import { loadPendingSessions } from '../session/pending.ts';
import { loadSessions } from '../session/registry.ts';
import type {
  ExternalSession,
  MachineConfig,
  PendingSession,
  Session,
  TranscriptMessage,
} from '../types.ts';
import { MtimeCache } from '../util/mtimeCache.ts';
import { readTailLines } from '../util/readLines.ts';
import {
  type AntigravityProfileContext,
  type AntigravityWriterInspection,
  inspectAntigravityThreadWriters,
  inspectAntigravityThreadWritersAsync,
  inspectAntigravityWriters,
  inspectAntigravityWritersAsync,
  profileThreadKey,
} from './antigravityWriters.ts';
import { antigravityExternalCapabilities } from './capabilities.ts';
import { externalSessionKey } from './keys.ts';
import { unknownTurnState } from './turnSchema.ts';
import { canonicalPath, isMissingFsError } from './writableFds.ts';

const TAIL_LINES = 500;
const TAIL_BYTES = 1024 * 1024;

type TranscriptSummary = {
  lastActivityMs: number | null;
  usedTokens: number | null;
  lastMessage: TranscriptMessage | null;
};

type AntigravityCandidate = {
  profile: string;
  dataDir: string;
  row: AntigravityConversationSummaryRow;
};

const transcriptCache = new MtimeCache<TranscriptSummary>();

/**
 * Every Antigravity conversation ID this machine already manages (registered `uuid`, ACP
 * `nativeSession.id`, and in-flight pending adopts), so managed sessions stay out of external discovery.
 */
function ownedAntigravityConversations(
  sessions: readonly Session[],
  pending: readonly PendingSession[] = [],
): Set<string> {
  const owned = new Set<string>();
  for (const s of sessions) {
    if (s.agent !== 'antigravity') continue;
    owned.add(s.uuid.toLowerCase());
    if (s.nativeSession) owned.add(s.nativeSession.id.toLowerCase());
  }
  for (const p of pending) {
    if (p.session.agent !== 'antigravity') continue;
    if (p.operation.kind === 'adopt') owned.add(p.operation.sourceThreadId.toLowerCase());
    if (p.session.nativeSession) owned.add(p.session.nativeSession.id.toLowerCase());
  }
  return owned;
}

function parseWorkspaceDir(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidates: string[] = [trimmed];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      candidates = Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === 'string').map((x) => x.trim())
        : [];
    } catch {
      candidates = [];
    }
  }
  for (const c of candidates) {
    if (c.startsWith('file://')) {
      try {
        const path = fileURLToPath(c);
        if (path.startsWith('/')) return path;
      } catch {
        // not a file URL: the next candidate decides
      }
    } else if (c.startsWith('/')) return c;
  }
  return null;
}

function parseTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function antigravityOrigin(
  row: AntigravityConversationSummaryRow,
): ExternalSession['origin'] {
  if (row.parentConversationId !== '' || row.nestingDepth > 0) return 'subagent';
  const source = row.source.trim().toLowerCase();
  if (source.includes('vscode')) return 'vscode';
  if (source.includes('desktop') || source.includes('ide') || source.includes('app'))
    return 'desktop';
  return source.includes('cli') || source.includes('acp') ? 'cli' : 'unknown';
}

const EMPTY_SUMMARY: TranscriptSummary = {
  lastActivityMs: null,
  usedTokens: null,
  lastMessage: null,
};

function readTranscriptSummary(path: string): TranscriptSummary {
  return (
    transcriptCache.get(path, () => {
      const messages = parseAntigravityTranscript(
        readTailLines(path, TAIL_LINES, TAIL_BYTES),
        1,
        undefined,
        undefined,
        1,
        { path },
      );
      let lastActivityMs: number | null = null;
      let usedTokens: number | null = null;
      let lastMessage: TranscriptMessage | null = null;
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (!msg) continue;
        if (lastActivityMs === null && msg.createdAt !== null)
          lastActivityMs = parseTimestampMs(msg.createdAt);
        if (usedTokens === null && msg.usage !== null) {
          usedTokens =
            (msg.usage.inputTokens ?? 0) +
            (msg.usage.outputTokens ?? 0) +
            (msg.usage.cacheReadTokens ?? 0) +
            (msg.usage.cacheCreationTokens ?? 0);
        }
        if (
          lastMessage === null &&
          msg.kind === 'message' &&
          (msg.role === 'user' || msg.role === 'assistant')
        )
          lastMessage = msg;
        if (lastActivityMs !== null && usedTokens !== null && lastMessage !== null) break;
      }
      return {
        lastActivityMs,
        usedTokens,
        lastMessage: lastMessage ?? messages.at(-1) ?? null,
      };
    }) ?? EMPTY_SUMMARY
  );
}

function isManagedDescendant(
  row: AntigravityConversationSummaryRow,
  byId: ReadonlyMap<string, AntigravityConversationSummaryRow>,
  managed: ReadonlySet<string>,
): boolean {
  let parent = row.parentConversationId;
  const visited = new Set<string>([row.conversationId]);
  for (let depth = 0; depth < 8 && parent !== ''; depth++) {
    if (managed.has(parent)) return true;
    if (visited.has(parent)) return false;
    visited.add(parent);
    parent = byId.get(parent)?.parentConversationId ?? '';
  }
  return false;
}

function regularFileExists(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function dirMayExist(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    return !isMissingFsError(error);
  }
}

/**
 * Resolve canonicalized, deduplicated Antigravity profile directories on this host.
 *
 * When `filterProfile` is supplied, that profile is ordered first before canonical-dir
 * deduplication so an explicitly requested profile sharing a physical directory still maps to
 * its own profile name.
 */
export function resolveAntigravityProfileContexts(
  m: Pick<MachineConfig, 'antigravityDataDir' | 'antigravityProfiles'>,
  filterProfile?: string,
): { all: AntigravityProfileContext[]; target: AntigravityProfileContext[] } {
  const bindings = namedAntigravityProfiles(m);
  const ordered =
    filterProfile === undefined
      ? bindings
      : [
          ...bindings.filter((b) => b.name === filterProfile),
          ...bindings.filter((b) => b.name !== filterProfile),
        ];
  const visited = new Set<string>();
  const all: AntigravityProfileContext[] = [];
  for (const binding of ordered) {
    const dataDir = antigravityProfileDataDir(m, binding);
    if (!dirMayExist(dataDir)) continue;
    const canonical = canonicalPath(dataDir);
    if (visited.has(canonical)) continue;
    visited.add(canonical);
    all.push({ profile: binding.name, dataDir: canonical });
  }
  const target =
    filterProfile === undefined
      ? all
      : all.filter((item) => item.profile === filterProfile);
  return { all, target };
}

function buildExternalRow(
  m: MachineConfig,
  candidate: AntigravityCandidate,
  inspection: AntigravityWriterInspection | null,
  ambiguousProfiles?: readonly string[],
): ExternalSession {
  const { row, dataDir } = candidate;
  const transcriptPath = antigravityChildTranscriptPath(dataDir, row.conversationId);
  const hasFile = regularFileExists(transcriptPath);
  const storage = hasFile ? ('stored' as const) : ('missing' as const);
  // ExternalSessionSchema.superRefine forbids claiming `dir` when `storage === 'missing'`.
  const dir = hasFile ? parseWorkspaceDir(row.workspaceUris) : null;
  const origin = antigravityOrigin(row);
  const dbTimeMs = parseTimestampMs(row.lastModifiedTime);
  const summary = hasFile ? readTranscriptSummary(transcriptPath) : EMPTY_SUMMARY;
  const lastActivityMs =
    summary.lastActivityMs !== null && dbTimeMs !== null
      ? Math.max(summary.lastActivityMs, dbTimeMs)
      : (summary.lastActivityMs ?? dbTimeMs);
  const ambiguous = (ambiguousProfiles?.length ?? 0) > 1;
  const writerEvidence = ambiguous ? 'unknown' : (inspection?.evidence ?? 'unknown');
  const writerRuntime = ambiguous ? null : (inspection?.runtime ?? null);

  return {
    key: externalSessionKey('antigravity', m.rcPrefix, row.conversationId),
    plane: 'external',
    provider: 'antigravity',
    host: m.rcPrefix,
    threadId: row.conversationId,
    ...(ambiguous ? {} : { profile: candidate.profile }),
    dir,
    path: hasFile ? transcriptPath : null,
    origin,
    storage,
    writerEvidence,
    writerRuntime,
    turnState: unknownTurnState('unsupported', 'unsupported-provider'),
    capabilities: antigravityExternalCapabilities({
      storage,
      evidence: writerEvidence,
      runtime: writerRuntime,
      origin,
      dir,
      ...(ambiguous && ambiguousProfiles ? { ambiguousProfiles } : {}),
    }),
    lastActivityMs,
    lastModel: null,
    usedTokens: summary.usedTokens,
    lastMessage: summary.lastMessage,
    ...(row.title === null ? {} : { title: row.title }),
  };
}

function collectBulkCandidates(
  m: MachineConfig,
  profiles: readonly AntigravityProfileContext[],
): Map<string, AntigravityCandidate[]> {
  const managed = ownedAntigravityConversations(loadSessions(m), loadPendingSessions(m));
  const byThread = new Map<string, AntigravityCandidate[]>();
  for (const ctx of profiles) {
    const rows = listAntigravityConversations(antigravitySummariesDbPath(ctx.dataDir));
    if (rows.length === 0) continue;
    const byId = new Map(rows.map((row) => [row.conversationId, row]));
    for (const row of rows) {
      if (managed.has(row.conversationId) || isManagedDescendant(row, byId, managed))
        continue;
      const list = byThread.get(row.conversationId) ?? [];
      list.push({ profile: ctx.profile, dataDir: ctx.dataDir, row });
      byThread.set(row.conversationId, list);
    }
  }
  return byThread;
}

function assembleBulkResults(
  m: MachineConfig,
  byThread: Map<string, AntigravityCandidate[]>,
  inspections: ReadonlyMap<string, AntigravityWriterInspection>,
): ExternalSession[] {
  const out: ExternalSession[] = [];
  for (const [threadId, entries] of byThread) {
    if (entries.length > 1) {
      const sorted = [...entries].sort((a, b) => a.profile.localeCompare(b.profile));
      const first = sorted[0];
      if (!first) continue;
      out.push(
        buildExternalRow(
          m,
          first,
          null,
          sorted.map((item) => item.profile),
        ),
      );
      continue;
    }
    const entry = entries[0];
    if (!entry) continue;
    const inspection = inspections.get(profileThreadKey(entry.profile, threadId)) ?? null;
    if (inspection?.runtime?.kind === 'managed') continue;
    out.push(buildExternalRow(m, entry, inspection));
  }
  return out.sort((a, b) => a.threadId.localeCompare(b.threadId));
}

function collectSingleCandidates(
  m: MachineConfig,
  normalizedId: string,
  profiles: readonly AntigravityProfileContext[],
): AntigravityCandidate[] {
  const managed = ownedAntigravityConversations(loadSessions(m), loadPendingSessions(m));
  if (managed.has(normalizedId)) return [];
  const matches: AntigravityCandidate[] = [];
  for (const ctx of profiles) {
    const row = getAntigravityConversation(ctx.dataDir, normalizedId);
    if (!row) continue;
    const ancestors = listAntigravityAncestorIds(ctx.dataDir, normalizedId);
    if (
      ancestors.status === 'unreadable' ||
      (row.parentConversationId !== '' &&
        (ancestors.status === 'absent' || managed.has(row.parentConversationId))) ||
      ancestors.ids.some((ancestor) => managed.has(ancestor))
    ) {
      continue;
    }
    matches.push({ profile: ctx.profile, dataDir: ctx.dataDir, row });
  }
  return matches.sort((a, b) => a.profile.localeCompare(b.profile));
}

function prepareBulkDiscovery(
  m: MachineConfig,
  filterProfile?: string,
): {
  all: AntigravityProfileContext[];
  byThread: Map<string, AntigravityCandidate[]>;
  inspectTargets: Array<{ profile: string; threadId: string }>;
} | null {
  const { all, target } = resolveAntigravityProfileContexts(m, filterProfile);
  const byThread = collectBulkCandidates(m, target);
  if (byThread.size === 0) return null;
  const inspectTargets: Array<{ profile: string; threadId: string }> = [];
  for (const [threadId, entries] of byThread) {
    if (entries.length === 1 && entries[0]) {
      inspectTargets.push({ profile: entries[0].profile, threadId });
    }
  }
  return { all, byThread, inspectTargets };
}

type SingleDiscoveryPrep =
  | { kind: 'done'; row: ExternalSession | null }
  | {
      kind: 'inspect';
      normalized: string;
      match: AntigravityCandidate;
      all: AntigravityProfileContext[];
    };

function prepareSingleDiscovery(
  m: MachineConfig,
  threadId: string,
  filterProfile?: string,
): SingleDiscoveryPrep {
  const normalized = threadId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalized)) return { kind: 'done', row: null };
  const { all, target } = resolveAntigravityProfileContexts(m, filterProfile);
  const matches = collectSingleCandidates(m, normalized, target);
  if (matches.length === 0) return { kind: 'done', row: null };
  if (matches.length > 1) {
    const first = matches[0];
    return {
      kind: 'done',
      row: first
        ? buildExternalRow(
            m,
            first,
            null,
            matches.map((item) => item.profile),
          )
        : null,
    };
  }
  const match = matches[0];
  return match
    ? { kind: 'inspect', normalized, match, all }
    : { kind: 'done', row: null };
}

/**
 * Discover external Antigravity conversations across the default and all named profiles via
 * WAL-safe read-only `conversation_summaries.db`, `transcript.jsonl`, and live writer inspection.
 */
export function discoverAntigravity(m: MachineConfig): ExternalSession[] {
  const prep = prepareBulkDiscovery(m);
  if (!prep) return [];
  const inspections = inspectAntigravityWriters(m, prep.all, prep.inspectTargets);
  return assembleBulkResults(m, prep.byThread, inspections);
}

/** Non-blocking external Antigravity discovery for daemon / Control API callers. */
export async function discoverAntigravityAsync(
  m: MachineConfig,
  opts?: {
    signal?: AbortSignal | undefined;
    profile?: string | undefined;
    threadId?: string | undefined;
  },
): Promise<ExternalSession[]> {
  opts?.signal?.throwIfAborted();
  if (opts?.threadId !== undefined) {
    const one = await discoverAntigravityOneAsync(m, opts.threadId, {
      profile: opts.profile,
      signal: opts.signal,
    });
    return one ? [one] : [];
  }
  const prep = prepareBulkDiscovery(m, opts?.profile);
  if (!prep) return [];
  const inspections = await inspectAntigravityWritersAsync(
    m,
    prep.all,
    prep.inspectTargets,
    {
      signal: opts?.signal,
    },
  );
  return assembleBulkResults(m, prep.byThread, inspections);
}

/** Exact single-thread lookup via direct SQLite point query (no `LIMIT 512` cap) and exact-path writer probe. */
export function discoverAntigravityOne(
  m: MachineConfig,
  threadId: string,
  opts?: { profile?: string | undefined },
): ExternalSession | null {
  const prep = prepareSingleDiscovery(m, threadId, opts?.profile);
  if (prep.kind === 'done') return prep.row;
  const inspection = inspectAntigravityThreadWriters(
    m,
    {
      profile: prep.match.profile,
      dataDir: prep.match.dataDir,
      threadId: prep.normalized,
    },
    prep.all,
  );
  return inspection.runtime?.kind === 'managed'
    ? null
    : buildExternalRow(m, prep.match, inspection);
}

/** Non-blocking exact single-thread lookup for daemon / Control API and adopt/takeover flows. */
export async function discoverAntigravityOneAsync(
  m: MachineConfig,
  threadId: string,
  opts?: { profile?: string | undefined; signal?: AbortSignal | undefined },
): Promise<ExternalSession | null> {
  opts?.signal?.throwIfAborted();
  const prep = prepareSingleDiscovery(m, threadId, opts?.profile);
  if (prep.kind === 'done') return prep.row;
  const inspection = await inspectAntigravityThreadWritersAsync(
    m,
    {
      profile: prep.match.profile,
      dataDir: prep.match.dataDir,
      threadId: prep.normalized,
    },
    prep.all,
    { signal: opts?.signal },
  );
  return inspection.runtime?.kind === 'managed'
    ? null
    : buildExternalRow(m, prep.match, inspection);
}
