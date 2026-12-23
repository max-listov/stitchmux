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
import { loadLetters } from '../chat/hurry.ts';
import { chatTargetKey, managedPeer } from '../chat/identity.ts';
import { letterState } from '../chat/settlement.ts';
import { contextMutationPending } from '../context/store.ts';
import { readRuntimeInput } from '../runtime/input.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { managedRuntimeRoot, readManagedRuntimeStatus } from '../runtime/status.ts';
import { readPrivateJson } from '../runtime/store.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { promptInvocation } from '../util/env.ts';
import { readLifecycleBlockForSession } from './lifecycleBlocks.ts';
import { readSleepSafe, sleepRecordBlocksStart } from './sleep/store.ts';
import { readLaunchStamp, readWaiting } from './status.ts';

const HandoverAttemptSchema = z
  .object({
    targetBundle: z.string().min(1).max(128),
    generation: z.string().min(1).max(256),
    attemptedAt: z.iso.datetime(),
  })
  .strict();
export type HandoverAttempt = z.infer<typeof HandoverAttemptSchema>;

const handoverAttemptPath = (m: MachineConfig, s: Session): string =>
  join(managedRuntimeRoot(m, s), 'bundle-handover.json');

export function readHandoverAttempt(
  m: MachineConfig,
  s: Session,
): HandoverAttempt | null {
  return readPrivateJson(handoverAttemptPath(m, s), HandoverAttemptSchema, 4_096);
}

export async function writeHandoverAttempt(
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
  | 'deferred-pass-limit'
  | 'provider-unreachable';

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
  readonly ledger: ReturnType<typeof loadLetters>;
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

export function loadSharedChatQueueState(m: MachineConfig): SharedChatQueueState {
  return {
    ledger: loadLetters(m),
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
  if (!stale.reasons.includes('runtime-bundle'))
    return { eligible: false, reason: 'not-stale' };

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
    (snapshot.subagents ?? []).some(
      (sub) => sub.state === 'working' || sub.state === 'unknown',
    )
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
  if (contextMutationPending(m, s))
    return { eligible: false, reason: 'context-mutation' };
  if (readWaiting(s.name, now) !== null)
    return { eligible: false, reason: 'waiting-on-peer' };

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
    const cursors =
      options.chat !== undefined ? options.chat.cursors : loadCursorsSafe(m);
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
