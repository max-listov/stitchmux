import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { antigravityAuthoritativeFileAccount } from '../../agent/antigravity/account.ts';
import { namedAntigravityProfiles } from '../../agent/antigravity/namedProfiles.ts';
import { profileAccount } from '../../agent/claude/account.ts';
import { namedClaudeProfiles } from '../../agent/claude/namedProfiles.ts';
import { claudeProfile } from '../../agent/claude/profileRoot.ts';
import { codexProfile } from '../../agent/codex/profileRoot.ts';
import {
  isAntigravityProfileBinding,
  isClaudeProfileBinding,
} from '../../config/antigravityProfileSchema.ts';
import {
  type AccountProfileInput,
  type AccountSession,
  fleetAccounts,
} from '../../fleet/accounts.ts';
import type { FleetAccount } from '../../fleet/fleetSchema.ts';
import { readQuotaRecord } from '../../quota/store.ts';
import {
  freshestLimits,
  type ProfileView,
  profileViews,
  viewsBySession,
} from '../../quota/view.ts';
import { hasNativeRuntime } from '../../runtime/modes.ts';
import { normalizeNativeAccount } from '../../runtime/projectionSchema.ts';
import { managedRuntimeView } from '../../runtime/view.ts';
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

export function canonicalAccountPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function claudeNamedDirMap(m: MachineConfig): Map<string, string> {
  const map = new Map<string, string>();
  try {
    for (const profile of namedClaudeProfiles(m)) {
      if (profile.configDir !== null)
        map.set(canonicalAccountPath(profile.configDir), profile.name);
    }
  } catch {
    for (const [name, configDir] of Object.entries(m.claudeProfiles ?? {})) {
      map.set(canonicalAccountPath(configDir), name);
    }
  }
  return map;
}

export function antigravityNamedDirMap(m: MachineConfig): Map<string, string> {
  const map = new Map<string, string>();
  for (const profile of namedAntigravityProfiles(m)) {
    if (profile.dataDir !== null) map.set(canonicalAccountPath(profile.dataDir), profile.name);
  }
  return map;
}

export function resolveProfileNameForHome(
  provider: AccountProvider,
  home: string | null,
  claudeMap: ReadonlyMap<string, string>,
  antigravityMap: ReadonlyMap<string, string>,
): string | null {
  if (home === null) return 'default';
  const canon = canonicalAccountPath(home);
  if (provider === 'claude') return claudeMap.get(canon) ?? null;
  if (provider === 'antigravity') return antigravityMap.get(canon) ?? null;
  return null;
}

export function sessionProfileName(
  m: MachineConfig,
  session: Session,
  claudeMap: ReadonlyMap<string, string>,
): string | null {
  if (session.agent === 'claude') {
    if (isClaudeProfileBinding(session.profile)) return session.profile.name;
    const dir = claudeProfile(session, m).configDir;
    return dir === null ? 'default' : (claudeMap.get(canonicalAccountPath(dir)) ?? null);
  }
  if (session.agent === 'antigravity') {
    return isAntigravityProfileBinding(session.profile) ? session.profile.name : 'default';
  }
  if (session.agent === 'codex') {
    const dir = codexProfile(session, {
      codexHome: undefined,
      codexSessionsDir: undefined,
    }).configDir;
    return dir === null ? 'default' : null;
  }
  return 'default';
}

export function filterVisibleAccountSessions(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  claudeMap: ReadonlyMap<string, string>,
): Session[] {
  return loadSessions(m).filter((session) => {
    if (session.archived) return false;
    if (grant === null) return true;
    if (!sessionVisibleToGrant(grant, session)) return false;
    return profileAllowedForGrant(grant, session.agent, sessionProfileName(m, session, claudeMap));
  });
}

function configuredProfileView(
  provider: 'claude' | 'antigravity',
  dir: string,
  current: ProfileView['account'],
): ProfileView | null {
  const key = `${provider}:${dir}`;
  const stored = readQuotaRecord(key);
  if (stored === null && current === null) return null;
  const identityChanged =
    stored !== null &&
    stored.label !== null &&
    current?.label !== undefined &&
    current.label !== null &&
    current.label !== stored.label;
  const record = identityChanged ? null : stored;
  return {
    key,
    provider,
    account:
      record !== null && record.label !== null
        ? {
            label: record.label,
            organization: null,
            subscription: null,
            provider: record.accountProvider,
          }
        : current,
    limits: record?.limits ?? null,
    error: record?.error ?? null,
    attemptedAt: record?.attemptedAt ?? null,
    home: dir,
    sessions: [],
    identityChanged,
    loginExpiresAt: record?.loginExpiresAt ?? null,
    signedOutAt: record?.signedOutAt ?? null,
  };
}

export function supplementConfiguredViews(
  m: MachineConfig,
  baseViews: ProfileView[],
): ProfileView[] {
  const out = [...baseViews];
  const seenClaude = new Set(
    baseViews
      .filter((v) => v.provider === 'claude' && v.home !== null)
      .map((v) => canonicalAccountPath(v.home as string)),
  );
  for (const configDir of Object.values(m.claudeProfiles ?? {})) {
    const canon = canonicalAccountPath(configDir);
    if (seenClaude.has(canon)) continue;
    const view = configuredProfileView(
      'claude',
      configDir,
      profileAccount(join(configDir, '.claude.json')),
    );
    if (view === null) continue;
    seenClaude.add(canon);
    out.push(view);
  }
  const seenAntigravity = new Set(
    baseViews
      .filter((v) => v.provider === 'antigravity' && v.home !== null)
      .map((v) => canonicalAccountPath(v.home as string)),
  );
  for (const entry of Object.values(m.antigravityProfiles ?? {})) {
    const canon = canonicalAccountPath(entry.dataDir);
    if (seenAntigravity.has(canon)) continue;
    const view = configuredProfileView(
      'antigravity',
      entry.dataDir,
      antigravityAuthoritativeFileAccount(entry.dataDir, { forceFileStorage: true }),
    );
    if (view === null) continue;
    seenAntigravity.add(canon);
    out.push(view);
  }
  return out;
}

function problemsOf(profiles: readonly AccountProfileInput[]): AccountProblem[] {
  const out: AccountProblem[] = [];
  for (const { machine, view } of profiles) {
    if (view.error === null && (view.account !== null || view.limits !== null)) continue;
    out.push({
      machine,
      profile: view.home ?? 'default',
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
  const claudeMap = claudeNamedDirMap(m);
  const antigravityMap = antigravityNamedDirMap(m);
  const visibleSessions = filterVisibleAccountSessions(m, grant, claudeMap);

  const allViews = supplementConfiguredViews(m, profileViews(m, visibleSessions, { scan: true }));
  const allowedViews = allViews.filter((view) => {
    if (opts.provider !== undefined && view.provider !== opts.provider) return false;
    if (grant === null) return true;
    const name = resolveProfileNameForHome(view.provider, view.home, claudeMap, antigravityMap);
    return profileAllowedForGrant(grant, view.provider, name);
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
