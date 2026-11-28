import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  antigravityProfileDataDir,
  namedAntigravityProfiles,
} from '../agent/antigravity/namedProfiles.ts';
import {
  type AntigravityConversationSummaryRow,
  antigravityChildTranscriptPath,
  antigravitySummariesDbPath,
  listAntigravityConversations,
} from '../agent/antigravity/subagents.ts';
import { parseAntigravityTranscript } from '../agent/antigravity/transcript.ts';
import { loadSessions } from '../session/registry.ts';
import type {
  ExternalCapabilities,
  ExternalSession,
  MachineConfig,
  Session,
  TranscriptMessage,
} from '../types.ts';
import { MtimeCache } from '../util/mtimeCache.ts';
import { readTailLines } from '../util/readLines.ts';
import { externalSessionKey } from './keys.ts';
import { unknownTurnState } from './turnSchema.ts';

const TAIL_LINES = 500;
const TAIL_BYTES = 1024 * 1024;

type TranscriptSummary = {
  lastActivityMs: number | null;
  usedTokens: number | null;
  lastMessage: TranscriptMessage | null;
};

const transcriptCache = new MtimeCache<TranscriptSummary>();

/**
 * Every Antigravity conversation ID this machine already manages (both registry UUID and
 * ACP `nativeSession.id`), so managed sessions are never surfaced in external discovery.
 */
export function ownedAntigravityConversations(sessions: readonly Session[]): Set<string> {
  return new Set(
    sessions
      .filter((session) => session.agent === 'antigravity')
      .flatMap((session) =>
        session.nativeSession === undefined
          ? [session.uuid.toLowerCase()]
          : [session.uuid.toLowerCase(), session.nativeSession.id.toLowerCase()],
      ),
  );
}

function canonicalDir(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function parseWorkspaceDir(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim() !== '') candidates.push(item.trim());
        }
      }
    } catch {
      /* ignore malformed JSON workspace_uris */
    }
  } else {
    candidates.push(trimmed);
  }
  for (const candidate of candidates) {
    if (candidate.startsWith('file://')) {
      try {
        const path = fileURLToPath(candidate);
        if (path.startsWith('/')) return path;
      } catch {
        /* ignore malformed file URI */
      }
    } else if (candidate.startsWith('/')) {
      return candidate;
    }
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

function antigravityOrigin(row: AntigravityConversationSummaryRow): ExternalSession['origin'] {
  if (row.parentConversationId !== '' || row.nestingDepth > 0) return 'subagent';
  const source = row.source.trim().toLowerCase();
  if (source.includes('vscode')) return 'vscode';
  if (source.includes('desktop') || source.includes('ide') || source.includes('app')) {
    return 'desktop';
  }
  if (source.includes('cli') || source.includes('acp')) return 'cli';
  return 'unknown';
}

function readOnlyCapabilities(storage: 'stored' | 'missing'): ExternalCapabilities {
  return {
    inspect: storage === 'stored',
    attemptAdopt: false,
    fork: false,
    terminateAndAdopt: false,
    releaseAtSource: false,
    reasons: [
      ...(storage === 'stored' ? [] : ['no persisted transcript is available yet']),
      'Antigravity external conversations are read-only; live adoption and fork are disabled to preserve single-writer ownership',
    ],
  };
}

function readTranscriptSummary(path: string): TranscriptSummary {
  return (
    transcriptCache.get(path, () => {
      const lines = readTailLines(path, TAIL_LINES, TAIL_BYTES);
      const messages = parseAntigravityTranscript(lines, 1, undefined, undefined, 1, { path });
      let lastActivityMs: number | null = null;
      let usedTokens: number | null = null;
      let lastMessage: TranscriptMessage | null = null;
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg === undefined) continue;
        if (lastActivityMs === null && msg.createdAt !== null) {
          lastActivityMs = parseTimestampMs(msg.createdAt);
        }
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
        ) {
          lastMessage = msg;
        }
        if (lastActivityMs !== null && usedTokens !== null && lastMessage !== null) break;
      }
      if (lastMessage === null && messages.length > 0) {
        lastMessage = messages[messages.length - 1] ?? null;
      }
      return { lastActivityMs, usedTokens, lastMessage };
    }) ?? { lastActivityMs: null, usedTokens: null, lastMessage: null }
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

/**
 * Discover read-only external Antigravity conversations across the default and all named
 * profiles via WAL-safe read-only `conversation_summaries.db` and `transcript.jsonl` reads.
 * Never spawns `agy acp` or mutates profile storage.
 */
export function discoverAntigravity(m: MachineConfig): ExternalSession[] {
  const managed = ownedAntigravityConversations(loadSessions(m));
  const profiles = namedAntigravityProfiles(m);
  const visitedDirs = new Set<string>();
  const seenThreads = new Set<string>();
  const out: ExternalSession[] = [];

  for (const binding of profiles) {
    const dataDir = antigravityProfileDataDir(m, binding);
    if (!existsSync(dataDir)) continue;
    const canonical = canonicalDir(dataDir);
    if (visitedDirs.has(canonical)) continue;
    visitedDirs.add(canonical);

    const dbPath = antigravitySummariesDbPath(canonical);
    const rows = listAntigravityConversations(dbPath);
    if (rows.length === 0) continue;
    const byId = new Map(rows.map((row) => [row.conversationId, row]));

    for (const row of rows) {
      if (seenThreads.has(row.conversationId)) continue;
      if (managed.has(row.conversationId) || isManagedDescendant(row, byId, managed)) continue;
      seenThreads.add(row.conversationId);

      const transcriptPath = antigravityChildTranscriptPath(canonical, row.conversationId);
      const hasFile = regularFileExists(transcriptPath);
      const storage = hasFile ? ('stored' as const) : ('missing' as const);
      const dbTimeMs = parseTimestampMs(row.lastModifiedTime);
      const summary = hasFile
        ? readTranscriptSummary(transcriptPath)
        : { lastActivityMs: null, usedTokens: null, lastMessage: null };
      const lastActivityMs =
        summary.lastActivityMs !== null && dbTimeMs !== null
          ? Math.max(summary.lastActivityMs, dbTimeMs)
          : (summary.lastActivityMs ?? dbTimeMs);

      out.push({
        key: externalSessionKey('antigravity', m.rcPrefix, row.conversationId),
        plane: 'external',
        provider: 'antigravity',
        host: m.rcPrefix,
        threadId: row.conversationId,
        // ExternalSessionSchema.superRefine forbids claiming `dir` when `storage === 'missing'`.
        dir: hasFile ? parseWorkspaceDir(row.workspaceUris) : null,
        path: hasFile ? transcriptPath : null,
        origin: antigravityOrigin(row),
        storage,
        writerEvidence: 'unknown',
        writerRuntime: null,
        turnState: unknownTurnState('unsupported', 'unsupported-provider'),
        capabilities: readOnlyCapabilities(storage),
        lastActivityMs,
        lastModel: null,
        usedTokens: summary.usedTokens,
        lastMessage: summary.lastMessage,
      });
    }
  }

  return out.sort((a, b) => a.threadId.localeCompare(b.threadId));
}
