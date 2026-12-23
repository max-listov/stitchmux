import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityCanProbeUsage } from '../../agent/antigravity/account.ts';
import { antigravityBin, antigravityDataDir } from '../../agent/antigravity/preflight.ts';
import {
  claudeProfileEntries,
  keptProfileName,
} from '../../config/claudeProfileSchema.ts';
import { STATE_DIR } from '../../config/paths.ts';
import { discoverTargets, type QuotaTarget } from '../../quota/discover.ts';
import { loginTouchedAt } from '../../quota/loginFiles.ts';
import { probe } from '../../quota/probe.ts';
import {
  loginTouchedSince,
  nextQuotaRecord,
  quotaProbeSkipReason,
} from '../../quota/refresh.ts';
import { readQuotaRecord, writeQuotaRecord } from '../../quota/store.ts';
import { profileViews } from '../../quota/view.ts';
import { canonicalAccountPath, profileNames } from '../../session/profileName.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { withLock } from '../../util/lock.ts';
import { log } from '../../util/log.ts';
import { VERSION } from '../../util/version.ts';
import { profileAllowedForGrant } from '../grants/policy.ts';
import type { AppGrantRecord } from '../grants/schema.ts';
import { refusals } from '../schema/refusals.ts';
import {
  configuredTarget,
  filterVisibleAccountSessions,
  projectLocalAccounts,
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

function collectProbeTargets(
  m: MachineConfig,
  visibleSessions: readonly Session[],
): QuotaTarget[] {
  const targets = discoverTargets(m, visibleSessions, { scan: true });
  const byKey = new Map(targets.map((t) => [t.key, t]));
  const seenClaude = new Set(
    targets.flatMap(({ provider, home }) =>
      provider === 'claude' && home !== null ? [canonicalAccountPath(home)] : [],
    ),
  );
  for (const { directory } of claudeProfileEntries(m)) {
    if (directory === null || seenClaude.has(canonicalAccountPath(directory))) continue;
    const target = configuredTarget('claude', directory);
    if (!byKey.has(target.key)) byKey.set(target.key, target);
  }
  const seenAntigravity = new Set(
    targets.flatMap(({ provider, home }) =>
      provider === 'antigravity' && home !== null ? [canonicalAccountPath(home)] : [],
    ),
  );
  for (const { dataDir } of Object.values(m.antigravityProfiles ?? {})) {
    if (seenAntigravity.has(canonicalAccountPath(dataDir))) continue;
    const target = configuredTarget('antigravity', dataDir);
    if (!byKey.has(target.key)) byKey.set(target.key, target);
  }
  return [...byKey.values()];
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
    if (!m.claudeBin || !existsSync(m.claudeBin))
      return { ok: false, why: 'unconfigured' };
    if (target.home !== null && !existsSync(target.home)) {
      return { ok: false, why: 'auth-unavailable' };
    }
    return { ok: true };
  }
  if (!m.codexBin || !existsSync(m.codexBin)) return { ok: false, why: 'unconfigured' };
  const codexDir = target.home ?? m.codexHome ?? join(HOME, '.codex');
  if (!existsSync(join(codexDir, 'auth.json')))
    return { ok: false, why: 'auth-unavailable' };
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
      input.provider !== undefined
        ? [input.provider]
        : ['claude', 'codex', 'antigravity'];
    const anyAllowed = providersToCheck.some((p) =>
      profileAllowedForGrant(m, grant, p, input.profile),
    );
    if (!anyAllowed) {
      throw refusals.errors.FORBIDDEN({
        message: `App grant does not allow probing profile ${input.profile}`,
      });
    }
  }

  const names = profileNames(m);
  const visibleSessions = filterVisibleAccountSessions(m, grant, names);
  const ask = opts.ask ?? probe;
  const refreshMs = (m.quota?.refreshMinutes ?? 15) * MINUTE;
  const probeMode = m.quota?.probe ?? 'auto';
  const views = new Map(
    supplementConfiguredViews(m, profileViews(m, visibleSessions, { scan: true })).map(
      (v) => [v.key, v],
    ),
  );

  const candidates = collectProbeTargets(m, visibleSessions).filter((target) => {
    if (input.provider !== undefined && target.provider !== input.provider) return false;
    const name = names.name(target.provider, target.home);
    if (grant !== null && !profileAllowedForGrant(m, grant, target.provider, name))
      return false;
    if (input.profile === undefined) return true;
    return (
      name !== null &&
      keptProfileName(m, target.provider, name) ===
        keptProfileName(m, target.provider, input.profile)
    );
  });

  const outcomes: AccountProbeOutcome[] = [];
  mkdirSync(`${STATE_DIR}/quota`, { recursive: true });

  for (const target of candidates) {
    opts.signal?.throwIfAborted();
    const profileLabel =
      names.name(target.provider, target.home) ?? target.home ?? 'default';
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
    const record = readQuotaRecord(target.key);
    const view = views.get(target.key);
    const identityChanged = view?.identityChanged ?? false;
    const touchedAt = loginTouchedAt(m, target);
    const skip = quotaProbeSkipReason({
      force: input.force,
      probeMode,
      identityChanged,
      loginTouchedAt: touchedAt,
      record,
      now,
      refreshMs,
    });
    if (skip !== null) {
      outcomes.push({
        key: target.key,
        provider: target.provider,
        profile: profileLabel,
        action: 'skipped',
        why: skip,
      });
      continue;
    }

    const runTarget = async (): Promise<AccountProbeOutcome> => {
      const current = readQuotaRecord(target.key);
      if (
        !input.force &&
        current !== null &&
        current.attemptedAt !== record?.attemptedAt &&
        !identityChanged &&
        !loginTouchedSince(current, touchedAt)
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
      await writeQuotaRecord(nextQuotaRecord(target, current, outcome, Date.now()));
      if (outcome.ok) {
        return {
          key: target.key,
          provider: target.provider,
          profile: profileLabel,
          action: 'probed',
          ok: true,
        };
      }
      log.warn({
        msg: 'account probe failed',
        profile: target.key,
        error: outcome.error,
      });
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
