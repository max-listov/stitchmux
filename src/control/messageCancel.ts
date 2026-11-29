import type { z } from 'zod';
import { appendAck, loadAcks } from '../chat/ackLog.ts';
import { loadCursors } from '../chat/cursors.ts';
import { chatTargetKey, samePrincipal } from '../chat/identity.ts';
import { loadLedger } from '../chat/ledger.ts';
import { letterState } from '../chat/settlement.ts';
import type { ChatPrincipal, MachineConfig } from '../types.ts';
import type { ControlMessageCancelSchema } from './schema/message.ts';

/**
 * Withdraw one accepted letter that has not reached the recipient.
 *
 * The ack log already carried the distinction between a letter that was delivered and one that was
 * cancelled — both suppress delivery, and only one of them means somebody read it. This reads it
 * back, so the answer is what happened rather than "it will not be delivered now", which is true of
 * both and useful for neither.
 *
 * An immediate letter (`defer: false`) is also withdrawable while it still waits behind the
 * recipient's delivery cursor and has not been armed in `cursors.pickups`. Only a letter whose
 * cursor has already passed it, or that is already armed in an active pickup / acked delivered,
 * reports `delivered`.
 *
 * `undeliverable` is the third thing that can have happened to a waiting letter: its recipient was
 * removed, so `settleUndeliverable` closed it. Nobody withdrew it and nobody received it.
 */
export function cancelControlMessage(
  m: MachineConfig,
  input: z.output<typeof ControlMessageCancelSchema>,
  principal: ChatPrincipal,
): {
  messageId: string;
  outcome: 'cancelled' | 'delivered' | 'undeliverable' | 'unknown' | 'not-yours';
} {
  const ledger = loadLedger(m);
  const index = ledger.findIndex((slot) => slot !== null && slot.id === input.messageId);
  const message = index >= 0 ? ledger[index] : null;
  if (!message) return { messageId: input.messageId, outcome: 'unknown' };
  if (!samePrincipal(message.from, principal))
    return { messageId: input.messageId, outcome: 'not-yours' };
  const acks = loadAcks(m);
  const resolved = acks.get(message.id);
  if (resolved === 'cancelled') return { messageId: input.messageId, outcome: 'cancelled' };
  // Neither withdrawn nor read: the recipient session was removed while the letter waited, and
  // saying `delivered` here would report a lost letter as one somebody answered.
  if (resolved === 'undeliverable') return { messageId: input.messageId, outcome: 'undeliverable' };
  if (resolved === 'delivered') return { messageId: input.messageId, outcome: 'delivered' };
  const cursors = loadCursors(m);
  const targetKey = chatTargetKey(message.to);
  if (
    cursors.pickups[targetKey]?.messageId === message.id ||
    letterState(message, index, acks, cursors) === 'delivered'
  )
    return { messageId: input.messageId, outcome: 'delivered' };
  appendAck(m, message.id, 'cancel', message.to);
  return { messageId: input.messageId, outcome: 'cancelled' };
}
