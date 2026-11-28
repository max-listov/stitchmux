import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityCanProbeUsage } from '../../agent/antigravity/account.ts';
import { antigravityBin, antigravityDataDir } from '../../agent/antigravity/preflight.ts';
import { STATE_DIR } from '../../config/paths.ts';
import { discoverTargets, type QuotaTarget } from '../../quota/discover.ts';
import { type ProbeOutcome, probe } from '../../quota/probe.ts';
import { backoffMs, measurementDue } from '../../quota/refresh.ts';
import { type QuotaRecord, readQuotaRecord, writeQuotaRecord } from '../../quota/store.ts';
import { profileViews } from '../../quota/view.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { withLock } from '../../util/lock.ts';
import { log } from '../../util/log.ts';
import { VERSION } from '../../util/version.ts';
import { profileAllowedForGrant } from '../grants/policy.ts';
import type { AppGrantRecord } from '../grants/schema.ts';
import { refusals } from '../schema/refusals.ts';
import {
  antigravityNamedDirMap,
  canonicalAccountPath,
  claudeNamedDirMap,
  filterVisibleAccountSessions,
  projectLocalAccounts,
  resolveProfileNameForHome,
  supplementConfiguredViews,
} from './accounts.ts';
import {
  type AccountProbeInput,
  AccountProbeInputSchema,
  type AccountProbeOutcome,
  type AccountProbeResult,
  AccountProbeResultSchema,
  type AccountProvider,
} from './schema.ts';

const MINUTE = 60_000;
const PROBE_LOCK_WAIT_MS = 120_000;

function collectProbeTargets(m: MachineConfig, visibleSessions: readonly Session[]): QuotaTarget[] {
  const targets = discoverTargets(m, visibleSessions, { scan: true });
  const byKey = new Map(targets.map((t) => [t.key, t]));
  const seenClaude = new Set(
    targets
      .filter((t) => t.provider === 'claude' && t.home !== null)
      .map((t) => canonicalAccountPath(t.home as string)),
  );
  for (const configDir of Object.values(m.claudeProfiles ?? {})) {
    const canon = canonicalAccountPath(configDir);
    if (seenClaude.has(canon)) continue;
    const key = `claude:${configDir}`;
    if (!byKey.has(key)) {
      byKey.set(key, { provider: 'claude', key, home: configDir, envFile: null, sessions: [] });
    }
  }
  const seenAntigravity = new Set(
    targets
      .filter((t) => t.provider === 'antigravity' && t.home !== null)
      .map((t) => canonicalAccountPath(t.home as string)),
  );
  for (const entry of Object.values(m.antigravityProfiles ?? {})) {
    const canon = canonicalAccountPath(entry.dataDir);
    if (seenAntigravity.has(canon)) continue;
    const key = `antigravity:${entry.dataDir}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        provider: 'antigravity',
        key,
        home: entry.dataDir,
        envFile: null,
        sessions: [],
      });
    }
  }
  return [...byKey.values()];
}

function nextRecord(
  target: QuotaTarget,
  previous: QuotaRecord | null,
  outcome: ProbeOutcome,
  now: number,
): QuotaRecord {
  const attemptedAt = new Date(now).toISOString();
  if (outcome.ok) {
    return {
      key: target.key,
      provider: target.provider,
      label: outcome.label,
      plan: outcome.plan,
      accountProvider: outcome.provider,
      limits: outcome.limits,
      error: null,
      attemptedAt,
      failures: 0,
    };
  }
  return {
    key: target.key,
    provider: target.provider,
    label: previous?.label ?? null,
    plan: previous?.plan ?? null,
    accountProvider: previous?.accountProvider ?? null,
    limits: previous?.limits ?? null,
    error: outcome.error,
    attemptedAt,
    failures: (previous?.failures ?? 0) + 1,
  };
}

/**
 * Fail-closed non-invasive pre-check before running any provider usage probe.
 * Guarantees `account.probe` never launches interactive OAuth or browser login flows.
 */
async function checkProbePrecondition(
  m: MachineConfig,
  target: QuotaTarget,
): Promise<{ ok: true } | { ok: false; why: 'auth-unavailable' | 'unconfigured' }> {
  if (target.provider === 'antigravity') {
    if (antigravityBin(m) === undefined) return { ok: false, why: 'unconfigured' };
    const dataDir = target.home ?? antigravityDataDir(m);
    const gate = await antigravityCanProbeUsage(dataDir, {
      forceFileStorage: target.home !== null,
    });
    return gate.ok ? { ok: true } : { ok: false, why: 'auth-unavailable' };
  }
  if (target.provider === 'claude') {
    if (!m.claudeBin || !existsSync(m.claudeBin)) return { ok: false, why: 'unconfigured' };
    if (target.home !== null && !existsSync(target.home)) {
      return { ok: false, why: 'auth-unavailable' };
    }
    return { ok: true };
  }
  if (!m.codexBin || !existsSync(m.codexBin)) return { ok: false, why: 'unconfigured' };
  const codexDir = target.home ?? m.codexHome ?? join(HOME, '.codex');
  if (!existsSync(join(codexDir, 'auth.json'))) return { ok: false, why: 'auth-unavailable' };
  return { ok: true };
}

export interface AccountProbeOptions {
  ask?: typeof probe | undefined;
  signal?: AbortSignal | undefined;
  onRefreshed?: (() => void) | undefined;
}

/**
 * Non-invasive, fail-closed quota probe scoped to the caller's allowed profiles.
 * Updates quota records and pushes a refresh to `AccountPublisher`.
 */
export async function probeLocalAccounts(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: AccountProbeInput,
  opts: AccountProbeOptions = {},
): Promise<AccountProbeResult> {
  const input = AccountProbeInputSchema.parse(rawInput);
  if (grant !== null && input.profile !== undefined) {
    const providersToCheck: AccountProvider[] =
      input.provider !== undefined ? [input.provider] : ['claude', 'codex', 'antigravity'];
    const anyAllowed = providersToCheck.some((p) =>
      profileAllowedForGrant(grant, p, input.profile),
    );
    if (!anyAllowed) {
      throw refusals.errors.FORBIDDEN({
        message: `App grant does not allow probing profile ${input.profile}`,
      });
    }
  }

  const claudeMap = claudeNamedDirMap(m);
  const antigravityMap = antigravityNamedDirMap(m);
  const visibleSessions = filterVisibleAccountSessions(m, grant, claudeMap);
  const ask = opts.ask ?? probe;
  const refreshMs = (m.quota?.refreshMinutes ?? 15) * MINUTE;
  const probeMode = m.quota?.probe ?? 'auto';
  const views = new Map(
    supplementConfiguredViews(m, profileViews(m, visibleSessions, { scan: true })).map((v) => [
      v.key,
      v,
    ]),
  );

  const candidates = collectProbeTargets(m, visibleSessions).filter((target) => {
    if (input.provider !== undefined && target.provider !== input.provider) return false;
    const profileName = resolveProfileNameForHome(
      target.provider,
      target.home,
      claudeMap,
      antigravityMap,
    );
    if (grant !== null && !profileAllowedForGrant(grant, target.provider, profileName))
      return false;
    if (input.profile !== undefined && profileName !== input.profile) return false;
    return true;
  });

  const outcomes: AccountProbeOutcome[] = [];
  mkdirSync(`${STATE_DIR}/quota`, { recursive: true });

  for (const target of candidates) {
    opts.signal?.throwIfAborted();
    const profileLabel =
      resolveProfileNameForHome(target.provider, target.home, claudeMap, antigravityMap) ??
      target.home ??
      'default';
    const precondition = await checkProbePrecondition(m, target);
    if (!precondition.ok) {
      outcomes.push({
        key: target.key,
        provider: target.provider,
        profile: profileLabel,
        action: 'skipped',
        why: precondition.why,
      });
      continue;
    }

    const now = Date.now();
    if (!input.force && probeMode === 'off') {
      outcomes.push({
        key: target.key,
        provider: target.provider,
        profile: profileLabel,
        action: 'skipped',
        why: 'off',
      });
      continue;
    }
    const record = readQuotaRecord(target.key);
    const view = views.get(target.key);
    const identityChanged = view?.identityChanged ?? false;
    if (!input.force && !identityChanged && record !== null && record.failures > 0) {
      if (now - Date.parse(record.attemptedAt) < backoffMs(record.failures)) {
        outcomes.push({
          key: target.key,
          provider: target.provider,
          profile: profileLabel,
          action: 'skipped',
          why: 'backing-off',
        });
        continue;
      }
    }
    if (!input.force && !identityChanged && !measurementDue(view?.limits ?? null, now, refreshMs)) {
      outcomes.push({
        key: target.key,
        provider: target.provider,
        profile: profileLabel,
        action: 'skipped',
        why: 'fresh',
      });
      continue;
    }

    const runTarget = async (): Promise<AccountProbeOutcome> => {
      const current = readQuotaRecord(target.key);
      if (
        !input.force &&
        current !== null &&
        current.attemptedAt !== record?.attemptedAt &&
        !identityChanged
      ) {
        return {
          key: target.key,
          provider: target.provider,
          profile: profileLabel,
          action: 'skipped',
          why: 'fresh',
        };
      }
      const outcome = await ask(m, target, opts.signal);
      await writeQuotaRecord(nextRecord(target, current, outcome, Date.now()));
      if (outcome.ok) {
        return {
          key: target.key,
          provider: target.provider,
          profile: profileLabel,
          action: 'probed',
          ok: true,
        };
      }
      log.warn({ msg: 'account probe failed', profile: target.key, error: outcome.error });
      return {
        key: target.key,
        provider: target.provider,
        profile: profileLabel,
        action: 'probed',
        ok: false,
        error: outcome.error,
      };
    };

    outcomes.push(
      await withLock(
        `${STATE_DIR}/quota/${target.key.replace(/[^\w.-]/g, '_')}.lock`,
        runTarget,
        'account probe',
        PROBE_LOCK_WAIT_MS,
        opts.signal,
      ),
    );
  }

  opts.onRefreshed?.();
  const projected = projectLocalAccounts(m, grant, {
    ...(input.provider === undefined ? {} : { provider: input.provider }),
  });
  return AccountProbeResultSchema.parse({
    version: VERSION,
    machine: m.rcPrefix,
    observedAt: projected.observedAt,
    outcomes,
    accounts: projected.accounts,
    problems: projected.problems,
  });
}
