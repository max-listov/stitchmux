import type { FleetAccount } from './fleetSchema.ts';

/*
 * What a subscription costs a month in the United States, before tax, by the vendor's own page
 * (claude.com/pricing, chatgpt.com/pricing, one.google.com/about/google-ai-plans, read 2026-12-23).
 * ChatGPT sells three plans as "Pro" and names each differently to its own programs, and the two
 * plans called "Google AI Ultra" are told apart where the tier is read. A name that still stands for
 * several prices is not guessed at: its prices are offered and a person says which.
 */
const PLANS: Record<string, Record<string, readonly number[]>> = {
  claude: { free: [0], pro: [20], max: [100, 200], ultra: [200] },
  chatgpt: { free: [0], go: [8], plus: [20], prolite: [100], pro: [200], promax: [500] },
  antigravity: {
    free: [0],
    plus: [4.99],
    pro: [19.99],
    ultra: [99.99, 199.99],
    '5x': [99.99],
    '20x': [199.99],
  },
};

function known(provider: string | null, name: string | null): readonly number[] | null {
  const plans = PLANS[provider ?? ''];
  const word = name?.toLowerCase().split(/\s+/).at(-1);
  return word !== undefined && plans !== undefined && Object.hasOwn(plans, word)
    ? (plans[word] ?? null)
    : null;
}

export type PlanPrice = Pick<
  FleetAccount,
  'monthlyUsd' | 'monthlyUsdSource' | 'monthlyUsdOptions'
>;

/** The price of an account's plan: the one a person set, or the only one its plan is sold at. */
export function planPrice(
  account: Pick<FleetAccount, 'id' | 'provider' | 'plan' | 'subscription'>,
  set: Readonly<Record<string, number>> = {},
): PlanPrice {
  // The display name is the more exact of the two: one vendor word covers several plans.
  const options =
    known(account.provider, account.subscription) ??
    known(account.provider, account.plan) ??
    [];
  const chosen = Object.hasOwn(set, account.id) ? set[account.id] : undefined;
  const only = options.length === 1 ? (options[0] ?? null) : null;
  if (chosen !== undefined && chosen !== only)
    return {
      monthlyUsd: chosen,
      monthlyUsdSource: 'set',
      monthlyUsdOptions: [...options],
    };
  return {
    monthlyUsd: only,
    monthlyUsdSource: only === null ? null : 'list',
    monthlyUsdOptions: [...options],
  };
}
