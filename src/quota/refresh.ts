import { STATE_DIR } from '../config/paths.ts';
import { planWindowExpired } from '../runtime/planLimits.ts';
import type { PlanLimits } from '../runtime/planLimitsSchema.ts';
import type { MachineConfig, Session } from '../types.ts';
import { withLock } from '../util/lock.ts';
import { log } from '../util/log.ts';
import { discoverTargets, type QuotaTarget } from './discover.ts';
import { loginTouchedAt } from './loginFiles.ts';
import { probe } from './probe.ts';
import type { ProbeOutcome } from './probeEnv.ts';
import { type QuotaRecord, readQuotaRecord, writeQuotaRecord } from './store.ts';
import { profileViews } from './view.ts';

/**
 * Keep every profile's quota current on a predictable schedule without letting passive status-line
 * renders suppress periodic vendor probes.
 *
 * Freshness is evaluated strictly against the profile's own stored probe record (`record?.limits`),
 * never against merged `view.limits`: App Grant callers with restricted session visibility and
 * per-model windows (such as `model_scoped:*`) depend on the probe record staying fresh. A measured
 * window that has since reset brings the next probe forward, failures back off exponentially, and
 * a lock per profile ensures concurrent callers never ask the same vendor twice.
 */

const MINUTE = 60_000;
/** A probe takes up to 90 s; a second asker waits for it rather than asking the same program twice. */
const PROBE_LOCK_WAIT_MS = 120_000;

/** First retry after a failed attempt; doubled for each further failure up to the ceiling. */
const BACKOFF_FIRST_MS = 5 * MINUTE;
const BACKOFF_MAX_MS = 60 * MINUTE;

export type QuotaProbeSkipReason = 'off' | 'fresh' | 'backing-off';

/** A failed profile whose login was written after its last attempt is asked again at once: that is
 *  someone signing in, and an hour of back-off earned while signed out must not hide it. */
export function loginTouchedSince(
  record: QuotaRecord | null,
  touchedAt: number | null,
): boolean {
  if (record === null || record.failures === 0 || touchedAt === null) return false;
  return touchedAt > Date.parse(record.attemptedAt);
}

export type RefreshOutcome =
  | { key: string; action: 'probed'; ok: true }
  | { key: string; action: 'probed'; ok: false; error: string }
  | { key: string; action: 'skipped'; why: QuotaProbeSkipReason };

export function backoffMs(failures: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, failures - 1));
}

/** Whether a measurement is too old to stand, or describes a window that has since ended. */
export function measurementDue(
  limits: PlanLimits | null,
  now: number,
  refreshMs: number,
): boolean {
  if (limits === null) return true;
  const age = now - Date.parse(limits.observedAt);
  if (age >= refreshMs) return true;
  // An answer that carries no windows (billed by the token, a runtime that publishes none) cannot
  // go stale by a reset; it is asked again by age like any other, not every pass.
  return (
    limits.answer === 'known' &&
    age >= MINUTE &&
    limits.windows.some((window) => planWindowExpired(window, now))
  );
}

/**
 * Decide whether a non-forced probe should skip this profile.
 *
 * Shared by the daemon `refreshQuota` pass and the control `account.probe` handler so both enforce
 * identical backoff, identity-change, and probe-freshness rules.
 */
export function quotaProbeSkipReason(input: {
  force: boolean;
  probeMode: MachineConfig['quota']['probe'];
  identityChanged: boolean;
  /** When the profile's login files were last written (`loginTouchedAt`); null when not known. */
  loginTouchedAt?: number | null;
  record: QuotaRecord | null;
  now: number;
  refreshMs: number;
}): QuotaProbeSkipReason | null {
  if (input.force) return null;
  if (input.probeMode === 'off') return 'off';
  // A profile that now holds a different login than its record was taken for is asked at once:
  // neither a back-off earned by the previous account nor an older record settles it.
  if (input.identityChanged) return null;
  if (loginTouchedSince(input.record, input.loginTouchedAt ?? null)) return null;
  if (input.record !== null && input.record.failures > 0) {
    if (
      input.now - Date.parse(input.record.attemptedAt) <
      backoffMs(input.record.failures)
    ) {
      return 'backing-off';
    }
  }
  if (!measurementDue(input.record?.limits ?? null, input.now, input.refreshMs))
    return 'fresh';
  return null;
}

export function nextQuotaRecord(
  target: QuotaTarget,
  previous: QuotaRecord | null,
  outcome: ProbeOutcome,
  now: number,
): QuotaRecord {
  const attemptedAt = new Date(now).toISOString();
  if (outcome.ok)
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
      loginExpiresAt: outcome.loginExpiresAt ?? null,
      signedOutAt: null,
    };
  // The last good answer stays, with its own age; only the reason it was not refreshed is new.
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
    loginExpiresAt: previous?.loginExpiresAt ?? null,
    // The episode starts at its first "signed out" answer and survives a timeout in between; an
    // answer that is not about the login says nothing new about it.
    signedOutAt:
      outcome.signedOut === true
        ? (previous?.signedOutAt ?? attemptedAt)
        : (previous?.signedOutAt ?? null),
  };
}

export async function refreshQuota(
  m: MachineConfig,
  sessions: readonly Session[],
  opts: {
    force?: boolean;
    now?: number;
    ask?: typeof probe;
    signal?: AbortSignal;
    /** Also look in the home folder for profiles no session names. On by default. */
    scan?: boolean;
  } = {},
): Promise<RefreshOutcome[]> {
  const ask = opts.ask ?? probe;
  const refreshMs = m.quota.refreshMinutes * MINUTE;
  const scan = opts.scan ?? true;
  const views = new Map(
    profileViews(m, sessions, { scan }).map((view) => [view.key, view]),
  );
  const out: RefreshOutcome[] = [];
  for (const target of discoverTargets(m, sessions, { scan })) {
    opts.signal?.throwIfAborted();
    const now = opts.now ?? Date.now();
    const record = readQuotaRecord(target.key);
    const view = views.get(target.key);
    const identityChanged = view?.identityChanged ?? false;
    const touchedAt = loginTouchedAt(m, target);
    const skip = quotaProbeSkipReason({
      force: opts.force === true,
      probeMode: m.quota.probe,
      identityChanged,
      loginTouchedAt: touchedAt,
      record,
      now,
      refreshMs,
    });
    if (skip !== null) {
      out.push({ key: target.key, action: 'skipped', why: skip });
      continue;
    }
    const run = async (): Promise<RefreshOutcome> => {
      // Another process (the daemon, a `stitchmux accounts --refresh`) may have asked while this one
      // waited for the lock; its answer is read before deciding to ask again.
      const current = readQuotaRecord(target.key);
      if (
        opts.force !== true &&
        current !== null &&
        current.attemptedAt !== record?.attemptedAt &&
        !identityChanged &&
        !loginTouchedSince(current, touchedAt)
      )
        return { key: target.key, action: 'skipped', why: 'fresh' };
      const outcome = await ask(m, target, opts.signal);
      await writeQuotaRecord(nextQuotaRecord(target, current, outcome, Date.now()));
      if (outcome.ok) return { key: target.key, action: 'probed', ok: true };
      log.warn({ msg: 'quota probe failed', profile: target.key, error: outcome.error });
      return { key: target.key, action: 'probed', ok: false, error: outcome.error };
    };
    out.push(
      await withLock(
        `${STATE_DIR}/quota/${target.key.replace(/[^\w.-]/g, '_')}.lock`,
        run,
        'quota probe',
        PROBE_LOCK_WAIT_MS,
        opts.signal,
      ),
    );
  }
  return out;
}
