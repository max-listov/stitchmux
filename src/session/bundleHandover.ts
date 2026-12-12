import { join } from 'node:path';
import { z } from 'zod';
import { checkAntigravitySleepChildren } from '../agent/antigravity/subagents.ts';
import {
  currentRuntimeBundleInfo,
  launchStaleReasons,
  type RuntimeBundleInfo,
} from '../agent/launch/launchStamp.ts';
import { type AckOutcome, loadAcks } from '../chat/ackLog.ts';
import { loadCursors } from '../chat/cursors.ts';
import { chatTargetKey, managedPeer } from '../chat/identity.ts';
import { loadLedger } from '../chat/ledger.ts';
import { letterState } from '../chat/settlement.ts';
import { contextMutationPending } from '../context/store.ts';
import { readRuntimeInput } from '../runtime/input.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { managedRuntimeRoot, readManagedRuntimeStatus } from '../runtime/status.ts';
import { readPrivateJson } from '../runtime/store.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { promptInvocation } from '../util/env.ts';
import { log } from '../util/log.ts';
import { restartSession } from './lifecycle.ts';
import { readLifecycleBlockForSession } from './lifecycleBlocks.ts';
import { loadSessions } from './registry.ts';
import { readSleepSafe, sleepRecordBlocksStart } from './sleep/store.ts';
import { readLaunchStamp, readWaiting } from './status.ts';

/** Continuous clean-idle quiet window before a stale native owner automatically hands over. */
export const DEFAULT_RUNTIME_BUNDLE_HANDOVER_QUIET_MS = 4_000;

/** Daemon poll interval for clean-idle runtime-bundle handover. */
export const RUNTIME_BUNDLE_HANDOVER_INTERVAL_MS = 2_000;

const HandoverAttemptSchema = z
  .object({
    targetBundle: z.string().min(1).max(128),
    generation: z.string().min(1).max(256),
    attemptedAt: z.iso.datetime(),
  })
  .strict();
type HandoverAttempt = z.infer<typeof HandoverAttemptSchema>;

const handoverAttemptPath = (m: MachineConfig, s: Session): string =>
  join(managedRuntimeRoot(m, s), 'bundle-handover.json');

export function readHandoverAttempt(m: MachineConfig, s: Session): HandoverAttempt | null {
  return readPrivateJson(handoverAttemptPath(m, s), HandoverAttemptSchema, 4_096);
}

async function writeHandoverAttempt(
  m: MachineConfig,
  s: Session,
  attempt: HandoverAttempt,
): Promise<void> {
  await atomicWrite(
    handoverAttemptPath(m, s),
    JSON.stringify(HandoverAttemptSchema.parse(attempt)),
    0o600,
  );
}

export type RuntimeBundleHandoverSkipReason =
  | 'archived'
  | 'delegated'
  | 'not-native'
  | 'no-bundle'
  | 'not-stale'
  | 'sleeping'
  | 'lifecycle-blocked'
  | 'runtime-unavailable'
  | 'not-idle'
  | 'active-turn'
  | 'pending-requests'
  | 'working-subagents'
  | 'active-background-tasks'
  | 'active-scheduled-waits'
  | 'context-mutation'
  | 'waiting-on-peer'
  | 'dispatch-pending'
  | 'pending-messages'
  | 'already-attempted'
  | 'waiting-quiet-window'
  | 'deferred-pass-limit';

export type RuntimeBundleHandoverVerdict =
  | {
      readonly eligible: true;
      readonly targetBundle: string;
      readonly generation: string;
    }
  | {
      readonly eligible: false;
      readonly reason: RuntimeBundleHandoverSkipReason;
    };

export interface SharedChatQueueState {
  readonly ledger: ReturnType<typeof loadLedger>;
  readonly acks: Map<string, AckOutcome>;
  readonly cursors: ReturnType<typeof loadCursors> | null;
}

export interface EvaluateRuntimeBundleHandoverOptions {
  readonly now?: number;
  readonly cli?: string;
  readonly bundleInfo?: RuntimeBundleInfo | null;
  readonly chat?: SharedChatQueueState;
  /**
   * When true, pending unread letters in the chat ledger do not block handover, while active
   * pickups (`cursors.pickups[recipientKey]`) and unsettled `input.json` dispatches still block
   * with `dispatch-pending`. Used right before dispatching pending mail on clean `idle`.
   */
  readonly allowPendingMessages?: boolean;
}

function loadCursorsSafe(m: MachineConfig): ReturnType<typeof loadCursors> | null {
  try {
    return loadCursors(m);
  } catch {
    return null;
  }
}

function loadSharedChatQueueState(m: MachineConfig): SharedChatQueueState {
  return {
    ledger: loadLedger(m),
    acks: loadAcks(m),
    cursors: loadCursorsSafe(m),
  };
}

function hasPendingLedgerMail(chat: SharedChatQueueState, recipientKey: string): boolean {
  if (chat.cursors === null) return true;
  for (let idx = 0; idx < chat.ledger.length; idx++) {
    const msg = chat.ledger[idx];
    if (!msg || chatTargetKey(msg.to) !== recipientKey) continue;
    const ack = chat.acks.get(msg.id);
    if (ack === 'cancelled' || ack === 'undeliverable' || ack === 'delivered') continue;
    if (letterState(msg, idx, chat.acks, chat.cursors) === 'pending') return true;
  }
  return false;
}

/**
 * Determine whether one session is in strict clean `idle` and stale on `'runtime-bundle'`, making
 * an automatic graceful restart onto the new installed bundle 100% safe without interrupting work.
 */
export function isSafeForRuntimeBundleHandover(
  m: MachineConfig,
  s: Session,
  options: EvaluateRuntimeBundleHandoverOptions = {},
): RuntimeBundleHandoverVerdict {
  if (s.archived) return { eligible: false, reason: 'archived' };
  if (s.delegation !== undefined) return { eligible: false, reason: 'delegated' };
  if (!hasNativeRuntime(s)) return { eligible: false, reason: 'not-native' };

  const bundleInfo =
    options.bundleInfo !== undefined ? options.bundleInfo : currentRuntimeBundleInfo();
  if (bundleInfo === null) return { eligible: false, reason: 'no-bundle' };

  const cli = options.cli ?? promptInvocation();
  const stale = launchStaleReasons(readLaunchStamp(s.name), s, m, cli, bundleInfo);
  if (!stale.reasons.includes('runtime-bundle')) return { eligible: false, reason: 'not-stale' };

  const sleep = readSleepSafe(m, s);
  if (sleepRecordBlocksStart(sleep) || sleep?.phase === 'sleeping') {
    return { eligible: false, reason: 'sleeping' };
  }
  if (readLifecycleBlockForSession(m, s) !== null) {
    return { eligible: false, reason: 'lifecycle-blocked' };
  }

  const now = options.now ?? Date.now();
  const read = readManagedRuntimeStatus(m, s, now);
  const snapshot = read.snapshot;
  if (read.status !== 'live' || snapshot === null || !snapshot.connected) {
    return { eligible: false, reason: 'runtime-unavailable' };
  }
  if (snapshot.state !== 'idle') return { eligible: false, reason: 'not-idle' };
  if (snapshot.turn !== null && snapshot.turn.status === 'inProgress') {
    return { eligible: false, reason: 'active-turn' };
  }
  if (snapshot.pendingRequests.length > 0) {
    return { eligible: false, reason: 'pending-requests' };
  }

  if (
    (snapshot.subagents ?? []).some((sub) => sub.state === 'working' || sub.state === 'unknown')
  ) {
    return { eligible: false, reason: 'working-subagents' };
  }
  if (s.agent === 'antigravity') {
    const agyChildren = checkAntigravitySleepChildren(m, s, snapshot.subagents);
    if (agyChildren.blocked) return { eligible: false, reason: 'working-subagents' };
  }

  if (
    (snapshot.backgroundTasks ?? []).some(
      (task) => task.state === 'running' || task.state === 'unknown',
    )
  ) {
    return { eligible: false, reason: 'active-background-tasks' };
  }
  if ((snapshot.scheduledWaits ?? []).some((wait) => wait.state === 'waiting')) {
    return { eligible: false, reason: 'active-scheduled-waits' };
  }
  if (contextMutationPending(m, s)) return { eligible: false, reason: 'context-mutation' };
  if (readWaiting(s.name, now) !== null) return { eligible: false, reason: 'waiting-on-peer' };

  try {
    const input = readRuntimeInput(m, s);
    if (input !== null && input.phase !== 'accepted') {
      return { eligible: false, reason: 'dispatch-pending' };
    }
  } catch {
    return { eligible: false, reason: 'dispatch-pending' };
  }

  const recipientKey = chatTargetKey(managedPeer(m.rcPrefix, s));
  if (options.allowPendingMessages === true) {
    // Fail-closed on unreadable cursors or any still-armed pickup even when pre-delivery handover
    // is allowed to precede pending ledger mail.
    const cursors = options.chat !== undefined ? options.chat.cursors : loadCursorsSafe(m);
    if (cursors === null || cursors.pickups[recipientKey] !== undefined) {
      return { eligible: false, reason: 'dispatch-pending' };
    }
  } else {
    const chat = options.chat ?? loadSharedChatQueueState(m);
    if (chat.cursors === null || chat.cursors.pickups[recipientKey] !== undefined) {
      return { eligible: false, reason: 'dispatch-pending' };
    }
    if (hasPendingLedgerMail(chat, recipientKey)) {
      return { eligible: false, reason: 'pending-messages' };
    }
  }

  return {
    eligible: true,
    targetBundle: bundleInfo.digest,
    generation: s.registrationGeneration ?? s.uuid,
  };
}

export interface PreDeliveryHandoverOptions {
  readonly now?: number;
  readonly cli?: string;
  readonly bundleInfo?: RuntimeBundleInfo | null;
  readonly restart?: (m: MachineConfig, session: Session) => Promise<void>;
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

const sessionKey = (s: Session): string => `${s.name}:${s.registrationGeneration ?? s.uuid}`;

/**
 * Stateful coordinator owned by the daemon that smoothly hands over stale native owners onto the
 * installed `stitchmux.js` bundle once they reach clean `idle`, bounded to at most one automatic
 * attempt per `(session, registrationGeneration, targetBundle)` to prevent crash loops.
 */
export class RuntimeBundleHandoverCoordinator {
  private readonly cleanIdleSince = new Map<string, number>();
  private readonly attemptedBundle = new Map<string, string>();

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
    const restart = options.restart ?? restartSession;
    const result = await this.executeHandover(m, s, key, verdict, now, restart, 'pre-delivery');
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
    const quietWindowMs = options.quietWindowMs ?? DEFAULT_RUNTIME_BUNDLE_HANDOVER_QUIET_MS;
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
    if (nativeCandidates.length === 0) {
      return { restarted: [], failed: [], skipped: [] };
    }

    const chat = loadSharedChatQueueState(m);
    const restarted: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    const skipped: Array<{ name: string; reason: RuntimeBundleHandoverSkipReason }> = [];

    for (const s of nativeCandidates) {
      const key = sessionKey(s);
      const verdict = isSafeForRuntimeBundleHandover(m, s, { now, cli, bundleInfo, chat });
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

      const result = await this.executeHandover(m, s, key, verdict, now, restart, 'clean-idle');
      if (result.ok) {
        restarted.push(s.name);
      } else {
        failed.push({ name: s.name, error: result.error });
      }
    }

    return { restarted, failed, skipped };
  }
}
