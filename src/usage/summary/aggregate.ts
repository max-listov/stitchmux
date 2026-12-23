import type { Prices } from '../pricing/prices.ts';
import { type RequestCost, requestCost } from '../pricing/rates.ts';
import {
  classifyPromptTier,
  type MachineUsageBucket,
  type MachineUsageProviderSummary,
  type MachineUsageSource,
  type MachineUsageSummary,
  MachineUsageSummarySchema,
  type MachineUsageTokenTotals,
  type MachineUsageUnattributed,
  promptTokensOf,
  USAGE_SUMMARY_MAX_BYTES,
  type UsageCostBasis,
  type UsagePromptTier,
  type UsageProvider,
  type UsageResolution,
  type UsageSourceReason,
  type UsageSourceStatus,
  type UsageSpeed,
} from '../summarySchema.ts';
import type { StreamedCachedRecord } from './cache.ts';
import {
  mergeDuplicateRecords,
  type ScannedUsageRecord,
  type UsageRootSpec,
  YieldTimer,
} from './types.ts';

const QUARTER_HOUR_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface SourceScanState {
  root: UsageRootSpec;
  scannedFiles: number;
  skippedFiles: number;
  malformedRecords: number;
  refreshing: boolean;
  status: UsageSourceStatus;
  reason: UsageSourceReason | null;
}

export interface AggregateMachineUsageInput {
  machine: string;
  readAt: string;
  timezone: string;
  resolution: UsageResolution;
  since: string;
  until: string;
  sinceMs: number;
  untilMs: number;
  models?: readonly string[];
  includeUnattributed: boolean;
  provisional: boolean;
  refreshing: boolean;
  retryAfterMs: number | null;
  scanDurationMs: number;
  sources: readonly SourceScanState[];
  pages: Iterable<readonly StreamedCachedRecord[]>;
  signal?: AbortSignal;
  prices: Prices;
  maxBytes?: number;
}

/** Fast DST-safe local `YYYY-MM-DD` formatter cached on 15-minute slots where the day cannot flip. */
function makeDayFormatter(timeZone: string): (timestampMs: number) => string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const cache = new Map<number, string | null>();
  return (timestampMs: number): string => {
    const slot = Math.floor(timestampMs / QUARTER_HOUR_MS);
    let day = cache.get(slot);
    if (day === undefined) {
      const start = fmt.format(new Date(slot * QUARTER_HOUR_MS));
      const end = fmt.format(new Date((slot + 1) * QUARTER_HOUR_MS - 1));
      day = start === end ? start : null;
      cache.set(slot, day);
    }
    return day ?? fmt.format(new Date(timestampMs));
  };
}

function utcHourStart(timestampMs: number): string {
  return new Date(Math.floor(timestampMs / HOUR_MS) * HOUR_MS).toISOString();
}

function emptyTotals(): MachineUsageTokenTotals {
  return {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
}

function addTotals(
  target: MachineUsageTokenTotals,
  delta: MachineUsageTokenTotals,
): void {
  target.uncachedInputTokens += delta.uncachedInputTokens;
  target.cachedInputTokens += delta.cachedInputTokens;
  target.cacheCreationTokens += delta.cacheCreationTokens;
  target.cacheCreation1hTokens += delta.cacheCreation1hTokens;
  target.outputTokens += delta.outputTokens;
  target.reasoningTokens += delta.reasoningTokens;
}

function worstStatus(statuses: readonly UsageSourceStatus[]): UsageSourceStatus {
  if (statuses.length === 0) return 'missing';
  if (statuses.every((s) => s === 'missing')) return 'missing';
  if (statuses.some((s) => s === 'failed')) {
    return statuses.some((s) => s === 'ok' || s === 'partial') ? 'partial' : 'failed';
  }
  if (statuses.some((s) => s === 'partial')) return 'partial';
  return 'ok';
}

/** The money of one slice. A single request without a known price leaves the slice without one. */
interface Priced {
  known: boolean;
  cost: RequestCost;
  cacheSavedUsd: number;
}

const noMoney = (): Priced => ({
  known: true,
  cost: { inputUsd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 0 },
  cacheSavedUsd: 0,
});

function addCost(priced: Priced, record: ScannedUsageRecord, prices: Prices): void {
  if (record.reportedCostUsd !== null) return;
  const rates = prices.rates(record.rateModel ?? record.model);
  const request = rates === null ? null : requestCost(rates, record.totals, record.speed);
  if (request === null) {
    priced.known = false;
    return;
  }
  priced.cost.inputUsd += request.cost.inputUsd;
  priced.cost.cacheReadUsd += request.cost.cacheReadUsd;
  priced.cost.cacheWriteUsd += request.cost.cacheWriteUsd;
  priced.cost.outputUsd += request.cost.outputUsd;
  priced.cacheSavedUsd += request.cacheSavedUsd;
}

/** A millionth of a dollar is more than anybody reads; more digits only make the answer longer. */
const usd = (value: number): number => Math.round(value * 1e6) / 1e6;

function money(slice: { reportedCostUsd: number | null; priced: Priced }) {
  if (slice.reportedCostUsd !== null)
    return { costUsd: slice.reportedCostUsd, cost: null, cacheSavedUsd: null };
  if (!slice.priced.known) return { costUsd: null, cost: null, cacheSavedUsd: null };
  const { inputUsd, cacheReadUsd, cacheWriteUsd, outputUsd } = slice.priced.cost;
  return {
    costUsd: usd(inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd),
    cost: {
      inputUsd: usd(inputUsd),
      cacheReadUsd: usd(cacheReadUsd),
      cacheWriteUsd: usd(cacheWriteUsd),
      outputUsd: usd(outputUsd),
    },
    cacheSavedUsd: usd(slice.priced.cacheSavedUsd),
  };
}

interface MutableBucket {
  sourceFingerprint: string;
  day: string;
  hourStart: string | null;
  provider: UsageProvider;
  model: string;
  rateModel: string | null;
  speed: UsageSpeed;
  promptTier: UsagePromptTier;
  costBasis: UsageCostBasis;
  totals: MachineUsageTokenTotals;
  reportedCostUsd: number | null;
  priced: Priced;
  records: number;
  sessions: Set<string>;
}

interface MutableUnattributed {
  sourceFingerprint: string;
  provider: UsageProvider;
  model: string;
  rateModel: string | null;
  speed: UsageSpeed;
  promptTier: UsagePromptTier;
  costBasis: UsageCostBasis;
  totals: MachineUsageTokenTotals;
  reportedCostUsd: number | null;
  priced: Priced;
  records: number;
  sessions: Set<string>;
}

/** Every request once: the copies of it in other files and roots merge into one. */
export async function mergedRecords(
  pages: Iterable<readonly StreamedCachedRecord[]>,
  yielder: YieldTimer,
  options: { models?: readonly string[]; signal?: AbortSignal | undefined } = {},
): Promise<Iterable<StreamedCachedRecord>> {
  const models = options.models ? new Set(options.models) : null;
  const merged = new Map<string, StreamedCachedRecord>();
  for (const page of pages) {
    for (const { sourceFingerprint, record } of page) {
      if (
        models !== null &&
        !models.has(record.model) &&
        (record.rateModel === null || !models.has(record.rateModel))
      )
        continue;
      const key = `${record.provider}\0${record.dedupeKey}`;
      const held = merged.get(key);
      if (held === undefined) {
        merged.set(key, { sourceFingerprint, record });
        continue;
      }
      held.record = mergeDuplicateRecords(held.record, record);
      if (sourceFingerprint < held.sourceFingerprint)
        held.sourceFingerprint = sourceFingerprint;
    }
    await yielder.maybeYield(options.signal);
  }
  return merged.values();
}

/**
 * Pure deterministic machine-usage aggregator.
 *
 * 1. Deduplicates overlapping records sharing `(provider, dedupeKey)` across files/roots via
 *    per-channel maximum (so streaming copies, forked Codex rollouts, Antigravity retries, and
 *    OpenCode v1/v2 overlaps are never double-counted).
 * 2. Prices every request on its own before bucketing: the price of a long prompt starts at another
 *    length for each model, so it cannot be told from the sum of a day.
 * 3. Computes exact `distinctSessions` per source, per provider, and across the whole machine.
 * 4. Enforces `maxBytes` fail-closed with explicit `truncated` / `omittedBuckets` markers.
 */
export async function aggregateMachineUsage(
  input: AggregateMachineUsageInput,
): Promise<MachineUsageSummary> {
  // A quarter of a busy machine is some half a million records: the daemon answers others meanwhile.
  const yielder = new YieldTimer();
  const maxBytes = input.maxBytes ?? USAGE_SUMMARY_MAX_BYTES;
  const toDay = makeDayFormatter(input.timezone);

  const deduped = await mergedRecords(input.pages, yielder, {
    ...(input.models ? { models: input.models } : {}),
    signal: input.signal,
  });

  const sourceStateByFp = new Map<string, SourceScanState>();
  for (const s of input.sources) sourceStateByFp.set(s.root.fingerprint, s);

  const bucketsMap = new Map<string, MutableBucket>();
  const unattributedMap = new Map<string, MutableUnattributed>();
  const sessionsBySource = new Map<string, Set<string>>();
  const sessionsByProvider = new Map<UsageProvider, Set<string>>();
  const recordsByProvider = new Map<UsageProvider, number>();
  const allMachineSessions = new Set<string>();

  let added = 0;
  for (const { sourceFingerprint, record } of deduped) {
    if ((++added & 2047) === 0) await yielder.maybeYield(input.signal);
    const promptTier = classifyPromptTier(promptTokensOf(record.totals));
    const costBasis: UsageCostBasis =
      record.reportedCostUsd !== null ? 'provider-reported' : 'unreported';

    if (record.timestampMs === null) {
      if (!input.includeUnattributed) continue;
      const uKey = `${sourceFingerprint}\0${record.provider}\0${record.model}\0${record.rateModel ?? ''}\0${record.speed}\0${promptTier}\0${costBasis}`;
      let u = unattributedMap.get(uKey);
      if (!u) {
        u = {
          sourceFingerprint,
          provider: record.provider,
          model: record.model,
          rateModel: record.rateModel,
          speed: record.speed,
          promptTier,
          costBasis,
          totals: emptyTotals(),
          reportedCostUsd: costBasis === 'provider-reported' ? 0 : null,
          priced: noMoney(),
          records: 0,
          sessions: new Set(),
        };
        unattributedMap.set(uKey, u);
      }
      addTotals(u.totals, record.totals);
      addCost(u.priced, record, input.prices);
      if (u.reportedCostUsd !== null && record.reportedCostUsd !== null) {
        u.reportedCostUsd += record.reportedCostUsd;
      }
      u.records++;
      if (record.sessionId) u.sessions.add(record.sessionId);
      continue;
    }

    if (record.timestampMs < input.sinceMs || record.timestampMs >= input.untilMs)
      continue;

    const day = toDay(record.timestampMs);
    const hourStart =
      input.resolution === 'hour' ? utcHourStart(record.timestampMs) : null;
    const bKey = `${sourceFingerprint}\0${day}\0${hourStart ?? ''}\0${record.provider}\0${record.model}\0${record.rateModel ?? ''}\0${record.speed}\0${promptTier}\0${costBasis}`;
    let b = bucketsMap.get(bKey);
    if (!b) {
      b = {
        sourceFingerprint,
        day,
        hourStart,
        provider: record.provider,
        model: record.model,
        rateModel: record.rateModel,
        speed: record.speed,
        promptTier,
        costBasis,
        totals: emptyTotals(),
        reportedCostUsd: costBasis === 'provider-reported' ? 0 : null,
        priced: noMoney(),
        records: 0,
        sessions: new Set(),
      };
      bucketsMap.set(bKey, b);
    }
    addTotals(b.totals, record.totals);
    addCost(b.priced, record, input.prices);
    if (b.reportedCostUsd !== null && record.reportedCostUsd !== null) {
      b.reportedCostUsd += record.reportedCostUsd;
    }
    b.records++;

    if (record.sessionId) {
      b.sessions.add(record.sessionId);
      let srcSet = sessionsBySource.get(sourceFingerprint);
      if (!srcSet) {
        srcSet = new Set();
        sessionsBySource.set(sourceFingerprint, srcSet);
      }
      srcSet.add(record.sessionId);
      let provSet = sessionsByProvider.get(record.provider);
      if (!provSet) {
        provSet = new Set();
        sessionsByProvider.set(record.provider, provSet);
      }
      provSet.add(record.sessionId);
      allMachineSessions.add(`${record.provider}\0${record.sessionId}`);
    }
    recordsByProvider.set(
      record.provider,
      (recordsByProvider.get(record.provider) ?? 0) + 1,
    );
  }

  const allBuckets: MachineUsageBucket[] = [...bucketsMap.values()]
    .map((b) => {
      const src = sourceStateByFp.get(b.sourceFingerprint);
      const coverage: 'full' | 'partial' =
        src && src.status === 'ok' && !src.refreshing && !input.provisional
          ? 'full'
          : 'partial';
      return {
        sourceFingerprint: b.sourceFingerprint,
        day: b.day,
        hourStart: b.hourStart,
        provider: b.provider,
        model: b.model,
        rateModel: b.rateModel,
        speed: b.speed,
        promptTier: b.promptTier,
        costBasis: b.costBasis,
        totals: b.totals,
        reportedCostUsd: b.reportedCostUsd,
        ...money(b),
        records: b.records,
        sessions: b.sessions.size,
        coverage,
      };
    })
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        (a.hourStart ?? '').localeCompare(b.hourStart ?? '') ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model) ||
        (a.rateModel ?? '').localeCompare(b.rateModel ?? '') ||
        a.speed.localeCompare(b.speed) ||
        a.promptTier.localeCompare(b.promptTier) ||
        a.costBasis.localeCompare(b.costBasis) ||
        a.sourceFingerprint.localeCompare(b.sourceFingerprint),
    );

  const allUnattributed: MachineUsageUnattributed[] = [...unattributedMap.values()]
    .map((u) => ({
      sourceFingerprint: u.sourceFingerprint,
      provider: u.provider,
      model: u.model,
      rateModel: u.rateModel,
      speed: u.speed,
      promptTier: u.promptTier,
      costBasis: u.costBasis,
      totals: u.totals,
      reportedCostUsd: u.reportedCostUsd,
      ...money(u),
      records: u.records,
      sessions: u.sessions.size,
    }))
    .sort(
      (a, b) =>
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model) ||
        (a.rateModel ?? '').localeCompare(b.rateModel ?? '') ||
        a.speed.localeCompare(b.speed) ||
        a.promptTier.localeCompare(b.promptTier) ||
        a.costBasis.localeCompare(b.costBasis) ||
        a.sourceFingerprint.localeCompare(b.sourceFingerprint),
    );

  const sources: MachineUsageSource[] = input.sources.map((s) => ({
    fingerprint: s.root.fingerprint,
    physicalSourceId: s.root.physicalSourceId,
    provider: s.root.provider,
    profileLabel: s.root.profileLabel,
    status: s.status,
    scannedFiles: s.scannedFiles,
    skippedFiles: s.skippedFiles,
    malformedRecords: s.malformedRecords,
    distinctSessions: sessionsBySource.get(s.root.fingerprint)?.size ?? 0,
    refreshing: s.refreshing,
    reason: s.reason,
  }));

  const providersByKind = new Map<UsageProvider, SourceScanState[]>();
  for (const s of input.sources) {
    const list = providersByKind.get(s.root.provider) ?? [];
    list.push(s);
    providersByKind.set(s.root.provider, list);
  }
  const providers: MachineUsageProviderSummary[] = [...providersByKind.entries()]
    .map(([provider, list]) => ({
      provider,
      status: worstStatus(list.map((s) => s.status)),
      distinctSessions: sessionsByProvider.get(provider)?.size ?? 0,
      records: recordsByProvider.get(provider) ?? 0,
      malformedRecords: list.reduce((sum, s) => sum + s.malformedRecords, 0),
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider));

  // Enforce response byte budget fail-closed across BOTH buckets and unattributed slices.
  const basePayload: MachineUsageSummary = {
    contractVersion: 1,
    machine: input.machine,
    readAt: input.readAt,
    timezone: input.timezone,
    resolution: input.resolution,
    since: input.since,
    until: input.until,
    provisional: input.provisional,
    refreshing: input.refreshing,
    retryAfterMs: input.retryAfterMs,
    scanDurationMs: input.scanDurationMs,
    truncated: false,
    omittedBuckets: 0,
    distinctSessions: allMachineSessions.size,
    prices: { source: input.prices.source, asOf: input.prices.asOf },
    buckets: [],
    unattributed: [],
    providers,
    sources,
  };

  let usedBytes = Buffer.byteLength(JSON.stringify(basePayload)) + 64;
  const keptBuckets: MachineUsageBucket[] = [];
  for (const bucket of allBuckets) {
    const size = Buffer.byteLength(JSON.stringify(bucket)) + 1;
    if (usedBytes + size > maxBytes) break;
    keptBuckets.push(bucket);
    usedBytes += size;
  }

  const keptUnattributed: MachineUsageUnattributed[] = [];
  for (const slice of allUnattributed) {
    const size = Buffer.byteLength(JSON.stringify(slice)) + 1;
    if (usedBytes + size > maxBytes) break;
    keptUnattributed.push(slice);
    usedBytes += size;
  }

  const omittedBuckets =
    allBuckets.length -
    keptBuckets.length +
    (allUnattributed.length - keptUnattributed.length);
  return MachineUsageSummarySchema.parse({
    ...basePayload,
    buckets: keptBuckets,
    unattributed: keptUnattributed,
    truncated: omittedBuckets > 0,
    omittedBuckets,
  });
}
