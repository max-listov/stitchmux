import type { MachineConfig } from '../../types.ts';
import { log } from '../../util/log.ts';
import { type MachineUsagePace, USAGE_PACE_MINUTES } from '../paceSchema.ts';
import { PriceBook } from '../pricing/prices.ts';
import {
  type MachineUsageSummary,
  type MachineUsageSummaryInput,
  MachineUsageSummaryInputSchema,
  type MachineUsageSummaryQuery,
  USAGE_SUMMARY_DEFAULT_DAY_WINDOW_MS,
  USAGE_SUMMARY_DEFAULT_HOUR_WINDOW_MS,
  USAGE_SUMMARY_MAX_DAY_WINDOW_MS,
  USAGE_SUMMARY_MAX_HOUR_WINDOW_MS,
  type UsageSourceReason,
  type UsageSourceStatus,
} from '../summarySchema.ts';
import { aggregateMachineUsage, type SourceScanState } from './aggregate.ts';
import { UsageSummaryCache, usageSummaryCachePath } from './cache.ts';
import { type PaceSession, usagePace } from './pace.ts';
import { type DiscoverRootsOptions, discoverUsageRoots } from './roots.ts';
import {
  classifyScanError,
  isFileFreshInCache,
  listFilesForRoot,
  parserVersionFor,
  type RootRefreshOutcome,
  type RootWalkSnapshot,
  runRootRefresh,
} from './walkAndRefresh.ts';

const DEFAULT_AWAIT_REFRESH_BUDGET_MS = 12_000;
const PROVISIONAL_RETRY_AFTER_MS = 1_000;

export class MachineUsageClosedError extends Error {
  constructor() {
    super('MachineUsageService is shutting down');
    this.name = 'MachineUsageClosedError';
  }
}

/** Wait for shared promises on behalf of one caller without cancelling the shared work on abort. */
function awaitAllBounded(
  works: readonly Promise<unknown>[],
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<'done' | 'timeout'> {
  if (works.length === 0) return Promise.resolve('done');
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<'done' | 'timeout'>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== undefined && timeoutMs >= 0) {
      timer = setTimeout(() => {
        cleanup();
        resolve('timeout');
      }, timeoutMs);
    }
    Promise.all(works).then(
      () => {
        cleanup();
        resolve('done');
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

export interface ReadMachineUsageOptions {
  signal?: AbortSignal;
  discover?: DiscoverRootsOptions;
  awaitBudgetMs?: number;
  maxBytes?: number;
  now?: () => number;
}

/**
 * Coordinates on-demand, per-root single-flight incremental scanning and aggregation for
 * `usage.summary`.
 *
 * - Runs zero idle background polling; scans begin only when `usage.summary` is requested and
 *   discovered files differ from the persistent SQLite/WAL cache.
 * - Background refreshes run outside the control `reads` admission pool under a service-owned
 *   `AbortController`, never leak unhandled rejections, and close caches only after in-flight
 *   refreshes unwind.
 */
export class MachineUsageService {
  private readonly shutdown = new AbortController();
  private readonly caches = new Map<string, UsageSummaryCache>();
  private readonly inflightByRoot = new Map<string, Promise<RootRefreshOutcome>>();
  private readonly lastOutcomeByRoot = new Map<string, RootRefreshOutcome>();
  private closed = false;

  /** Without a price book of its own the service prices by the table that came with the build. */
  constructor(private readonly prices: PriceBook = new PriceBook({ refresh: false })) {}

  /** Stop accepting new scans, abort active refreshes, and close SQLite caches once unwound. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.shutdown.abort(new MachineUsageClosedError());
    this.lastOutcomeByRoot.clear();
    if (this.inflightByRoot.size === 0) {
      this.closeAllCaches();
    } else {
      const pending = [...this.inflightByRoot.values()];
      void Promise.allSettled(pending).then(() => {
        this.closeAllCaches();
      });
    }
  }

  private closeAllCaches(): void {
    for (const cache of this.caches.values()) cache.close();
    this.caches.clear();
  }

  private getCache(stateDir: string): UsageSummaryCache {
    if (this.closed) throw new MachineUsageClosedError();
    const dbPath = usageSummaryCachePath(stateDir);
    let cache = this.caches.get(dbPath);
    if (!cache) {
      cache = new UsageSummaryCache(dbPath);
      this.caches.set(dbPath, cache);
    }
    return cache;
  }

  private startRootRefresh(
    cache: UsageSummaryCache,
    walk: RootWalkSnapshot,
  ): Promise<RootRefreshOutcome> {
    if (this.closed) throw new MachineUsageClosedError();
    const key = `${cache.dbPath}\0${walk.root.fingerprint}`;
    const existing = this.inflightByRoot.get(key);
    if (existing) return existing;

    // Never allow background refresh promises to reject unhandled when `awaitRefresh: false`.
    const work: Promise<RootRefreshOutcome> = runRootRefresh(
      cache,
      walk,
      this.shutdown.signal,
    )
      .then((outcome) => {
        if (!this.closed) this.lastOutcomeByRoot.set(key, outcome);
        return outcome;
      })
      .catch((error: unknown) => {
        if (this.closed || this.shutdown.signal.aborted) {
          return { reason: null, skippedByScan: 0, failedPaths: new Set<string>() };
        }
        const reason = classifyScanError(error);
        const outcome: RootRefreshOutcome = {
          reason,
          skippedByScan: 0,
          failedPaths: new Set<string>(),
        };
        this.lastOutcomeByRoot.set(key, outcome);
        log.warn({
          msg: 'usage summary root refresh failed',
          provider: walk.root.provider,
          reason,
          err: error instanceof Error ? error.message : String(error),
        });
        return outcome;
      })
      .finally(() => {
        if (this.inflightByRoot.get(key) === work) {
          this.inflightByRoot.delete(key);
        }
      });

    this.inflightByRoot.set(key, work);
    return work;
  }

  private isWalkStale(
    walk: RootWalkSnapshot,
    cachedRows: Map<string, import('./cache.ts').CachedFileRow>,
    wallNowMs: number,
  ): boolean {
    const fp = walk.root.fingerprint;
    const version = parserVersionFor(walk.root.provider);
    const livePaths = new Set(walk.files.map((f) => f.path));
    for (const cached of cachedRows.values()) {
      if (cached.rootFingerprint === fp && !livePaths.has(cached.canonicalPath)) {
        return true;
      }
    }
    for (const file of walk.files) {
      if (!isFileFreshInCache(file, cachedRows.get(file.path), version, wallNowMs)) {
        return true;
      }
    }
    return false;
  }

  /** Walk the roots a question is about and bring the cache up to them, as far as it wants to wait. */
  private async refreshRoots(
    m: MachineConfig,
    query: Pick<MachineUsageSummaryQuery, 'providers' | 'awaitRefresh'>,
    options: ReadMachineUsageOptions,
    startedMs: number,
  ) {
    const roots = discoverUsageRoots(m, {
      ...options.discover,
      ...(query.providers ? { providers: query.providers } : {}),
    });

    const cache = this.getCache(m.stateDir);
    const rootFps = roots.map((r) => r.fingerprint);
    const walks = await Promise.all(
      roots.map((r) => listFilesForRoot(r, options.signal)),
    );
    if (this.closed) throw new MachineUsageClosedError();

    const wallNowMs = Date.now();
    const cachedBefore = cache.listFilesForRoots(rootFps);
    const pendingWorks: Array<{
      walk: RootWalkSnapshot;
      work: Promise<RootRefreshOutcome>;
      joined: boolean;
    }> = [];

    for (const walk of walks) {
      const fp = walk.root.fingerprint;
      const inflightKey = `${cache.dbPath}\0${fp}`;
      if (this.inflightByRoot.has(inflightKey)) {
        pendingWorks.push({
          walk,
          work: this.startRootRefresh(cache, walk),
          joined: true,
        });
        continue;
      }
      if (!walk.root.exists) {
        for (const cached of cachedBefore.values()) {
          if (cached.rootFingerprint === fp) {
            cache.pruneRootFiles(fp, new Set());
            break;
          }
        }
        this.lastOutcomeByRoot.delete(inflightKey);
        continue;
      }
      if (this.isWalkStale(walk, cachedBefore, wallNowMs)) {
        pendingWorks.push({
          walk,
          work: this.startRootRefresh(cache, walk),
          joined: false,
        });
      } else {
        // Clear sticky file scan errors once every previously failing path has vanished or settled.
        const prev = this.lastOutcomeByRoot.get(inflightKey);
        if (prev && prev.failedPaths.size > 0) {
          const livePaths = new Set(walk.files.map((f) => f.path));
          const stillPresent = [...prev.failedPaths].some((p) => livePaths.has(p));
          if (!stillPresent) this.lastOutcomeByRoot.delete(inflightKey);
        }
      }
    }

    let provisional = false;
    if (pendingWorks.length > 0) {
      if (query.awaitRefresh) {
        const budgetMs = options.awaitBudgetMs ?? DEFAULT_AWAIT_REFRESH_BUDGET_MS;
        const settledState = await awaitAllBounded(
          pendingWorks.map((p) => p.work),
          options.signal,
          budgetMs,
        );
        if (this.closed) throw new MachineUsageClosedError();
        if (settledState === 'timeout') {
          provisional = true;
        } else if (pendingWorks.some((p) => p.joined)) {
          // Re-verify joined roots against freshly committed cache so newly appeared files during
          // an earlier refresh are caught before reporting `provisional: false`.
          const recheckCached = cache.listFilesForRoots(rootFps);
          const followUps: Promise<RootRefreshOutcome>[] = [];
          const recheckWallMs = Date.now();
          for (const item of pendingWorks) {
            if (!item.joined || !item.walk.root.exists) continue;
            if (this.isWalkStale(item.walk, recheckCached, recheckWallMs)) {
              followUps.push(this.startRootRefresh(cache, item.walk));
            }
          }
          if (followUps.length > 0) {
            const elapsed = performance.now() - startedMs;
            const remaining = Math.max(0, budgetMs - elapsed);
            const followState =
              remaining > 0
                ? await awaitAllBounded(followUps, options.signal, remaining)
                : 'timeout';
            if (followState === 'timeout') provisional = true;
          }
        }
      } else {
        provisional = true;
      }
    }

    if (this.closed) throw new MachineUsageClosedError();

    const refreshingRoots = new Set<string>();
    for (const walk of walks) {
      const inflightKey = `${cache.dbPath}\0${walk.root.fingerprint}`;
      if (this.inflightByRoot.has(inflightKey))
        refreshingRoots.add(walk.root.fingerprint);
    }
    const refreshing = refreshingRoots.size > 0;
    if (refreshing) provisional = true;
    return { cache, rootFps, walks, provisional, refreshing, refreshingRoots };
  }

  async readSummary(
    m: MachineConfig,
    rawInput: MachineUsageSummaryInput = {},
    options: ReadMachineUsageOptions = {},
  ): Promise<MachineUsageSummary> {
    if (this.closed) throw new MachineUsageClosedError();
    options.signal?.throwIfAborted();

    const startedMs = performance.now();
    const query = MachineUsageSummaryInputSchema.parse(rawInput);
    const nowMs = options.now?.() ?? Date.now();
    const defaultSpan =
      query.resolution === 'hour'
        ? USAGE_SUMMARY_DEFAULT_HOUR_WINDOW_MS
        : USAGE_SUMMARY_DEFAULT_DAY_WINDOW_MS;
    const untilMs = query.until ? Date.parse(query.until) : nowMs;
    const sinceMs = query.since ? Date.parse(query.since) : untilMs - defaultSpan;
    const maxSpan =
      query.resolution === 'hour'
        ? USAGE_SUMMARY_MAX_HOUR_WINDOW_MS
        : USAGE_SUMMARY_MAX_DAY_WINDOW_MS;
    if (sinceMs >= untilMs) {
      throw new Error('Expected since < until');
    }
    if (untilMs - sinceMs > maxSpan) {
      throw new Error(
        'Requested window exceeds resolution limit (7 days for hour, 366 days for day)',
      );
    }
    const sinceIso = new Date(sinceMs).toISOString();
    const untilIso = new Date(untilMs).toISOString();

    const { cache, rootFps, walks, provisional, refreshing, refreshingRoots } =
      await this.refreshRoots(m, query, options, startedMs);

    const cachedAfter = cache.listFilesForRoots(rootFps);
    const malformedByRoot = new Map<string, number>();
    const cachedCountByRoot = new Map<string, number>();
    for (const row of cachedAfter.values()) {
      malformedByRoot.set(
        row.rootFingerprint,
        (malformedByRoot.get(row.rootFingerprint) ?? 0) + row.malformed,
      );
      cachedCountByRoot.set(
        row.rootFingerprint,
        (cachedCountByRoot.get(row.rootFingerprint) ?? 0) + 1,
      );
    }

    const sourceStates: SourceScanState[] = walks.map((walk) => {
      const fp = walk.root.fingerprint;
      const outcomeKey = `${cache.dbPath}\0${fp}`;
      const outcome = this.lastOutcomeByRoot.get(outcomeKey);
      const isRootRefreshing = refreshingRoots.has(fp);
      const scannedFiles = cachedCountByRoot.get(fp) ?? 0;
      const skippedFiles = walk.skipped + (outcome?.skippedByScan ?? 0);
      const malformedRecords = malformedByRoot.get(fp) ?? 0;
      let reason: UsageSourceReason | null = walk.walkError ?? outcome?.reason ?? null;

      let status: UsageSourceStatus;
      if (!walk.root.exists) {
        reason = walk.root.reason ?? 'missing';
        status = reason === 'missing' ? 'missing' : 'failed';
      } else if (isRootRefreshing) {
        status = 'partial';
      } else if (reason !== null) {
        status = scannedFiles > 0 ? 'partial' : 'failed';
      } else if (malformedRecords > 0) {
        status = 'partial';
        reason = 'partial-malformed';
      } else {
        status = 'ok';
      }

      return {
        root: walk.root,
        scannedFiles,
        skippedFiles,
        malformedRecords,
        refreshing: isRootRefreshing,
        status,
        reason,
      };
    });

    const pages = cache.recordPages({
      rootFingerprints: rootFps,
      sinceMs,
      untilMs,
      includeUnattributed: query.includeUnattributed,
    });

    return aggregateMachineUsage({
      machine: m.rcPrefix,
      readAt: new Date(options.now?.() ?? Date.now()).toISOString(),
      timezone: query.timezone,
      resolution: query.resolution,
      since: sinceIso,
      until: untilIso,
      sinceMs,
      untilMs,
      ...(query.models ? { models: query.models } : {}),
      includeUnattributed: query.includeUnattributed,
      provisional,
      refreshing,
      retryAfterMs: provisional ? PROVISIONAL_RETRY_AFTER_MS : null,
      scanDurationMs: Math.max(0, Math.round(performance.now() - startedMs)),
      sources: sourceStates,
      pages,
      signal: options.signal
        ? AbortSignal.any([options.signal, this.shutdown.signal])
        : this.shutdown.signal,
      prices: this.prices.current(m.refreshModelPrices),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    });
  }

  /** The last hour by the minute and by who spent it, always read up to now. */
  async readPace(
    m: MachineConfig,
    sessions: readonly PaceSession[],
    options: ReadMachineUsageOptions = {},
  ): Promise<MachineUsagePace> {
    if (this.closed) throw new MachineUsageClosedError();
    options.signal?.throwIfAborted();
    const query = { awaitRefresh: true };
    const { cache, rootFps, refreshing } = await this.refreshRoots(
      m,
      query,
      options,
      performance.now(),
    );
    const untilMs = options.now?.() ?? Date.now();
    const sinceMs = untilMs - USAGE_PACE_MINUTES * 60_000;
    return usagePace({
      machine: m.rcPrefix,
      sinceMs,
      untilMs,
      refreshing,
      pages: cache.recordPages({
        rootFingerprints: rootFps,
        sinceMs,
        untilMs,
        includeUnattributed: false,
      }),
      prices: this.prices.current(m.refreshModelPrices),
      sessions,
      signal: options.signal
        ? AbortSignal.any([options.signal, this.shutdown.signal])
        : this.shutdown.signal,
    });
  }
}
