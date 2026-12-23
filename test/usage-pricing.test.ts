import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planPrice } from '../src/fleet/planPrices.ts';
import {
  bundledPrices,
  PriceBook,
  PriceTableSchema,
  priceNames,
  priceTable,
} from '../src/usage/pricing/prices.ts';
import {
  modelRates,
  priceRow,
  requestCost,
  requestRates,
} from '../src/usage/pricing/rates.ts';
import type { MachineUsageTokenTotals, UsageSpeed } from '../src/usage/summarySchema.ts';

const M = 1_000_000;
const tokens = (over: Partial<MachineUsageTokenTotals>): MachineUsageTokenTotals => ({
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  cacheCreation1hTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  ...over,
});
/** Dollars per million tokens, as the vendors' pages print them. */
const listed = (model: string, prompt = 1000, speed: UsageSpeed = 'standard') => {
  const known = bundledPrices().rates(model);
  const rates = known === null ? null : requestRates(known, prompt, speed);
  if (rates === null) return null;
  return [
    rates.input,
    rates.cacheWrite5m,
    rates.cacheWrite1h,
    rates.cacheRead,
    rates.output,
  ].map((price) => Number((price * M).toFixed(4)));
};

const homes: string[] = [];
const home = () => {
  const made = mkdtempSync(join(tmpdir(), 'stitchmux-prices-'));
  homes.push(made);
  return made;
};
afterEach(() => {
  for (const made of homes.splice(0)) rmSync(made, { recursive: true, force: true });
});

test('the table that comes with the build carries the prices of the vendor page', () => {
  // platform.claude.com pricing page, 2026-12-23: input, 5m write, 1h write, cache read, output.
  expect(listed('claude-fable-5-2')).toEqual([8, 10, 16, 0.2, 40]);
  expect(listed('claude-opus-5-6')).toEqual([4, 5, 8, 0.2, 20]);
  expect(listed('claude-opus-5-5')).toEqual([4, 5, 8, 0.2, 20]);
  expect(listed('claude-sonnet-5-5')).toEqual([2, 2.5, 4, 0.1, 10]);
  expect(listed('claude-haiku-5-5')).toEqual([0.1, 0.125, 0.2, 0.01, 0.5]);
});

test('a long prompt is priced whole at the threshold of its own model', () => {
  expect(listed('claude-haiku-5-5', 100_000)).toEqual([0.1, 0.125, 0.2, 0.01, 0.5]);
  expect(listed('claude-haiku-5-5', 100_001)).toEqual([0.5, 0.625, 1, 0.05, 2.5]);
  // Opus has no such threshold: the same length costs what a short prompt does.
  expect(listed('claude-opus-5-6', 900_000)).toEqual(listed('claude-opus-5-6'));
});

test('fast mode costs twice, and a speed without a published price has none', () => {
  expect(listed('claude-opus-5-6', 1000, 'fast')).toEqual([8, 10, 16, 0.4, 40]);
  const named = modelRates(
    priceRow({
      input_cost_per_token: 1 / M,
      output_cost_per_token: 2 / M,
      input_cost_per_token_priority: 3 / M,
      output_cost_per_token_priority: 7 / M,
    }) ?? {},
  );
  if (named === null) throw new Error('no rates');
  // The table's own price of the fast lane stands above the usual multiplier.
  expect(requestRates(named, 1, 'fast')).toMatchObject({ input: 3 / M, output: 7 / M });
  expect(requestRates(named, 1, 'ultrafast')).toBeNull();
});

test('one request: every kind of token at its own price, and what the cache saved', () => {
  const rates = bundledPrices().rates('claude-opus-5-6');
  if (rates === null) throw new Error('no rates');
  const priced = requestCost(
    rates,
    tokens({
      uncachedInputTokens: 1 * M,
      cachedInputTokens: 10 * M,
      cacheCreationTokens: 3 * M,
      cacheCreation1hTokens: 1 * M,
      outputTokens: 2 * M,
      reasoningTokens: 1 * M,
    }),
    'standard',
  );
  expect(priced?.cost.inputUsd).toBeCloseTo(4, 9);
  expect(priced?.cost.cacheReadUsd).toBeCloseTo(2, 9);
  // Two million for five minutes at $5, one million for an hour at $8.
  expect(priced?.cost.cacheWriteUsd).toBeCloseTo(18, 9);
  // Reasoning is inside the output and is not charged again.
  expect(priced?.cost.outputUsd).toBeCloseTo(40, 9);
  expect(priced?.cacheSavedUsd).toBeCloseTo(13 * 4 - 2 - 18, 9);
});

test('a model is found under the names runtimes give it, and an unknown one has no price', () => {
  const opus = listed('claude-opus-5-5');
  for (const name of [
    'anthropic/claude-opus-5.5',
    'claude-opus-5-5-20251101',
    'claude-opus-5-5-high',
    'claude-opus-5-5[1m]',
  ])
    expect([name, listed(name)]).toEqual([name, opus]);
  expect(priceNames('google/gemini-4-neon-xhigh')).toContain('gemini-4-neon');
  // `-fast` and `-free` name another product, not the effort of this one.
  expect(priceNames('gpt-6.1-sol-ultrafast')).toEqual(['gpt-6.1-sol-ultrafast']);
  expect(listed('somebody/invented-model-9')).toBeNull();
  expect(listed('constructor')).toBeNull();
});

test('a reseller does not name the price of a model', () => {
  const table = priceTable(
    {
      'bedrock/model-a': {
        litellm_provider: 'bedrock',
        input_cost_per_token: 9,
        output_cost_per_token: 9,
      },
      'openai/model-a': {
        litellm_provider: 'openai',
        input_cost_per_token: 1,
        output_cost_per_token: 2,
      },
      'model-image': { litellm_provider: 'openai', output_cost_per_image: 1 },
    },
    '2026-12-23T00:00:00.000Z',
  );
  expect(table.models).toEqual({
    'model-a': { input_cost_per_token: 1, output_cost_per_token: 2 },
  });
});

const raw = (price: number) => ({
  'model-a': {
    litellm_provider: 'openai',
    input_cost_per_token: price,
    output_cost_per_token: price,
  },
});

test('prices are read once a day behind the answer, and kept for the next start', async () => {
  const file = join(home(), 'prices.json');
  let now = Date.parse('2027-03-01T00:00:00.000Z');
  let asked = 0;
  const book = () =>
    new PriceBook({
      refresh: true,
      file,
      now: () => now,
      fetchTable: async () => {
        asked += 1;
        return raw(asked);
      },
    });
  const first = book();
  // The answer does not wait: it is priced by what came with the build.
  expect(first.current().source).toBe('bundled');
  await first.settled();
  expect(first.current()).toMatchObject({
    source: 'live',
    asOf: '2027-03-01T00:00:00.000Z',
  });
  expect(first.current().rates('model-a')?.base.input).toBe(1);
  now += 23 * 3_600_000;
  first.current();
  await first.settled();
  expect(asked).toBe(1);
  // The next start has yesterday's table at once and reads a newer one behind it.
  now += 2 * 3_600_000;
  const second = book();
  expect(second.current().rates('model-a')?.base.input).toBe(1);
  await second.settled();
  expect(second.current().rates('model-a')?.base.input).toBe(2);
  expect(asked).toBe(2);
});

test('without a network the prices of the build answer, and the network is not asked again at once', async () => {
  const file = join(home(), 'prices.json');
  let now = Date.parse('2027-03-01T00:00:00.000Z');
  let asked = 0;
  const book = new PriceBook({
    refresh: true,
    file,
    now: () => now,
    fetchTable: async () => {
      asked += 1;
      throw new Error('offline');
    },
  });
  for (let index = 0; index < 5; index += 1) {
    expect(book.current().source).toBe('bundled');
    await book.settled();
  }
  expect(asked).toBe(1);
  expect(existsSync(file)).toBe(false);
  now += 16 * 60_000;
  book.current();
  await book.settled();
  expect(asked).toBe(2);
});

test('a table that is broken, or older than the build, is not used; refresh off asks nobody', async () => {
  const file = join(home(), 'prices.json');
  const never = async () => {
    throw new Error('must not be asked');
  };
  writeFileSync(file, '{"asOf":');
  expect(
    new PriceBook({ refresh: false, file, fetchTable: never }).current().source,
  ).toBe('bundled');
  const old = priceTable(raw(1), '2020-01-01T00:00:00.000Z');
  writeFileSync(file, JSON.stringify(old));
  let asked = false;
  const book = new PriceBook({
    refresh: true,
    file,
    fetchTable: async () => {
      asked = true;
      return raw(1);
    },
  });
  expect(book.current(false).source).toBe('bundled');
  await book.settled();
  expect(asked).toBe(false);
});

test('the bundled table is the shape the reader takes', () => {
  const table = JSON.parse(
    readFileSync(
      join(import.meta.dir, '../src/usage/pricing/bundledPrices.json'),
      'utf8',
    ),
  );
  expect(Object.keys(PriceTableSchema.parse(table).models).length).toBeGreaterThan(100);
});

test('a plan sold at one price has it; one sold at several waits for a person', () => {
  const account = (
    provider: string,
    plan: string | null,
    subscription: string | null = null,
  ) => ({
    id: `${provider}:one@example.test`,
    provider,
    plan,
    subscription,
  });
  expect(planPrice(account('claude', 'max', 'Ultra'))).toEqual({
    monthlyUsd: 200,
    monthlyUsdSource: 'list',
    monthlyUsdOptions: [200],
  });
  // Three plans are sold as ChatGPT Pro, each under a word of its own.
  expect(
    ['prolite', 'pro', 'promax'].map(
      (plan) => planPrice(account('chatgpt', plan)).monthlyUsd,
    ),
  ).toEqual([100, 200, 500]);
  expect(planPrice(account('antigravity', 'Google AI Ultra 5x')).monthlyUsd).toBe(99.99);
  expect(planPrice(account('antigravity', 'Google AI Ultra 20x')).monthlyUsd).toBe(
    199.99,
  );
  expect(planPrice(account('antigravity', 'Google AI Ultra'))).toEqual({
    monthlyUsd: null,
    monthlyUsdSource: null,
    monthlyUsdOptions: [99.99, 199.99],
  });
  expect(planPrice(account('antigravity', 'Google AI Pro')).monthlyUsd).toBe(19.99);
  expect(
    planPrice(account('chatgpt', 'pro'), { 'chatgpt:one@example.test': 180 }),
  ).toMatchObject({
    monthlyUsd: 180,
    monthlyUsdSource: 'set',
  });
  // Said before the price was known, and the same: there is nothing left to forget.
  expect(
    planPrice(account('chatgpt', 'pro'), { 'chatgpt:one@example.test': 200 }),
  ).toMatchObject({
    monthlyUsd: 200,
    monthlyUsdSource: 'list',
  });
  // Another account's price is not this one's, and an unknown plan costs nobody knows what.
  expect(planPrice(account('claude', 'team'), { 'claude:two@example.test': 5 })).toEqual({
    monthlyUsd: null,
    monthlyUsdSource: null,
    monthlyUsdOptions: [],
  });
});
