import { refusals } from '../../src/control/schema/refusals.ts';
import { bundledPrices } from '../../src/usage/pricing/prices.ts';
import { requestCost } from '../../src/usage/pricing/rates.ts';
import { ago, digest, HERE, NOW } from './data.ts';
import type { Output } from './state.ts';

type Summary = Output<'usage.summary'>;
type Pace = Output<'usage.pace'>;
type Bucket = Summary['buckets'][number];

/** Who uses what where: the login, the model, how much, and what one request reported if it did. */
const HABITS: Record<
  string,
  readonly (readonly [Bucket['provider'], string, string, number, (number | null)?])[]
> = {
  [HERE]: [
    ['claude', 'default', 'claude-opus-5-6', 9],
    ['claude', 'default', 'claude-sonnet-5-5', 5],
    ['claude', 'personal', 'claude-opus-5-5', 4],
    ['claude', 'personal', 'claude-haiku-5-5', 3],
    ['codex', 'default', 'gpt-6.3-astra', 6],
    ['antigravity', 'default', 'gemini-4-neon', 7],
    ['opencode', 'default', 'deepseek/deepseek-v4.1-flash', 2, 0.9],
    ['opencode', 'default', 'anthropic/claude-sonnet-5.5', 1, 3.2],
  ],
  server: [
    ['claude', 'default', 'claude-opus-5-6', 6],
    // The same login on an API key: paid by the token, so no subscription gave it.
    ['claude', 'default', 'claude-haiku-5-5', 1, 0.4],
    ['codex', 'default', 'gpt-6.1-sol', 3],
    ['codex', 'default', 'somebody-elses-model', 1],
  ],
};

/** The invented work of one machine: busy weeks, quiet weekends, more of it lately. */
export function usage(input: {
  since?: string | undefined;
  resolution?: 'day' | 'hour' | undefined;
  machine?: string | undefined;
}): Summary {
  const machine = input.machine ?? HERE;
  const habits = HABITS[machine];
  if (habits === undefined)
    throw refusals.errors.UNAVAILABLE({
      message: `${machine}: did not answer in 17 seconds`,
    });
  const hourly = input.resolution === 'hour';
  const step = (hourly ? 1 : 24) * 3_600_000;
  const since = Date.parse(input.since ?? ago(7 * 1440));
  const prices = bundledPrices();
  const buckets: Bucket[] = [];
  for (const [index, [provider, profile, model, weight, paid]] of habits.entries())
    for (let at = NOW, back = 0; at >= since; at -= step, back += 1) {
      const start = new Date(at);
      start.setMinutes(0, 0, 0);
      const rest = hourly
        ? start.getHours() < 8
          ? 0.05
          : 1
        : [0, 6].includes(start.getDay())
          ? 0.25
          : 1;
      const wave =
        1 +
        0.55 * Math.sin(back / 3.1 + index * 1.7) +
        0.3 * Math.sin(back * 1.3 + index);
      const load = Math.max(
        0,
        weight * rest * wave * (hourly ? 0.06 : 1) * (1 - back / 260),
      );
      const tokens = (count: number) => Math.round(count * load);
      const totals = {
        uncachedInputTokens: tokens(700_000),
        cachedInputTokens: tokens(41_000_000),
        cacheCreationTokens: tokens(1_300_000),
        cacheCreation1hTokens: tokens(400_000),
        outputTokens: tokens(210_000),
        reasoningTokens: tokens(60_000),
      };
      const rates = prices.rates(model);
      const priced =
        rates === null || paid != null
          ? null
          : // A day of requests, none of them a long one.
            requestCost({ ...rates, long: [] }, totals, 'standard');
      const cost = priced?.cost ?? null;
      buckets.push({
        sourceFingerprint: digest(`${machine}/${provider}/${profile}`),
        provider,
        model,
        rateModel: null,
        speed: 'standard',
        promptTier: 'base',
        costBasis: paid == null ? 'unreported' : 'provider-reported',
        totals,
        reportedCostUsd: paid == null ? null : load * paid,
        costUsd:
          paid != null
            ? load * paid
            : cost &&
              cost.inputUsd + cost.cacheReadUsd + cost.cacheWriteUsd + cost.outputUsd,
        cost,
        cacheSavedUsd: priced?.cacheSavedUsd ?? null,
        records: Math.ceil(load * 40),
        sessions: Math.ceil(weight / 3),
        day: start.toLocaleDateString('sv-SE'),
        hourStart: hourly ? start.toISOString() : null,
        coverage: 'full',
      });
    }
  const providers = [...new Set(habits.map(([provider]) => provider))];
  const sources = new Map(
    habits.map(([provider, profile]) => [
      `${provider}/${profile}`,
      { provider, profile },
    ]),
  );
  return {
    contractVersion: 1,
    machine,
    readAt: ago(0),
    timezone: 'UTC',
    resolution: hourly ? 'hour' : 'day',
    since: new Date(since).toISOString(),
    until: ago(0),
    provisional: false,
    refreshing: false,
    retryAfterMs: null,
    scanDurationMs: 120,
    truncated: false,
    omittedBuckets: 0,
    distinctSessions: providers.length * 14,
    prices: { source: 'live', asOf: prices.asOf },
    buckets,
    unattributed: [],
    providers: providers.map((provider, index) => ({
      provider,
      status: 'ok',
      distinctSessions: 26 - index * 5,
      records: 4000,
      malformedRecords: 0,
    })),
    sources: [...sources.values()].map(({ provider, profile }) => ({
      fingerprint: digest(`${machine}/${provider}/${profile}`),
      physicalSourceId: null,
      provider,
      profileLabel: profile,
      status: 'ok',
      scannedFiles: 40,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 13,
      refreshing: false,
      reason: null,
    })),
  };
}

/** Who works in the last hour: the session or nobody's, the agent, the model, dollars, and when last. */
const SPENDERS: Record<
  string,
  readonly (readonly [
    string | null,
    Pace['spenders'][number]['provider'],
    string,
    number,
    number,
  ])[]
> = {
  [HERE]: [
    ['checkout-flow', 'claude', 'claude-opus-5-6', 31.4, 0.2],
    ['atlas-tiles', 'claude', 'claude-opus-5-6', 17.85, 1],
    ['catalog-search', 'codex', 'gpt-6.3-astra', 9.2, 3],
    [null, 'claude', 'claude-haiku-5-5', 2.6, 24],
  ],
  server: [
    ['nightly-reports', 'claude', 'claude-opus-5-6', 6.3, 0.5],
    [null, 'codex', 'somebody-elses-model', 0, 41],
  ],
};

/** An hour that began slowly: a pause in the middle, and the most of it at the end. */
export function pace(machine: string): Pace {
  const spenders = SPENDERS[machine];
  if (spenders === undefined)
    throw refusals.errors.UNAVAILABLE({
      message: `${machine}: did not answer in 17 seconds`,
    });
  const loads = Array.from({ length: 60 }, (_, at) =>
    at > 21 && at < 29
      ? 0
      : 0.35 + at / 60 + 0.55 * Math.sin(at / 2.3) + 0.3 * Math.sin(at * 1.9),
  ).map((load) => Math.max(0, load));
  const whole = loads.reduce((sum, load) => sum + load, 0);
  const spent = spenders.reduce((sum, [, , , usd]) => sum + usd, 0);
  return {
    machine,
    since: ago(60),
    until: ago(0),
    refreshing: false,
    minutes: loads.map((load) => ({
      costUsd: (spent * load) / whole,
      tokens: Math.round((spent * 1_900_000 * load) / whole),
      unpricedTokens: 0,
    })),
    spenders: spenders.map(([session, provider, model, costUsd, minutes]) => ({
      provider,
      session,
      model,
      costUsd,
      tokens: Math.round((costUsd || 0.2) * 1_900_000),
      unpricedTokens: costUsd === 0 ? 380_000 : 0,
      lastAt: ago(minutes),
    })),
    omittedSpenders: 0,
  };
}
