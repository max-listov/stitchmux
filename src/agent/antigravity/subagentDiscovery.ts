import {
  type RuntimeSubagent,
  RuntimeSubagentSchema,
} from '../../runtime/projectionSchema.ts';
import {
  ANTIGRAVITY_UUID_RE,
  antigravitySummariesDbPath,
  MAX_SUBAGENTS,
  querySubagentsFromDb,
  subagentDbStamp,
} from './subagentDb.ts';
import {
  antigravityChildTranscriptPath,
  extractSubagentInvocationsFromTranscript,
  type SubagentInvocationMeta,
  subagentTranscriptStamp,
} from './subagents.ts';
import {
  buildSubagentEnrichment,
  type ParentContextWindow,
  readSubagentTranscriptTelemetry,
  type SubagentTelemetryCache,
} from './subagentTelemetry.ts';
import { readAntigravitySwarmMembers, swarmMembersStamp } from './swarm.ts';

export interface SubagentDiscoveryStamps {
  db: string;
  transcript: string;
  children?: string;
  parentContext?: string;
  swarm?: string;
}

function stampsUnchanged(
  prev: SubagentDiscoveryStamps,
  next: {
    readonly db: string;
    readonly transcript: string;
    readonly children: string;
    readonly parentContext: string;
    readonly swarm: string;
  },
  hasMissingMeta: boolean,
): boolean {
  const transcriptChanged = next.transcript !== prev.transcript;
  return (
    next.db === prev.db &&
    next.children === (prev.children ?? '') &&
    next.parentContext === (prev.parentContext ?? '') &&
    next.swarm === (prev.swarm ?? '') &&
    (!hasMissingMeta || !transcriptChanged)
  );
}

/**
 * Discover bounded child subagent summaries for a parent Antigravity session by merging live
 * WAL-safe `conversation_summaries.db` state with `invoke_subagent` role/typeName metadata and
 * bounded child transcript telemetry (`context`, `activeStep`, `updatedAt`).
 */
export function discoverAntigravitySubagents(
  dataDir: string,
  parentSessionId: string,
  knownMeta: ReadonlyMap<string, SubagentInvocationMeta>,
  opts: {
    parentContext?: ParentContextWindow | null;
    cache?: SubagentTelemetryCache;
  } = {},
): RuntimeSubagent[] {
  if (!ANTIGRAVITY_UUID_RE.test(parentSessionId)) return [];
  const dbPath = antigravitySummariesDbPath(dataDir);
  const dbRows = querySubagentsFromDb(dbPath, parentSessionId);
  const byId = new Map<string, RuntimeSubagent>();
  const parentContext = opts.parentContext ?? null;
  const readTelemetry = (childId: string) => {
    const path = antigravityChildTranscriptPath(dataDir, childId);
    return opts.cache ? opts.cache.read(path) : readSubagentTranscriptTelemetry(path);
  };

  for (const row of dbRows) {
    const meta = knownMeta.get(row.conversationId);
    const telemetry = readTelemetry(row.conversationId);
    const enrichment = buildSubagentEnrichment({
      state: row.state,
      dbLastModifiedTime: row.lastModifiedTime,
      parentContext,
      telemetry,
    });
    const stepCount =
      row.stepCount !== null && telemetry.stepCount !== null
        ? Math.max(row.stepCount, telemetry.stepCount)
        : (telemetry.stepCount ?? row.stepCount);
    const parsed = RuntimeSubagentSchema.safeParse({
      conversationId: row.conversationId,
      parentSessionId: row.parentConversationId,
      role: meta?.role ?? null,
      typeName: meta?.typeName ?? null,
      agentName: row.agentName,
      state: row.state,
      stepCount,
      nestingDepth: row.nestingDepth,
      directInput: false,
      context: enrichment.context,
      activeStep: enrichment.activeStep,
      updatedAt: enrichment.updatedAt,
    });
    if (parsed.success) byId.set(row.conversationId, parsed.data);
  }

  // Merge live native swarm workers from `brain/<parentId>/.system_generated/swarm/members.json`.
  const swarmMembers = readAntigravitySwarmMembers(dataDir, parentSessionId);
  for (const member of swarmMembers) {
    const existing = byId.get(member.conversationId);
    if (existing !== undefined) {
      const mergedState =
        existing.state === 'killed' || member.state === 'killed'
          ? 'killed'
          : member.state;
      const parsed = RuntimeSubagentSchema.safeParse({
        ...existing,
        role: existing.role ?? member.role,
        typeName: 'swarm',
        agentName: member.agentName ?? existing.agentName,
        state: mergedState,
        nestingDepth: existing.nestingDepth ?? member.nestingDepth,
        activeStep: mergedState === 'working' ? (existing.activeStep ?? null) : null,
      });
      if (parsed.success) byId.set(member.conversationId, parsed.data);
      continue;
    }
    if (byId.size >= MAX_SUBAGENTS) continue;
    const telemetry = readTelemetry(member.conversationId);
    const enrichment = buildSubagentEnrichment({
      state: member.state,
      dbLastModifiedTime: null,
      parentContext,
      telemetry,
    });
    const parsed = RuntimeSubagentSchema.safeParse({
      ...member,
      stepCount: telemetry.stepCount,
      context: enrichment.context,
      activeStep: enrichment.activeStep,
      updatedAt: enrichment.updatedAt,
    });
    if (parsed.success) byId.set(member.conversationId, parsed.data);
  }

  // Include freshly spawned subagents observed from `invoke_subagent` before SQLite flushes.
  for (const [conversationId, meta] of knownMeta) {
    if (byId.size >= MAX_SUBAGENTS) break;
    if (byId.has(conversationId) || !ANTIGRAVITY_UUID_RE.test(conversationId)) continue;
    const telemetry = readTelemetry(conversationId);
    const enrichment = buildSubagentEnrichment({
      state: 'unknown',
      dbLastModifiedTime: null,
      parentContext,
      telemetry,
    });
    const parsed = RuntimeSubagentSchema.safeParse({
      conversationId,
      parentSessionId,
      role: meta.role,
      typeName: meta.typeName,
      agentName: null,
      state: 'unknown',
      stepCount: telemetry.stepCount,
      nestingDepth: 1,
      directInput: false,
      context: enrichment.context,
      activeStep: enrichment.activeStep,
      updatedAt: enrichment.updatedAt,
    });
    if (parsed.success) byId.set(conversationId, parsed.data);
  }

  return [...byId.values()].slice(0, MAX_SUBAGENTS);
}

/**
 * Reconcile live `subagents[]` from `conversation_summaries.db` and child `transcript.jsonl` tails.
 * Re-scans the parent transcript only when a discovered child still lacks confirmed `role`/`typeName`
 * and `transcript.jsonl` has changed.
 */
export function syncAntigravitySubagents(input: {
  dataDir: string;
  parentId: string;
  transcriptPath: string | null;
  force: boolean;
  stamps: SubagentDiscoveryStamps;
  current: readonly RuntimeSubagent[];
  known: ReadonlyMap<string, SubagentInvocationMeta>;
  seed: (entries: ReadonlyMap<string, SubagentInvocationMeta>) => void;
  parentContext?: ParentContextWindow | null;
  cache?: SubagentTelemetryCache;
}): RuntimeSubagent[] | null {
  const dbStamp = subagentDbStamp(input.dataDir);
  const transcriptStamp = subagentTranscriptStamp(input.transcriptPath);
  const swarmStamp = swarmMembersStamp(input.dataDir, input.parentId);
  const trackedIds = [
    ...new Set([...input.current.map((s) => s.conversationId), ...input.known.keys()]),
  ];
  const childPaths = trackedIds.map((id) =>
    antigravityChildTranscriptPath(input.dataDir, id),
  );
  const childrenStamp = input.cache
    ? input.cache.stampFor(childPaths)
    : childPaths.map((p) => subagentTranscriptStamp(p)).join('|');
  const parentCtxStamp =
    input.parentContext == null
      ? 'none'
      : `${input.parentContext.model ?? ''}:${input.parentContext.limitTokens}`;
  const hasMissingMeta = input.current.some(
    (sub) => sub.role === null && sub.typeName === null,
  );
  const transcriptChanged = transcriptStamp !== input.stamps.transcript;
  if (
    !input.force &&
    stampsUnchanged(
      input.stamps,
      {
        db: dbStamp,
        transcript: transcriptStamp,
        children: childrenStamp,
        parentContext: parentCtxStamp,
        swarm: swarmStamp,
      },
      hasMissingMeta,
    )
  ) {
    return null;
  }
  input.stamps.db = dbStamp;
  input.stamps.children = childrenStamp;
  input.stamps.parentContext = parentCtxStamp;
  input.stamps.swarm = swarmStamp;
  let subagents = discoverAntigravitySubagents(
    input.dataDir,
    input.parentId,
    input.known,
    {
      parentContext: input.parentContext ?? null,
      ...(input.cache === undefined ? {} : { cache: input.cache }),
    },
  );
  if (
    input.transcriptPath !== null &&
    transcriptChanged &&
    subagents.some((sub) => sub.role === null && sub.typeName === null)
  ) {
    input.stamps.transcript = transcriptStamp;
    const recovered = extractSubagentInvocationsFromTranscript(input.transcriptPath);
    if (recovered.size > 0) {
      input.seed(recovered);
      subagents = discoverAntigravitySubagents(
        input.dataDir,
        input.parentId,
        input.known,
        {
          parentContext: input.parentContext ?? null,
          ...(input.cache === undefined ? {} : { cache: input.cache }),
        },
      );
    }
  }
  const finalTrackedIds = [
    ...new Set([...subagents.map((s) => s.conversationId), ...input.known.keys()]),
  ];
  const finalChildPaths = finalTrackedIds.map((id) =>
    antigravityChildTranscriptPath(input.dataDir, id),
  );
  input.stamps.children = input.cache
    ? input.cache.stampFor(finalChildPaths)
    : finalChildPaths.map((p) => subagentTranscriptStamp(p)).join('|');
  return subagents.length > 0 || input.current.length > 0 ? subagents : null;
}
