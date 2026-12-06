import { basename } from 'node:path';
import { withReadOnlySqliteAsync } from '../../util/sqliteReadOnly.ts';
import {
  ANTIGRAVITY_MODEL_IDS,
  type DecodedAntigravityEntry,
  decodeMetadataBlob,
  decodeProtoFields,
  isConcreteModel,
  normalizeAntigravityRateModel,
  protoNested,
  protoNumber,
  protoText,
  protoTimestampMs,
  rememberModel,
} from './antigravityProto.ts';
import {
  isNonZeroTotals,
  type ScannedFileOutcome,
  type ScannedUsageRecord,
  YieldTimer,
} from './types.ts';

export { decodeProtoFields, normalizeAntigravityRateModel } from './antigravityProto.ts';

export const ANTIGRAVITY_PARSER_VERSION = 1;

const GEN_PAGE_ROWS = 16;
const STEP_PAGE_ROWS = 256;

interface Candidate {
  record: ScannedUsageRecord;
  modelId: number;
  modelQuality: number;
  timestampQuality: number;
  keys: string[];
}

function mergeCandidates(candidates: Candidate[]): ScannedUsageRecord[] {
  const parents = candidates.map((_, i) => i);
  const groups = candidates.map((c) => ({ ...c }));
  const byIdentity = new Map<string, number>();

  const find = (i: number): number => {
    let root = i;
    while (parents[root] !== root) root = parents[root] as number;
    let cur = i;
    while (cur !== root) {
      const next = parents[cur] as number;
      parents[cur] = root;
      cur = next;
    }
    return root;
  };

  const union = (aIdx: number, bIdx: number): void => {
    const a = find(aIdx);
    const b = find(bIdx);
    if (a === b) return;
    const ga = groups[a] as Candidate;
    const gb = groups[b] as Candidate;
    const bestTime = gb.timestampQuality > ga.timestampQuality ? gb : ga;
    const bestModel = gb.modelQuality > ga.modelQuality ? gb : ga;
    const ta = ga.record.totals;
    const tb = gb.record.totals;
    const outputTokens = Math.max(ta.outputTokens, tb.outputTokens);
    const cacheCreationTokens = Math.max(ta.cacheCreationTokens, tb.cacheCreationTokens);
    ga.record = {
      ...ga.record,
      timestampMs: bestTime.record.timestampMs,
      model: bestModel.record.model,
      rateModel: normalizeAntigravityRateModel(bestModel.record.model),
      totals: {
        uncachedInputTokens: Math.max(ta.uncachedInputTokens, tb.uncachedInputTokens),
        cachedInputTokens: Math.max(ta.cachedInputTokens, tb.cachedInputTokens),
        cacheCreationTokens,
        cacheCreation1hTokens: Math.min(
          cacheCreationTokens,
          Math.max(ta.cacheCreation1hTokens, tb.cacheCreation1hTokens),
        ),
        outputTokens,
        reasoningTokens: Math.min(outputTokens, Math.max(ta.reasoningTokens, tb.reasoningTokens)),
      },
    };
    ga.timestampQuality = bestTime.timestampQuality;
    ga.modelQuality = bestModel.modelQuality;
    parents[b] = a;
  };

  for (let i = 0; i < candidates.length; i++) {
    for (const key of (candidates[i] as Candidate).keys) {
      const existing = byIdentity.get(key);
      if (existing !== undefined) union(existing, i);
      else byIdentity.set(key, i);
    }
  }

  const out: ScannedUsageRecord[] = [];
  for (let i = 0; i < groups.length; i++) {
    if (parents[i] === i) out.push((groups[i] as Candidate).record);
  }
  return out;
}

/**
 * Scan one Antigravity `conversations/<uuid>.db` SQLite database strictly read-only without
 * touching `.db`, `-wal`, missing sidecars, or parent directory mtime. Paginates `gen_metadata`
 * and `steps` (`idx, metadata` only, never `step_payload`), yields cooperatively between pages,
 * and deduplicates overlapping generation/step entries via Union-Find.
 */
export async function scanAntigravityDb(
  dbPath: string,
  fallbackTimestampMs: number,
  signal?: AbortSignal,
): Promise<ScannedFileOutcome> {
  const sessionId = basename(dbPath, '.db');
  const yielder = new YieldTimer();

  const rawResult = await withReadOnlySqliteAsync(
    dbPath,
    async (db) => {
      const tables = new Set(
        (
          db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      if (!tables.has('gen_metadata') && !tables.has('steps')) {
        return {
          generations: [] as Array<{ idx: number; entry: DecodedAntigravityEntry }>,
          steps: [] as Array<{ idx: number; entry: DecodedAntigravityEntry }>,
          trajectoryTimestamp: null as number | null,
          malformed: 0,
        };
      }

      let malformed = 0;
      const generations: Array<{ idx: number; entry: DecodedAntigravityEntry }> = [];
      if (tables.has('gen_metadata')) {
        const stmt = db.query(
          'SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC LIMIT ?',
        );
        let after = Number.MIN_SAFE_INTEGER;
        for (;;) {
          signal?.throwIfAborted();
          const rows = stmt.all(after, GEN_PAGE_ROWS) as Array<{
            idx: number;
            data: Uint8Array | null;
          }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            after = row.idx;
            if (!(row.data instanceof Uint8Array)) continue;
            try {
              generations.push({ idx: row.idx, entry: decodeMetadataBlob(row.data, false) });
            } catch {
              malformed++;
            }
          }
          if (rows.length < GEN_PAGE_ROWS) break;
          await yielder.maybeYield(signal);
        }
      }

      let trajectoryTimestamp: number | null = null;
      if (tables.has('trajectory_metadata_blob')) {
        const rows = db.query('SELECT data FROM trajectory_metadata_blob LIMIT 4').all() as Array<{
          data: Uint8Array | null;
        }>;
        for (const row of rows) {
          if (trajectoryTimestamp !== null || !(row.data instanceof Uint8Array)) continue;
          try {
            const msg = decodeProtoFields(row.data, 0);
            trajectoryTimestamp = protoTimestampMs(protoNested(msg, 2, 0));
          } catch {
            malformed++;
          }
        }
      }

      const steps: Array<{ idx: number; entry: DecodedAntigravityEntry }> = [];
      if (tables.has('steps')) {
        // Select ONLY `idx, metadata` — never `step_payload` (which can be hundreds of MiB).
        const stmt = db.query(
          'SELECT idx, metadata FROM steps WHERE idx > ? ORDER BY idx ASC LIMIT ?',
        );
        let after = Number.MIN_SAFE_INTEGER;
        for (;;) {
          signal?.throwIfAborted();
          const rows = stmt.all(after, STEP_PAGE_ROWS) as Array<{
            idx: number;
            metadata: Uint8Array | null;
          }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            after = row.idx;
            if (!(row.metadata instanceof Uint8Array)) continue;
            try {
              steps.push({ idx: row.idx, entry: decodeMetadataBlob(row.metadata, true) });
            } catch {
              malformed++;
            }
          }
          if (rows.length < STEP_PAGE_ROWS) break;
          await yielder.maybeYield(signal);
        }
      }

      return { generations, steps, trajectoryTimestamp, malformed };
    },
    { busyTimeoutMs: 100 },
  );

  await yielder.maybeYield(signal);

  const learnedModels = new Map<number, string | null>();
  for (const { entry } of [...rawResult.generations, ...rawResult.steps]) {
    rememberModel(learnedModels, entry.modelId, entry.model);
  }
  const generationByIdx = new Map(rawResult.generations.map(({ idx, entry }) => [idx, entry]));

  const candidates: Candidate[] = [];
  for (const [source, entries] of [
    ['step', rawResult.steps] as const,
    ['generation', rawResult.generations] as const,
  ]) {
    for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
      const item = entries[entryIdx];
      if (!item) continue;
      const { idx, entry } = item;
      for (let usageIdx = 0; usageIdx < entry.usages.length; usageIdx++) {
        const usage = entry.usages[usageIdx];
        if (!usage) continue;
        const modelId = protoNumber(usage, 1) || entry.modelId;
        const gen = source === 'step' ? generationByIdx.get(idx) : undefined;
        const matchesId = (e: DecodedAntigravityEntry) => modelId === 0 || e.modelId === modelId;
        const explicitModel =
          matchesId(entry) && entry.model
            ? entry.model
            : gen && matchesId(gen) && gen.model
              ? gen.model
              : '';
        const learned = learnedModels.get(modelId);
        const tableFallback = learned === null ? undefined : ANTIGRAVITY_MODEL_IDS[modelId];
        const model =
          (isConcreteModel(explicitModel) ? explicitModel : '') ||
          learned ||
          tableFallback ||
          explicitModel ||
          (modelId > 0 ? `antigravity-model-${modelId}` : 'antigravity-unknown');
        const modelQuality = isConcreteModel(explicitModel)
          ? 4
          : learned
            ? 3
            : tableFallback
              ? 2
              : explicitModel
                ? 1
                : 0;

        const reasoningRaw = protoNumber(usage, 9);
        const outputTokens = Math.max(protoNumber(usage, 3), reasoningRaw + protoNumber(usage, 10));
        const totals = {
          uncachedInputTokens: protoNumber(usage, 2),
          cachedInputTokens: protoNumber(usage, 5),
          cacheCreationTokens: protoNumber(usage, 4),
          cacheCreation1hTokens: 0,
          outputTokens,
          reasoningTokens: Math.min(outputTokens, reasoningRaw),
        };
        if (!isNonZeroTotals(totals)) continue;

        const keys: string[] = [];
        for (const field of [11, 12, 7]) {
          const id = protoText(usage, field);
          if (id) keys.push(`antigravity:${field}:${id}`);
        }
        const timestampMs =
          entry.timestampMs ?? rawResult.trajectoryTimestamp ?? fallbackTimestampMs;
        const timestampQuality =
          entry.timestampMs !== null ? 2 : rawResult.trajectoryTimestamp !== null ? 1 : 0;

        candidates.push({
          modelId,
          modelQuality,
          timestampQuality,
          keys,
          record: {
            dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${entryIdx}:${usageIdx}`,
            provider: 'antigravity',
            sessionId,
            timestampMs: timestampMs > 0 ? timestampMs : null,
            model,
            rateModel: normalizeAntigravityRateModel(model),
            speed: 'standard',
            totals,
            reportedCostUsd: null,
          },
        });
      }
      if ((entryIdx & 63) === 63) await yielder.maybeYield(signal);
    }
  }

  return {
    records: mergeCandidates(candidates),
    malformed: rawResult.malformed,
  };
}
