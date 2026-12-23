import { z } from 'zod';
import { isRecord } from '../../util/record.ts';
import type { MachineUsageTokenTotals, UsageSpeed } from '../summarySchema.ts';
import { promptTokensOf } from '../summarySchema.ts';

/** What one request costs at a provider's published prices, in US dollars per token. */
export interface TokenRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export interface ModelRates {
  base: TokenRates;
  /** Prices of a request whose whole prompt is longer than `tokens`, longest first. */
  long: { tokens: number; rates: TokenRates; fast: TokenRates }[];
  fast: TokenRates;
}

export interface RequestCost {
  inputUsd: number;
  cacheReadUsd: number;
  cacheWriteUsd: number;
  outputUsd: number;
}

/** One row of LiteLLM's public price table, cut to the fields a request is priced by. */
export const PriceRowSchema = z.record(z.string(), z.number().nonnegative());
export type PriceRow = z.infer<typeof PriceRowSchema>;

const INPUT = 'input_cost_per_token';
const OUTPUT = 'output_cost_per_token';
const READ = 'cache_read_input_token_cost';
const WRITE = 'cache_creation_input_token_cost';
const HOUR = '_above_1hr';
const PRIORITY = '_priority';
/** The multiplier a vendor sells its fast mode at, when the table names one. */
const FAST = 'fast';
/** Fast modes cost twice the standard price at Anthropic and OpenAI alike; a row that says otherwise wins. */
const FAST_MULTIPLIER = 2;

const FIELD = new RegExp(
  `^(?:${INPUT}|${OUTPUT}|${READ}|${WRITE}(?:${HOUR})?)(?:_above_(\\d+)(k|m)_tokens)?(?:${PRIORITY})?$`,
);

/** The fields of a table row that price a request; null when it does not price tokens. */
export function priceRow(raw: unknown): PriceRow | null {
  if (!isRecord(raw)) return null;
  const row: PriceRow = {};
  for (const [key, value] of Object.entries(raw))
    if (FIELD.test(key) && typeof value === 'number' && value >= 0) row[key] = value;
  const special = raw.provider_specific_entry;
  const fast = isRecord(special) ? special.fast : null;
  if (typeof fast === 'number' && fast > 0) row[FAST] = fast;
  return row[INPUT] === undefined || row[OUTPUT] === undefined ? null : row;
}

function ratesAt(
  row: PriceRow,
  suffix: string,
  otherwise: TokenRates | null,
): TokenRates | null {
  const input = row[INPUT + suffix] ?? otherwise?.input;
  const output = row[OUTPUT + suffix] ?? otherwise?.output;
  if (input === undefined || output === undefined) return null;
  // A model without a price for cached tokens gives no discount on them.
  const write = row[WRITE + suffix] ?? otherwise?.cacheWrite5m ?? input;
  return {
    input,
    output,
    cacheRead: row[READ + suffix] ?? otherwise?.cacheRead ?? input,
    cacheWrite5m: write,
    cacheWrite1h: row[WRITE + HOUR + suffix] ?? otherwise?.cacheWrite1h ?? write,
  };
}

const times = (rates: TokenRates, factor: number): TokenRates => ({
  input: rates.input * factor,
  output: rates.output * factor,
  cacheRead: rates.cacheRead * factor,
  cacheWrite5m: rates.cacheWrite5m * factor,
  cacheWrite1h: rates.cacheWrite1h * factor,
});

export function modelRates(row: PriceRow): ModelRates | null {
  const base = ratesAt(row, '', null);
  if (base === null) return null;
  const quick = (suffix: string, standard: TokenRates): TokenRates => {
    const multiplied = times(standard, row[FAST] ?? FAST_MULTIPLIER);
    return ratesAt(row, suffix + PRIORITY, multiplied) ?? multiplied;
  };
  const long = new Map<number, string>();
  for (const key of Object.keys(row)) {
    const [, count, unit] = FIELD.exec(key) ?? [];
    if (count !== undefined)
      long.set(
        Number(count) * (unit === 'm' ? 1_000_000 : 1000),
        `_above_${count}${unit}_tokens`,
      );
  }
  return {
    base,
    fast: quick('', base),
    long: [...long]
      .sort(([a], [b]) => b - a)
      .map(([tokens, suffix]) => {
        const rates = ratesAt(row, suffix, base) ?? base;
        return { tokens, rates, fast: quick(suffix, rates) };
      }),
  };
}

/** The prices one request is billed at; null for a speed nobody publishes a price of. */
export function requestRates(
  model: ModelRates,
  promptTokens: number,
  speed: UsageSpeed,
): TokenRates | null {
  if (speed === 'ultrafast') return null;
  const tier = model.long.find(({ tokens }) => promptTokens > tokens);
  if (speed === 'fast') return tier?.fast ?? model.fast;
  return tier?.rates ?? model.base;
}

export function requestCost(
  model: ModelRates,
  totals: MachineUsageTokenTotals,
  speed: UsageSpeed,
): { cost: RequestCost; cacheSavedUsd: number } | null {
  const rates = requestRates(model, promptTokensOf(totals), speed);
  if (rates === null) return null;
  const hour = totals.cacheCreation1hTokens;
  const minutes = totals.cacheCreationTokens - hour;
  const cacheWriteUsd = minutes * rates.cacheWrite5m + hour * rates.cacheWrite1h;
  const cacheReadUsd = totals.cachedInputTokens * rates.cacheRead;
  return {
    cost: {
      inputUsd: totals.uncachedInputTokens * rates.input,
      cacheReadUsd,
      cacheWriteUsd,
      // Reasoning tokens are part of the output and are billed as it.
      outputUsd: totals.outputTokens * rates.output,
    },
    // The same tokens sent without a cache, less what the cache itself cost.
    cacheSavedUsd:
      (totals.cachedInputTokens + totals.cacheCreationTokens) * rates.input -
      cacheReadUsd -
      cacheWriteUsd,
  };
}
