import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CACHE_DIR } from '../../config/paths.ts';
import { atomicWrite } from '../../util/atomic.ts';
import { log } from '../../util/log.ts';
import { isRecord } from '../../util/record.ts';
import bundled from './bundledPrices.json' with { type: 'json' };
import {
  type ModelRates,
  modelRates,
  type PriceRow,
  PriceRowSchema,
  priceRow,
} from './rates.ts';

/*
 * The published API price of every model an agent runs. The table is LiteLLM's (MIT licence), kept
 * by its community within days of a vendor's change. A copy travels with the build, so a machine
 * without a network prices too, and a build that is weeks old still learns the models of today.
 */

export const PRICE_TABLE_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const REFRESH_MS = 24 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;
/** Providers whose own prices these are. A reseller's row of the same model costs something else. */
const FIRST_PARTY = new Set([
  'anthropic',
  'openai',
  'gemini',
  'deepseek',
  'xai',
  'moonshot',
  'zai',
]);

export const PriceTableSchema = z.object({
  /** When the prices were read from the public table. */
  asOf: z.iso.datetime(),
  models: z.record(z.string(), PriceRowSchema),
});
export type PriceTable = z.infer<typeof PriceTableSchema>;

/** The public table cut to what prices a request, each model under its own name. */
export function priceTable(raw: unknown, asOf: string): PriceTable {
  const rows = z.record(z.string(), z.unknown()).parse(raw);
  const models: Record<string, PriceRow> = {};
  for (const [key, value] of Object.entries(rows)) {
    const provider = isRecord(value) ? value.litellm_provider : null;
    if (typeof provider !== 'string' || !FIRST_PARTY.has(provider)) continue;
    const row = priceRow(value);
    const name = key.toLowerCase().replace(`${provider}/`, '');
    if (row === null || name.includes('/')) continue;
    // The vendor's own unprefixed row stands above its copy under a prefix.
    if (models[name] === undefined || !key.includes('/')) models[name] = row;
  }
  if (Object.keys(models).length === 0)
    throw new Error('the price table names no known model');
  return { asOf, models };
}

/** What a runtime appends to a model's name for its effort. It does not change the price. */
const VARIANT = /-(?:extra-low|xhigh|high|medium|low|minimal|max|tiered|thinking)$/;

/** The names a model may be listed under, the most exact first. */
export function priceNames(model: string): string[] {
  const exact = model.trim().toLowerCase();
  const names = new Set([exact.slice(exact.lastIndexOf('/') + 1)]);
  for (const name of names) {
    names.add(name.replace(/\[1m\]$/, ''));
    names.add(name.replace(VARIANT, ''));
    names.add(name.replace(/-\d{8}$/, ''));
    names.add(name.replace(/^(claude-[a-z]+-\d+)\.(\d+)/, '$1-$2'));
  }
  return [...names];
}

export interface Prices {
  source: 'live' | 'bundled';
  asOf: string;
  rates(model: string): ModelRates | null;
}

function pricesOf(table: PriceTable, source: Prices['source']): Prices {
  const known = new Map<string, ModelRates | null>();
  return {
    source,
    asOf: table.asOf,
    rates(model) {
      let rates = known.get(model);
      if (rates === undefined) {
        const row = priceNames(model)
          .filter((name) => Object.hasOwn(table.models, name))
          .map((name) => table.models[name])[0];
        rates = row === undefined ? null : modelRates(row);
        known.set(model, rates);
      }
      return rates;
    },
  };
}

export const bundledPrices = (): Prices =>
  pricesOf(PriceTableSchema.parse(bundled), 'bundled');

async function fetchTable(): Promise<unknown> {
  const response = await fetch(PRICE_TABLE_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/**
 * The prices of now. A question is answered at once with what is at hand, and a table older than a
 * day is read again behind it: nobody waits for a network, and nothing is asked while nobody looks.
 */
export class PriceBook {
  private prices: Prices | null = null;
  private triedAt = Number.NEGATIVE_INFINITY;
  private reading: Promise<void> | null = null;

  constructor(
    private readonly options: {
      /** Off: only the copy that came with the build. */
      refresh: boolean;
      file?: string;
      fetchTable?: () => Promise<unknown>;
      now?: () => number;
    },
  ) {}

  private get file(): string {
    return this.options.file ?? join(CACHE_DIR, 'model-prices.json');
  }

  current(refresh = true): Prices {
    this.prices ??= this.stored();
    const now = this.options.now?.() ?? Date.now();
    const age =
      this.prices.source === 'live' ? now - Date.parse(this.prices.asOf) : Infinity;
    if (
      this.options.refresh &&
      refresh &&
      age > REFRESH_MS &&
      now - this.triedAt > RETRY_MS
    ) {
      this.triedAt = now;
      this.reading = this.read(now).finally(() => {
        this.reading = null;
      });
    }
    return this.prices;
  }

  /** Until a reading that is under way has ended. */
  async settled(): Promise<void> {
    await this.reading;
  }

  private stored(): Prices {
    const ours = bundledPrices();
    if (!this.options.refresh) return ours;
    try {
      const table = PriceTableSchema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
      // A build newer than the stored table brings the newer prices itself.
      return table.asOf > ours.asOf ? pricesOf(table, 'live') : ours;
    } catch {
      return ours;
    }
  }

  private async read(now: number): Promise<void> {
    try {
      const table = priceTable(
        await (this.options.fetchTable ?? fetchTable)(),
        new Date(now).toISOString(),
      );
      this.prices = pricesOf(table, 'live');
      await atomicWrite(this.file, JSON.stringify(table));
    } catch (error) {
      log.warn({
        msg: 'model prices were not refreshed',
        asOf: this.prices?.asOf ?? null,
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
