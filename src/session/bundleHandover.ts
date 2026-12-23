import {
  currentRuntimeBundleInfo,
  type RuntimeBundleInfo,
} from '../agent/launch/launchStamp.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { MachineConfig, Session } from '../types.ts';
import { promptInvocation } from '../util/env.ts';
import { log } from '../util/log.ts';
import {
  type EvaluateRuntimeBundleHandoverOptions,
  isSafeForRuntimeBundleHandover,
  loadSharedChatQueueState,
  type RuntimeBundleHandoverSkipReason,
  readHandoverAttempt,
  writeHandoverAttempt,
} from './handoverEligibility.ts';
import {
  type ProviderHandoverReadinessProbe,
  probeProviderHandoverReadiness,
} from './handoverReadiness.ts';
import { restartSession } from './lifecycle.ts';
import { loadSessions } from './registry.ts';

/** Continuous clean-idle quiet window before a stale native owner automatically hands over. */
const DEFAULT_RUNTIME_BUNDLE_HANDOVER_QUIET_MS = 4_000;

/** Daemon poll interval for clean-idle runtime-bundle handover. */
export const RUNTIME_BUNDLE_HANDOVER_INTERVAL_MS = 2_000;

export interface PreDeliveryHandoverOptions {
  readonly now?: number;
  readonly cli?: string;
  readonly bundleInfo?: RuntimeBundleInfo | null;
  readonly restart?: (m: MachineConfig, session: Session) => Promise<void>;
  readonly probeProviderReady?: ProviderHandoverReadinessProbe;
}

export interface RuntimeBundleHandoverCoordinatorOptions {
  readonly probeProviderReady?: ProviderHandoverReadinessProbe;
}

export interface RuntimeBundleHandoverPassOptions extends PreDeliveryHandoverOptions {
  readonly quietWindowMs?: number;
  readonly maxRestartsPerPass?: number;
}

export interface RuntimeBundleHandoverPassResult {
  readonly restarted: readonly string[];
  readonly failed: ReadonlyArray<{ readonly name: string; readonly error: string }>;
  readonly skipped: ReadonlyArray<{
    readonly name: string;
    readonly reason: RuntimeBundleHandoverSkipReason;
  }>;
}

export type PreDeliveryHandoverOutcome =
  | { readonly status: 'restarted'; readonly targetBundle: string }
  | { readonly status: 'skipped'; readonly reason: RuntimeBundleHandoverSkipReason }
  | { readonly status: 'failed'; readonly targetBundle: string; readonly error: string };

const sessionKey = (s: Session): string =>
  `${s.name}:${s.registrationGeneration ?? s.uuid}`;

/**
 * Stateful coordinator owned by the daemon that smoothly hands over stale native owners onto the
 * installed `stitchmux.js` bundle once they reach clean `idle`, bounded to at most one automatic
 * attempt per `(session, registrationGeneration, targetBundle)` to prevent crash loops.
 */
export class RuntimeBundleHandoverCoordinator {
  private readonly cleanIdleSince = new Map<string, number>();
  private readonly attemptedBundle = new Map<string, string>();
  private readonly unreachableLogged = new Map<string, string>();
  private readonly defaultProbeProviderReady: ProviderHandoverReadinessProbe;

  constructor(options: RuntimeBundleHandoverCoordinatorOptions = {}) {
    this.defaultProbeProviderReady =
      options.probeProviderReady ?? probeProviderHandoverReadiness;
  }

  private async isProviderReady(
    m: MachineConfig,
    s: Session,
    key: string,
    targetBundle: string,
    trigger: 'clean-idle' | 'pre-delivery',
    probe: ProviderHandoverReadinessProbe,
  ): Promise<boolean> {
    const ready = await probe(m, s).catch(() => false);
    if (ready) {
      this.unreachableLogged.delete(key);
      return true;
    }
    this.cleanIdleSince.delete(key);
    if (this.unreachableLogged.get(key) !== targetBundle) {
      this.unreachableLogged.set(key, targetBundle);
      log.warn({
        msg: 'runtime-bundle handover: provider unreachable; deferring restart without consuming attempt budget',
        name: s.name,
        agent: s.agent,
        targetBundle,
        trigger,
      });
    }
    return false;
  }

  private hasAttempted(
    m: MachineConfig,
    s: Session,
    key: string,
    targetBundle: string,
    generation: string,
  ): boolean {
    if (this.attemptedBundle.get(key) === targetBundle) return true;
    const persisted = readHandoverAttempt(m, s);
    if (
      persisted !== null &&
      persisted.targetBundle === targetBundle &&
      persisted.generation === generation
    ) {
      this.attemptedBundle.set(key, targetBundle);
      return true;
    }
    return false;
  }

  private async executeHandover(
    m: MachineConfig,
    s: Session,
    key: string,
    verdict: { readonly targetBundle: string; readonly generation: string },
    now: number,
    restart: (m: MachineConfig, session: Session) => Promise<void>,
    trigger: 'clean-idle' | 'pre-delivery',
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
    // Record the single attempt BEFORE calling `restart` so a failure or startup crash on the
    // new bundle can never trigger a crash loop across daemon ticks, delivery passes, or restarts.
    this.attemptedBundle.set(key, verdict.targetBundle);
    this.cleanIdleSince.delete(key);
    try {
      await writeHandoverAttempt(m, s, {
        targetBundle: verdict.targetBundle,
        generation: verdict.generation,
        attemptedAt: new Date(now).toISOString(),
      });
    } catch (error) {
      log.warn({
        msg: 'runtime-bundle handover: failed to persist attempt marker',
        name: s.name,
        targetBundle: verdict.targetBundle,
        trigger,
        err: String(error),
      });
    }

    try {
      await restart(m, s);
      log.info({
        msg: 'runtime-bundle handover: gracefully restarted clean-idle native session',
        name: s.name,
        targetBundle: verdict.targetBundle,
        trigger,
      });
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn({
        msg: 'runtime-bundle handover: restart failed; will not retry this bundle',
        name: s.name,
        targetBundle: verdict.targetBundle,
        trigger,
        err: message,
      });
      return { ok: false, error: message };
    }
  }

  private preDeliveryEvaluateOptions(
    options: PreDeliveryHandoverOptions,
    now: number,
  ): EvaluateRuntimeBundleHandoverOptions {
    return {
      now,
      ...(options.cli === undefined ? {} : { cli: options.cli }),
      ...(options.bundleInfo === undefined ? {} : { bundleInfo: options.bundleInfo }),
      allowPendingMessages: true,
    };
  }

  /** True only when a stale session is in clean `idle` with no active pickup and attempt budget left. */
  canHandoverBeforePendingDelivery(
    m: MachineConfig,
    s: Session,
    options: PreDeliveryHandoverOptions = {},
  ): boolean {
    const now = options.now ?? Date.now();
    const verdict = isSafeForRuntimeBundleHandover(
      m,
      s,
      this.preDeliveryEvaluateOptions(options, now),
    );
    return (
      verdict.eligible &&
      !this.hasAttempted(m, s, sessionKey(s), verdict.targetBundle, verdict.generation)
    );
  }

  /** Run one bounded clean-idle handover right before dispatching pending mail. Never throws. */
  async handoverBeforePendingDelivery(
    m: MachineConfig,
    s: Session,
    options: PreDeliveryHandoverOptions = {},
  ): Promise<PreDeliveryHandoverOutcome> {
    const now = options.now ?? Date.now();
    const key = sessionKey(s);
    const verdict = isSafeForRuntimeBundleHandover(
      m,
      s,
      this.preDeliveryEvaluateOptions(options, now),
    );
    if (!verdict.eligible) {
      this.cleanIdleSince.delete(key);
      return { status: 'skipped', reason: verdict.reason };
    }
    if (this.hasAttempted(m, s, key, verdict.targetBundle, verdict.generation)) {
      this.cleanIdleSince.delete(key);
      return { status: 'skipped', reason: 'already-attempted' };
    }
    const probe = options.probeProviderReady ?? this.defaultProbeProviderReady;
    if (
      !(await this.isProviderReady(
        m,
        s,
        key,
        verdict.targetBundle,
        'pre-delivery',
        probe,
      ))
    ) {
      return { status: 'skipped', reason: 'provider-unreachable' };
    }
    const restart = options.restart ?? restartSession;
    const result = await this.executeHandover(
      m,
      s,
      key,
      verdict,
      now,
      restart,
      'pre-delivery',
    );
    if (result.ok) {
      return { status: 'restarted', targetBundle: verdict.targetBundle };
    }
    return { status: 'failed', targetBundle: verdict.targetBundle, error: result.error };
  }

  async pass(
    m: MachineConfig,
    options: RuntimeBundleHandoverPassOptions = {},
  ): Promise<RuntimeBundleHandoverPassResult> {
    const bundleInfo =
      options.bundleInfo !== undefined ? options.bundleInfo : currentRuntimeBundleInfo();
    if (bundleInfo === null) {
      this.cleanIdleSince.clear();
      return { restarted: [], failed: [], skipped: [] };
    }

    const now = options.now ?? Date.now();
    const quietWindowMs =
      options.quietWindowMs ?? DEFAULT_RUNTIME_BUNDLE_HANDOVER_QUIET_MS;
    const maxRestartsPerPass = options.maxRestartsPerPass ?? 1;
    const restart = options.restart ?? restartSession;
    const cli = options.cli ?? promptInvocation();

    const sessions = loadSessions(m);
    const activeKeys = new Set<string>();
    const nativeCandidates: Session[] = [];
    for (const s of sessions) {
      const key = sessionKey(s);
      activeKeys.add(key);
      if (!s.archived && s.delegation === undefined && hasNativeRuntime(s)) {
        nativeCandidates.push(s);
      }
    }
    for (const key of this.cleanIdleSince.keys()) {
      if (!activeKeys.has(key)) this.cleanIdleSince.delete(key);
    }
    for (const key of this.attemptedBundle.keys()) {
      if (!activeKeys.has(key)) this.attemptedBundle.delete(key);
    }
    for (const key of this.unreachableLogged.keys()) {
      if (!activeKeys.has(key)) this.unreachableLogged.delete(key);
    }
    if (nativeCandidates.length === 0) {
      return { restarted: [], failed: [], skipped: [] };
    }

    const chat = loadSharedChatQueueState(m);
    const restarted: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    const skipped: Array<{ name: string; reason: RuntimeBundleHandoverSkipReason }> = [];

    for (const s of nativeCandidates) {
      const key = sessionKey(s);
      const verdict = isSafeForRuntimeBundleHandover(m, s, {
        now,
        cli,
        bundleInfo,
        chat,
      });
      if (!verdict.eligible) {
        this.cleanIdleSince.delete(key);
        skipped.push({ name: s.name, reason: verdict.reason });
        continue;
      }

      if (this.hasAttempted(m, s, key, verdict.targetBundle, verdict.generation)) {
        this.cleanIdleSince.delete(key);
        skipped.push({ name: s.name, reason: 'already-attempted' });
        continue;
      }

      const idleSince = this.cleanIdleSince.get(key);
      if (idleSince === undefined) {
        this.cleanIdleSince.set(key, now);
        skipped.push({ name: s.name, reason: 'waiting-quiet-window' });
        continue;
      }
      if (now - idleSince < quietWindowMs) {
        skipped.push({ name: s.name, reason: 'waiting-quiet-window' });
        continue;
      }

      if (restarted.length + failed.length >= maxRestartsPerPass) {
        skipped.push({ name: s.name, reason: 'deferred-pass-limit' });
        continue;
      }

      const probe = options.probeProviderReady ?? this.defaultProbeProviderReady;
      if (
        !(await this.isProviderReady(
          m,
          s,
          key,
          verdict.targetBundle,
          'clean-idle',
          probe,
        ))
      ) {
        skipped.push({ name: s.name, reason: 'provider-unreachable' });
        continue;
      }

      const result = await this.executeHandover(
        m,
        s,
        key,
        verdict,
        now,
        restart,
        'clean-idle',
      );
      if (result.ok) {
        restarted.push(s.name);
      } else {
        failed.push({ name: s.name, error: result.error });
      }
    }

    return { restarted, failed, skipped };
  }
}
