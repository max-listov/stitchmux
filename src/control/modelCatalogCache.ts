import type { z } from 'zod';
import type { ControlModelCatalog, ControlModelsReadSchema } from './schema/model.ts';
import { refusals } from './schema/refusals.ts';

type ModelsReadInput = z.output<typeof ControlModelsReadSchema>;
type CatalogRead = (
  input: ModelsReadInput,
  signal: AbortSignal,
) => Promise<ControlModelCatalog>;

/** How long a host catalog read counts as current. Models change with releases, not by the minute. */
const HOST_CATALOG_LIVE_MS = 10 * 60_000;
/** The budget of one background read — a cold metadata App Server was measured at 18–22 s. */
const HOST_CATALOG_READ_MS = 60_000;
/** How long a caller waits on a cold or expired read before receiving UNAVAILABLE or a stale fallback. */
export const HOST_CATALOG_WAIT_MS = 7_000;

interface Entry {
  catalog: ControlModelCatalog;
  at: number;
}

/**
 * The host catalog, read in the background and served from the last read.
 *
 * Reading it means starting a metadata App Server (or ACP probe), and on a loaded machine that
 * start can exceed a single call budget — without caching, every call would time out, reap the
 * process, and pay the same cold start again. Nothing about the catalog needs that: it changes with
 * provider releases. So a read outlives the call that asked for it, the answer is kept, and a
 * caller gets it with the instant it was observed — `live` while it is recent, `stale` only when
 * a live refresh fails or cannot finish inside the caller wait budget.
 *
 * When a cached entry's TTL expires, callers wait boundedly (`waitMs`) on one deduplicated refresh
 * so strict consumers receive `live` on the first call whenever the host probe responds in time,
 * degrading honestly to `stale` only if the probe fails or outruns `waitMs`. A caller that arrives
 * before any read has finished waits `waitMs` and is then refused as `UNAVAILABLE` while the read
 * carries on. One read per input at a time; a failed read keeps the last good answer and is
 * retried by the next caller.
 */
export class HostCatalogCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();
  private readonly lifetime = new AbortController();
  private generation = 0;

  constructor(
    private readonly read: CatalogRead,
    private readonly options = {
      liveMs: HOST_CATALOG_LIVE_MS,
      readMs: HOST_CATALOG_READ_MS,
      waitMs: HOST_CATALOG_WAIT_MS,
      now: () => Date.now(),
    },
  ) {}

  private static key(input: ModelsReadInput): string {
    return JSON.stringify([
      input.runtime ?? 'codex',
      input.profile ?? null,
      input.launchRecipe?.id ?? null,
      input.launchRecipe?.revision ?? null,
      input.includeHidden,
      input.limit,
      input.cursor,
    ]);
  }

  private closedError(): Error {
    return refusals.errors.UNAVAILABLE({ message: 'The model catalog cache is closed' });
  }

  private observedTimestamp(catalog: ControlModelCatalog, now: number): number {
    const raw = catalog.source.observedAt;
    if (!raw) return now;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed <= now ? parsed : now;
  }

  /** Start (or join) the read for this input. It is bounded by its own budget, not the caller's. */
  refresh(input: ModelsReadInput): Promise<Entry> {
    if (this.lifetime.signal.aborted) return Promise.reject(this.closedError());
    const key = HostCatalogCache.key(input);
    const running = this.inflight.get(key);
    if (running) return running;
    const signal = AbortSignal.any([
      this.lifetime.signal,
      AbortSignal.timeout(this.options.readMs),
    ]);
    let raw: Promise<ControlModelCatalog>;
    try {
      raw = Promise.resolve(this.read(input, signal));
    } catch (error) {
      raw = Promise.reject(error);
    }
    const generation = this.generation;
    const pending = raw
      .then((catalog) => {
        const now = this.options.now();
        const entry = { catalog, at: this.observedTimestamp(catalog, now) };
        if (!this.lifetime.signal.aborted && generation === this.generation)
          this.entries.set(key, entry);
        return entry;
      })
      .finally(() => {
        if (this.inflight.get(key) === pending) this.inflight.delete(key);
      });
    // A read nobody is waiting for must not surface as an unhandled rejection; the next caller
    // starts a fresh one and receives its outcome.
    pending.catch(() => {
      // a caller still waiting receives the failure itself
    });
    this.inflight.set(key, pending);
    return pending;
  }

  async get(input: ModelsReadInput, signal?: AbortSignal): Promise<ControlModelCatalog> {
    if (this.lifetime.signal.aborted) throw this.closedError();
    if (signal?.aborted) throw signal.reason;
    const entry = this.entries.get(HostCatalogCache.key(input));
    if (entry) {
      if (this.options.now() - entry.at < this.options.liveMs) return this.present(entry);
      try {
        const refreshed = await this.raceWithWait(this.refresh(input), signal);
        if (refreshed.kind === 'settled') return this.present(refreshed.value);
        return this.present(entry);
      } catch {
        if (signal?.aborted) throw signal.reason;
        if (this.lifetime.signal.aborted) throw this.closedError();
        return this.present(entry);
      }
    }
    const first = await this.raceWithWait(this.refresh(input), signal);
    if (first.kind === 'waiting')
      throw refusals.errors.UNAVAILABLE({
        message: 'The model catalog is still being read on this host; ask again shortly',
      });
    return this.present(first.value);
  }

  invalidate(): void {
    this.generation += 1;
    this.entries.clear();
    this.inflight.clear();
  }

  close(): void {
    this.lifetime.abort();
  }

  private present(entry: Entry): ControlModelCatalog {
    const live = this.options.now() - entry.at < this.options.liveMs;
    return {
      ...entry.catalog,
      source: {
        ...entry.catalog.source,
        observedAt: new Date(entry.at).toISOString(),
        freshness: live ? 'live' : 'stale',
      },
    };
  }

  private raceWithWait<T>(
    pending: Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ kind: 'settled'; value: T } | { kind: 'waiting' }> {
    if (this.lifetime.signal.aborted) return Promise.reject(this.closedError());
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.lifetime.signal.removeEventListener('abort', onClose);
        cb();
      };
      const onAbort = () => finish(() => reject(signal?.reason));
      const onClose = () => finish(() => reject(this.closedError()));
      const timer = setTimeout(
        () => finish(() => resolve({ kind: 'waiting' })),
        this.options.waitMs,
      );
      signal?.addEventListener('abort', onAbort, { once: true });
      this.lifetime.signal.addEventListener('abort', onClose, { once: true });
      pending.then(
        (value) => finish(() => resolve({ kind: 'settled', value })),
        (error) => finish(() => reject(error)),
      );
    });
  }
}
