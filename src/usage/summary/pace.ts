import {
  type MachineUsagePace,
  MachineUsagePaceSchema,
  USAGE_PACE_MINUTES,
  USAGE_PACE_SPENDERS,
  type UsageSpender,
} from '../paceSchema.ts';
import type { Prices } from '../pricing/prices.ts';
import { requestCost } from '../pricing/rates.ts';
import { totalTokensOf, type UsageProvider } from '../summarySchema.ts';
import { mergedRecords } from './aggregate.ts';
import type { StreamedCachedRecord } from './cache.ts';
import { type ScannedUsageRecord, YieldTimer } from './types.ts';

const MINUTE_MS = 60_000;

/** A managed session and the conversation its provider keeps for it. */
export interface PaceSession {
  name: string;
  provider: string;
  conversation: string;
}

interface Spent {
  costUsd: number;
  tokens: number;
  unpricedTokens: number;
}
const nothing = (): Spent => ({ costUsd: 0, tokens: 0, unpricedTokens: 0 });

function costOf(record: ScannedUsageRecord, prices: Prices): number | null {
  if (record.reportedCostUsd !== null) return record.reportedCostUsd;
  const rates = prices.rates(record.rateModel ?? record.model);
  const cost =
    rates === null ? null : requestCost(rates, record.totals, record.speed)?.cost;
  return cost == null
    ? null
    : cost.inputUsd + cost.cacheReadUsd + cost.cacheWriteUsd + cost.outputUsd;
}

function add(spent: Spent, cost: number | null, tokens: number): void {
  spent.tokens += tokens;
  if (cost === null) spent.unpricedTokens += tokens;
  else spent.costUsd += cost;
}

const rounded = (spent: Spent): Spent => ({
  ...spent,
  costUsd: Math.round(spent.costUsd * 1e6) / 1e6,
});

/** The last hour of a machine, by the minute and by who spent it. */
export async function usagePace(input: {
  machine: string;
  sinceMs: number;
  untilMs: number;
  refreshing: boolean;
  pages: Iterable<readonly StreamedCachedRecord[]>;
  prices: Prices;
  sessions: readonly PaceSession[];
  signal?: AbortSignal;
}): Promise<MachineUsagePace> {
  const names = new Map(
    input.sessions.map((s) => [`${s.provider}\0${s.conversation}`, s.name] as const),
  );
  const minutes = Array.from({ length: USAGE_PACE_MINUTES }, nothing);
  const spenders = new Map<
    string,
    {
      provider: UsageProvider;
      session: string | null;
      lastMs: number;
      spent: Spent;
      models: Map<string, Spent>;
    }
  >();
  const records = await mergedRecords(input.pages, new YieldTimer(), {
    signal: input.signal,
  });
  for (const { record } of records) {
    const at = record.timestampMs;
    if (at === null || at < input.sinceMs || at >= input.untilMs) continue;
    const minute = minutes[Math.floor((at - input.sinceMs) / MINUTE_MS)];
    if (minute === undefined) continue;
    const [cost, tokens] = [costOf(record, input.prices), totalTokensOf(record.totals)];
    add(minute, cost, tokens);

    const session = names.get(`${record.provider}\0${record.sessionId}`) ?? null;
    const key = `${record.provider}\0${session ?? ''}`;
    const spender = spenders.get(key) ?? {
      provider: record.provider,
      session,
      lastMs: at,
      spent: nothing(),
      models: new Map<string, Spent>(),
    };
    spenders.set(key, spender);
    spender.lastMs = Math.max(spender.lastMs, at);
    add(spender.spent, cost, tokens);
    const model = spender.models.get(record.model) ?? nothing();
    spender.models.set(record.model, model);
    add(model, cost, tokens);
  }

  const more = (a: Spent, b: Spent) => b.costUsd - a.costUsd || b.tokens - a.tokens;
  const ranked = [...spenders.values()]
    .sort((a, b) => more(a.spent, b.spent))
    .map(({ provider, session, lastMs, spent, models }): UsageSpender => {
      const [dearest] = [...models].sort(([, a], [, b]) => more(a, b));
      return {
        provider,
        session,
        model: dearest?.[0] ?? 'unknown',
        lastAt: new Date(lastMs).toISOString(),
        ...rounded(spent),
      };
    });
  return MachineUsagePaceSchema.parse({
    machine: input.machine,
    since: new Date(input.sinceMs).toISOString(),
    until: new Date(input.untilMs).toISOString(),
    refreshing: input.refreshing,
    minutes: minutes.map(rounded),
    spenders: ranked.slice(0, USAGE_PACE_SPENDERS),
    omittedSpenders: Math.max(0, ranked.length - USAGE_PACE_SPENDERS),
  });
}
