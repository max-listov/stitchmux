import { claudeProfileEntries } from '../../config/claudeProfileSchema.ts';
import {
  type AccountProfileInput,
  type AccountSession,
  fleetAccounts,
} from '../../fleet/accounts.ts';
import type { FleetAccount } from '../../fleet/fleetSchema.ts';
import type { QuotaTarget } from '../../quota/discover.ts';
import { freshestLimits } from '../../quota/merge.ts';
import {
  type ProfileView,
  profileViews,
  targetViews,
  viewsBySession,
} from '../../quota/view.ts';
import { hasNativeRuntime } from '../../runtime/modes.ts';
import { normalizeNativeAccount } from '../../runtime/projectionSchema.ts';
import { managedRuntimeView } from '../../runtime/view.ts';
import {
  canonicalAccountPath,
  type ProfileNames,
  profileNames,
  sessionProfileName,
} from '../../session/profileName.ts';
import { loadSessions } from '../../session/registry.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { VERSION } from '../../util/version.ts';
import { profileAllowedForGrant, sessionVisibleToGrant } from '../grants/policy.ts';
import type { AppGrantRecord } from '../grants/schema.ts';
import {
  type AccountListInput,
  AccountListInputSchema,
  type AccountListResult,
  AccountListResultSchema,
  type AccountProblem,
  type AccountProvider,
} from './schema.ts';

export function filterVisibleAccountSessions(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  names: ProfileNames = profileNames(m),
): Session[] {
  return loadSessions(m).filter((session) => {
    if (session.archived) return false;
    if (grant === null) return true;
    if (!sessionVisibleToGrant(grant, session)) return false;
    return profileAllowedForGrant(
      m,
      grant,
      session.agent,
      sessionProfileName(m, session, names),
    );
  });
}

/** A listed profile that no session uses and discovery does not name, with what is stored of it. */
export function supplementConfiguredViews(
  m: MachineConfig,
  baseViews: ProfileView[],
): ProfileView[] {
  const known = (provider: string): Set<string> =>
    new Set(
      baseViews.flatMap((view) =>
        view.provider === provider && view.home !== null
          ? [canonicalAccountPath(view.home)]
          : [],
      ),
    );
  const [claude, antigravity] = [known('claude'), known('antigravity')];
  const targets: QuotaTarget[] = [
    ...claudeProfileEntries(m).flatMap(({ directory }) =>
      directory === null || claude.has(canonicalAccountPath(directory))
        ? []
        : [configuredTarget('claude', directory)],
    ),
    ...Object.values(m.antigravityProfiles ?? {}).flatMap(({ dataDir }) =>
      antigravity.has(canonicalAccountPath(dataDir))
        ? []
        : [configuredTarget('antigravity', dataDir)],
    ),
  ];
  return [
    ...baseViews,
    ...targetViews(m, targets, []).filter(
      (view) => view.account !== null || view.attemptedAt !== null,
    ),
  ];
}

export function configuredTarget(
  provider: 'claude' | 'antigravity',
  directory: string,
): QuotaTarget {
  return {
    provider,
    key: `${provider}:${directory}`,
    home: directory,
    envFile: null,
    sessions: [],
  };
}

function problemsOf(profiles: readonly AccountProfileInput[]): AccountProblem[] {
  const out: AccountProblem[] = [];
  for (const { machine, view } of profiles) {
    if (view.error === null && (view.account !== null || view.limits !== null)) continue;
    out.push({
      machine,
      profile: view.name,
      provider: view.provider,
      reason:
        view.error ??
        (view.attemptedAt === null
          ? 'no probe has read this profile yet'
          : 'the probe did not name an account'),
    });
  }
  return out;
}

export interface LocalAccountsProjection {
  accounts: FleetAccount[];
  problems: AccountProblem[];
  observedAt: string;
}

/**
 * Project local accounts and `ProjectedPlanLimits` for either the host owner (`grant === null`) or
 * one scoped App Grant.
 *
 * Security invariant: sessions and profiles are filtered strictly BEFORE calling `fleetAccounts()`
 * so foreign session names, session counts, emails and `costUsd` never enter aggregation.
 */
export function projectLocalAccounts(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  opts: { provider?: AccountProvider; now?: number } = {},
): LocalAccountsProjection {
  const now = opts.now ?? Date.now();
  const names = profileNames(m);
  const visibleSessions = filterVisibleAccountSessions(m, grant, names);

  const allViews = supplementConfiguredViews(
    m,
    profileViews(m, visibleSessions, { scan: true }),
  );
  const allowedViews = allViews.filter((view) => {
    if (opts.provider !== undefined && view.provider !== opts.provider) return false;
    if (grant === null) return true;
    return profileAllowedForGrant(
      m,
      grant,
      view.provider,
      names.name(view.provider, view.home),
    );
  });

  const bySession = viewsBySession(allowedViews, visibleSessions, m);
  const accountSessions: AccountSession[] = [];
  for (const session of visibleSessions) {
    if (opts.provider !== undefined && session.agent !== opts.provider) continue;
    const native = hasNativeRuntime(session) ? managedRuntimeView(m, session, now) : null;
    const profile = bySession.get(session.name);
    accountSessions.push({
      name: session.name,
      account: normalizeNativeAccount(
        native?.read.snapshot?.account ??
          native?.read.retained?.account ??
          profile?.account ??
          null,
      ),
      costUsd: native?.read.snapshot?.spend?.totalCostUsd ?? null,
      planLimits: freshestLimits(native?.read.snapshot?.planLimits, profile?.limits),
    });
  }

  const accountProfiles: AccountProfileInput[] = allowedViews.map((view) => ({
    machine: m.rcPrefix,
    view,
  }));
  const accounts = fleetAccounts(
    [{ machine: m.rcPrefix, sessions: accountSessions }],
    now,
    accountProfiles,
    m.planPrices,
  );
  return {
    accounts,
    problems: problemsOf(accountProfiles),
    observedAt: new Date(now).toISOString(),
  };
}

export function listLocalAccounts(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: AccountListInput,
): AccountListResult {
  const input = AccountListInputSchema.parse(rawInput);
  const projected = projectLocalAccounts(m, grant, {
    ...(input.provider === undefined ? {} : { provider: input.provider }),
  });
  return AccountListResultSchema.parse({
    version: VERSION,
    machine: m.rcPrefix,
    observedAt: projected.observedAt,
    accounts: projected.accounts,
    problems: projected.problems,
  });
}
