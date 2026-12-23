import type { z } from 'zod';
import { loadAcks } from '../chat/ackLog.ts';
import { loadCursors } from '../chat/cursors.ts';
import { breaksIn, loadHurried, withHurried } from '../chat/hurry.ts';
import { chatTargetKey, principalLabel } from '../chat/identity.ts';
import { loadLedger } from '../chat/ledger.ts';
import { isConditional, isDue, letterState } from '../chat/settlement.ts';
import { readRuntimeInput } from '../runtime/input.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { ChatMessage, ChatPrincipal, MachineConfig } from '../types.ts';
import { canCancelControlMessage } from './messageCancel.ts';
import { canHurryLetter } from './messageNow.ts';
import type { ControlTargetSchema } from './schema/core.ts';
import {
  type ControlMessagePendingItem,
  type ControlMessagePendingResult,
  ControlMessagePendingResultSchema,
} from './schema/message.ts';
import { controlTarget } from './target.ts';

interface PendingCandidate {
  readonly idx: number;
  readonly msg: ChatMessage;
  readonly bucket: 0 | 1 | 2 | 3;
  readonly dueAtMs: number;
}

/**
 * Read all undelivered and uncancelled pending messages queued for one managed session in planned
 * delivery order:
 * 0. Active unadmitted native `intent` pickup (queued in mailbox, not yet dispatching).
 * 1. Immediate (`defer: false`, `notBefore: null`) letters in ledger order (Track A).
 * 2. Due conditional (`defer: true` or `notBefore <= now`) letters in ledger order (Track B).
 * 3. Future scheduled (`notBefore > now`) letters ordered by `notBefore` ascending.
 */
export function readControlPendingMessages(
  m: MachineConfig,
  input: z.output<typeof ControlTargetSchema>,
  principal: ChatPrincipal,
  now = Date.now(),
): ControlMessagePendingResult {
  const session = controlTarget(m, input.target);
  const recipientKey = chatTargetKey(input.target);
  const hurried = loadHurried(m);
  const ledger = withHurried(loadLedger(m), hurried);
  const acks = loadAcks(m);
  const cursors = loadCursors(m);
  const pickup = cursors.pickups[recipientKey];
  const nativeRuntime = hasNativeRuntime(session);

  let mailbox: ReturnType<typeof readRuntimeInput> | 'unreadable' = null;
  if (nativeRuntime) {
    try {
      mailbox = readRuntimeInput(m, session);
    } catch {
      mailbox = 'unreadable';
    }
  }

  const candidates: PendingCandidate[] = [];
  for (let idx = 0; idx < ledger.length; idx++) {
    const msg = ledger[idx];
    if (!msg || chatTargetKey(msg.to) !== recipientKey) continue;

    const ack = acks.get(msg.id);
    if (ack === 'cancelled' || ack === 'undeliverable' || ack === 'delivered') continue;

    const isActivePickup = pickup?.messageId === msg.id;
    if (isActivePickup) {
      const unadmittedNativeIntent =
        nativeRuntime &&
        pickup.native?.phase === 'intent' &&
        mailbox !== 'unreadable' &&
        (mailbox === null || mailbox.messageId !== msg.id || mailbox.phase === 'queued');
      if (!unadmittedNativeIntent) continue;
      candidates.push({ idx, msg, bucket: 0, dueAtMs: 0 });
      continue;
    }

    if (letterState(msg, idx, acks, cursors) !== 'pending') continue;

    if (!isConditional(msg)) {
      candidates.push({ idx, msg, bucket: 1, dueAtMs: 0 });
    } else if (isDue(msg, now)) {
      candidates.push({ idx, msg, bucket: 2, dueAtMs: 0 });
    } else {
      const parsedDue = msg.notBefore === null ? 0 : Date.parse(msg.notBefore);
      candidates.push({
        idx,
        msg,
        bucket: 3,
        dueAtMs: Number.isFinite(parsedDue) ? parsedDue : 0,
      });
    }
  }

  candidates.sort((left, right) => {
    if (left.bucket !== right.bucket) return left.bucket - right.bucket;
    if (left.bucket === 3 && left.dueAtMs !== right.dueAtMs)
      return left.dueAtMs - right.dueAtMs;
    return left.idx - right.idx;
  });

  const items: ControlMessagePendingItem[] = candidates.map(({ msg }) => ({
    messageId: msg.id,
    ts: msg.ts,
    from: principalLabel(msg.from),
    body: msg.body,
    defer: msg.defer,
    task: msg.task,
    notBefore: msg.notBefore,
    cancellable: canCancelControlMessage(m, msg, principal, session),
    hurryable: !breaksIn(msg, hurried) && canHurryLetter(m, msg, principal, session),
  }));

  return ControlMessagePendingResultSchema.parse({ items });
}
