import type { AccountProfile, FleetAccount } from '../fleet/fleetSchema.ts';
import { LOGIN_WARN_MS } from '../quota/loginFiles.ts';
import { formatPlanLimits } from '../runtime/planLimits.ts';
import { humanizeDuration } from '../util/duration.ts';

const since = (iso: string | null, now: number): string =>
  iso === null ? '' : ` ${humanizeDuration((now - Date.parse(iso)) / 1000)} ago`;

/** `host-a 2`: the machine and what it calls the profile. */
function where(profile: Pick<AccountProfile, 'machine' | 'profile' | 'name'>): string {
  return `${profile.machine} ${profile.name ?? profile.profile.split('/').pop()}`;
}

/** What the vendor's files say of the subscription; nothing when they say nothing. */
function subscriptionLine(
  account: Pick<
    FleetAccount,
    'subscribedAt' | 'paidUntil' | 'monthlyUsd' | 'monthlyUsdSource' | 'monthlyUsdOptions'
  >,
): string | null {
  const options = account.monthlyUsdOptions ?? [];
  const parts = [
    ...(account.monthlyUsd == null
      ? options.length > 1
        ? [`$${options.join(', $')} a month (say which with --price)`]
        : []
      : [
          `$${account.monthlyUsd} a month${account.monthlyUsdSource === 'set' ? ' (set)' : ''}`,
        ]),
    ...(!account.subscribedAt ? [] : [`since ${account.subscribedAt.slice(0, 10)}`]),
    ...(!account.paidUntil ? [] : [`paid until ${account.paidUntil.slice(0, 10)}`]),
  ];
  return parts.length === 0 ? null : `    subscribed ${parts.join(' · ')}`;
}

/** When each profile's login ends, soonest first; a login that ends soon carries a warning mark. */
function loginEndLine(profiles: readonly AccountProfile[], now: number): string | null {
  const ending = profiles
    .filter(
      (p) => (p.loginExpiresAt ?? null) !== null && (p.signedOutAt ?? null) === null,
    )
    .sort(
      (a, b) => Date.parse(a.loginExpiresAt ?? '') - Date.parse(b.loginExpiresAt ?? ''),
    );
  if (ending.length === 0) return null;
  const parts = ending.map((p) => {
    const left = Date.parse(p.loginExpiresAt ?? '') - now;
    const mark = left <= LOGIN_WARN_MS ? '⚠ ' : '';
    return `${mark}${where(p)} ${left <= 0 ? 'ended' : `in ${humanizeDuration(left / 1000)}`}`;
  });
  return `    login ends ${parts.join(' · ')}`;
}

/** What went wrong with an account's profiles, split by whether anything runs there. */
function profileProblemLines(profiles: readonly AccountProfile[], now: number): string[] {
  const out: string[] = [];
  for (const p of profiles) {
    if (p.error === null) continue;
    if (p.sessions === 0) {
      // A sign-in nobody uses on that machine does not break the account; it is said as what it is.
      out.push(`    not in use: ${where(p)} — ${p.error} (no sessions there)`);
    } else if ((p.signedOutAt ?? null) !== null) {
      out.push(
        `    signed out: ${where(p)} since${since(p.signedOutAt ?? null, now)} — ${p.sessions} session(s) there cannot work until it is signed in again`,
      );
    } else {
      out.push(`    probe failed on ${where(p)}${since(p.attemptedAt, now)}: ${p.error}`);
    }
  }
  return out;
}

/** The accounts of a fleet as lines a person reads; the grouping is `fleet/accounts.ts`. */
export function accountLines(
  accounts: readonly FleetAccount[],
  now = Date.now(),
): string[] {
  if (accounts.length === 0) return [];
  return [
    'accounts',
    ...accounts.flatMap((account) => {
      // A total nobody reported is written as unknown, never as zero: zero is a claim that the
      // sessions cost nothing, which is a different statement from having no measurement.
      const cost =
        account.costUsd === null ? 'cost unknown' : `$${account.costUsd.toFixed(2)}`;
      // The provider is printed beside the label for the same reason it keys the group: the two
      // rows would otherwise be one address twice, with no way to tell which plan is which.
      const who =
        account.provider === null
          ? account.label
          : `${account.label} (${account.provider})`;
      const named = account.subscription ?? account.plan;
      const plan = named === null ? '' : ` [${named}]`;
      const sessions =
        account.sessions.length === 0 ? 'no sessions' : account.sessions.join(' ');
      const login = loginEndLine(account.profiles, now);
      const subscribed = subscriptionLine(account);
      return [
        `  ${who}${plan}  ${cost}  ${sessions}`,
        `    plan ${formatPlanLimits(account.limits, now)}`,
        ...(subscribed === null ? [] : [subscribed]),
        ...(login === null ? [] : [login]),
        ...profileProblemLines(account.profiles, now),
      ];
    }),
  ];
}
