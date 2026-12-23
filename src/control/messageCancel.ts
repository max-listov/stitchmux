import type { z } from 'zod';
import { appendAck, loadAcks } from '../chat/ackLog.ts';
import { loadCursors, saveRecipientCursor } from '../chat/cursors.ts';
import {
  chatTargetKey,
  isLocalOwner,
  sameTarget,
  wroteLetter,
} from '../chat/identity.ts';
import { loadLedger } from '../chat/ledger.ts';
import { removeUnadmittedMessageOperationBestEffort } from '../chat/messageOperationStore.ts';
import { letterState } from '../chat/settlement.ts';
import { withNativeAdmission } from '../runtime/admission.ts';
import { clearRuntimeInput, readRuntimeInput } from '../runtime/input.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { loadSessions } from '../session/registry.ts';
import { clearChatHold, readChatHold } from '../session/status.ts';
import type { ChatMessage, ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { log } from '../util/log.ts';
import { requireActiveAppGrant, sessionVisibleToGrant } from './grants/policy.ts';
import type { ControlMessageCancelSchema } from './schema/message.ts';

type CancelOutcome =
  'cancelled' | 'delivered' | 'undeliverable' | 'unknown' | 'not-yours';

function resolveExactTargetSession(
  m: MachineConfig,
  message: ChatMessage,
  includeArchived = false,
): Session | null {
  if (message.to.kind !== 'managed' || message.to.machine !== m.rcPrefix) return null;
  const target = message.to;
  return (
    loadSessions(m).find(
      (row) =>
        (includeArchived || !row.archived) &&
        row.name === target.session &&
        row.uuid === target.threadId &&
        row.agent === target.agent &&
        (message.registrationGeneration === undefined ||
          row.registrationGeneration === message.registrationGeneration),
    ) ?? null
  );
}

function clearHoldForMessage(sessionName: string, messageId: string): void {
  if (readChatHold(sessionName, Number.POSITIVE_INFINITY)?.msgId === messageId) {
    clearChatHold(sessionName);
  }
}

/**
 * Whether `principal` is authorized to withdraw `message` via `message.cancel`.
 * Shared between `cancelControlMessage` and `readControlPendingMessages` so the `cancellable`
 * flag reported in `message.pending` can never drift from `message.cancel` enforcement.
 */
export function canCancelControlMessage(
  m: MachineConfig,
  message: ChatMessage,
  principal: ChatPrincipal,
  matchedSession?: Session | null,
): boolean {
  if (!wroteLetter(message.from, principal)) return false;
  if (principal.kind === 'app-grant') {
    const grant = requireActiveAppGrant(m, principal);
    const session =
      matchedSession !== undefined
        ? matchedSession
        : resolveExactTargetSession(m, message, true);
    if (grant !== null && session !== null && !sessionVisibleToGrant(grant, session)) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a call names a letter that came here from another machine, as that machine forwards it.
 * It arrives under this machine's own command line, and whose the letter is was checked against the
 * outbox where it was sent (`messageNow.ts`, `sentAbroadBy`).
 */
function cameFromAbroad(
  m: MachineConfig,
  message: ChatMessage,
  input: z.output<typeof ControlMessageCancelSchema>,
  principal: ChatPrincipal,
): boolean {
  return (
    input.target !== undefined &&
    sameTarget(input.target, message.to) &&
    isLocalOwner(principal) &&
    message.from.machine !== m.rcPrefix
  );
}

/**
 * Withdraw one accepted letter that has not reached the recipient.
 *
 * The ack log carries the distinction between a letter that was delivered and one that was
 * cancelled — both suppress delivery, and only one of them means somebody read it. This reads it
 * back so the answer states what happened rather than "it will not be delivered now".
 *
 * Both deferred/dated and immediate (`defer: false`) letters are withdrawable while still unacked
 * / behind the recipient's delivery cursor, AND while armed in a native runtime's `intent` pickup
 * whose mailbox slot (`input.json`) has not yet started dispatching (`phase: 'queued'` or not yet
 * written — for example when held by `input-busy`, `human-typing`, `menu`, or `not-drawn`).
 * Withdrawal runs under `withNativeAdmission` so no owner can dispatch concurrently, clearing
 * `input.json`, `deliveryHold`, the unadmitted `message.operation` receipt, and the pickup in
 * crash-safe order. Once a native dispatch has started (`dispatching`, `uncertain`, or `accepted`)
 * or a non-native TUI pickup has been pasted, the letter reports `delivered`.
 *
 * `undeliverable` is the third thing that can have happened to a waiting letter: its recipient was
 * removed, so `settleUndeliverable` closed it. Nobody withdrew it and nobody received it.
 */
export async function cancelControlMessage(
  m: MachineConfig,
  input: z.output<typeof ControlMessageCancelSchema>,
  principal: ChatPrincipal,
  signal?: AbortSignal,
): Promise<{
  messageId: string;
  outcome: CancelOutcome;
}> {
  const ledger = loadLedger(m);
  const index = ledger.findIndex((slot) => slot !== null && slot.id === input.messageId);
  const message = index >= 0 ? ledger[index] : null;
  if (!message) return { messageId: input.messageId, outcome: 'unknown' };
  if (
    !canCancelControlMessage(m, message, principal) &&
    !cameFromAbroad(m, message, input, principal)
  ) {
    return { messageId: input.messageId, outcome: 'not-yours' };
  }
  const targetSession = resolveExactTargetSession(m, message);

  const initialAcks = loadAcks(m);
  const initialResolved = initialAcks.get(message.id);
  if (initialResolved === 'cancelled')
    return { messageId: input.messageId, outcome: 'cancelled' };
  // Neither withdrawn nor read: the recipient session was removed while the letter waited, and
  // saying `delivered` here would report a lost letter as one somebody answered.
  if (initialResolved === 'undeliverable')
    return { messageId: input.messageId, outcome: 'undeliverable' };
  if (initialResolved === 'delivered')
    return { messageId: input.messageId, outcome: 'delivered' };

  const targetKey = chatTargetKey(message.to);

  if (targetSession !== null && hasNativeRuntime(targetSession)) {
    const outcome = await withNativeAdmission<CancelOutcome>(
      m,
      targetSession,
      async () => {
        signal?.throwIfAborted();
        const freshSession = resolveExactTargetSession(m, message);
        const acks = loadAcks(m);
        const resolved = acks.get(message.id);
        if (resolved === 'cancelled') return 'cancelled';
        if (resolved === 'undeliverable') return 'undeliverable';
        if (resolved === 'delivered') return 'delivered';

        const cursors = loadCursors(m);
        const pickup = cursors.pickups[targetKey];

        // Check an active native `intent` pickup BEFORE `letterState`: `armPickup` already moved
        // `cursors.delivered` past an immediate (`defer: false`) letter before any turn started.
        if (pickup?.messageId === message.id) {
          if (pickup.native?.phase !== 'intent' || freshSession === null)
            return 'delivered';
          let mailbox: ReturnType<typeof readRuntimeInput>;
          try {
            mailbox = readRuntimeInput(m, freshSession);
          } catch (error) {
            log.error({
              msg: 'refusing to cancel letter with unreadable native dispatch mailbox',
              name: freshSession.name,
              messageId: message.id,
              error: String(error),
            });
            return 'delivered';
          }
          if (
            mailbox !== null &&
            mailbox.messageId === message.id &&
            mailbox.phase !== 'queued'
          ) {
            return 'delivered';
          }
          // Crash-safe withdrawal order:
          // 1. Remove queued `input.json` FIRST so no owner can dispatch after a crash.
          // 2. Append durable `cancel` ack.
          // 3. Clear active hold + unadmitted operation receipt.
          // 4. Delete `cursors.pickups[targetKey]` LAST so a crash after (2) leaves the pickup
          //    as a durable WAL marker for `deliverNativeRuntimePending` to finish cleaning up.
          if (
            mailbox !== null &&
            mailbox.messageId === message.id &&
            mailbox.phase === 'queued'
          ) {
            clearRuntimeInput(m, freshSession, message.id);
          }
          appendAck(m, message.id, 'cancel', message.to);
          clearHoldForMessage(freshSession.name, message.id);
          removeUnadmittedMessageOperationBestEffort(m, freshSession, message.id);
          await saveRecipientCursor(m, targetKey, { clearPickupIfMessageId: message.id });
          return 'cancelled';
        }

        if (letterState(message, index, acks, cursors) === 'delivered')
          return 'delivered';
        appendAck(m, message.id, 'cancel', message.to);
        if (freshSession !== null) {
          clearHoldForMessage(freshSession.name, message.id);
          removeUnadmittedMessageOperationBestEffort(m, freshSession, message.id);
        }
        return 'cancelled';
      },
      signal,
    );
    return { messageId: input.messageId, outcome };
  }

  const cursors = loadCursors(m);
  if (
    cursors.pickups[targetKey]?.messageId === message.id ||
    letterState(message, index, initialAcks, cursors) === 'delivered'
  )
    return { messageId: input.messageId, outcome: 'delivered' };
  appendAck(m, message.id, 'cancel', message.to);
  if (targetSession !== null) clearHoldForMessage(targetSession.name, message.id);
  return { messageId: input.messageId, outcome: 'cancelled' };
}
