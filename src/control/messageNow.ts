import type { z } from 'zod';
import { loadAcks } from '../chat/ackLog.ts';
import { loadCursors } from '../chat/cursors.ts';
import {
  appendHurried,
  breaksIn,
  loadHurried,
  takesLettersMidTurn,
} from '../chat/hurry.ts';
import {
  chatTargetKey,
  isLocalOwner,
  principalLabel,
  sameSender,
  wroteLetter,
} from '../chat/identity.ts';
import { loadLedger } from '../chat/ledger.ts';
import { letterState } from '../chat/settlement.ts';
import { loadOutbox } from '../fleet/outbox.ts';
import type { ChatMessage, ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { canCancelControlMessage } from './messageCancel.ts';
import type {
  ControlMessageNowReceiptSchema,
  ControlMessageNowSchema,
} from './schema/message.ts';
import { controlTarget } from './target.ts';

/**
 * Whether `principal` may have this letter read now: the session that sent it, and the person at
 * this machine. Nothing is lost by it, unlike a withdrawal, so whoever sits here decides about every
 * letter in the ledger; another session does not decide what interrupts a colleague.
 */
export function canHurryLetter(
  m: MachineConfig,
  message: ChatMessage,
  principal: ChatPrincipal,
  session?: Session | null,
): boolean {
  if (isLocalOwner(principal)) return true;
  if (principal.kind === 'managed') return sameSender(message.from, principal);
  return canCancelControlMessage(m, message, principal, session);
}

/** Whether `principal` sent this letter abroad. The far side sees only the machine that asks. */
export function sentAbroadBy(
  m: MachineConfig,
  messageId: string,
  principal: ChatPrincipal,
): boolean {
  return loadOutbox(m).some(
    ({ envelope }) => envelope.id === messageId && wroteLetter(envelope.from, principal),
  );
}

export function hurryControlMessage(
  m: MachineConfig,
  input: z.output<typeof ControlMessageNowSchema>,
  principal: ChatPrincipal,
): z.output<typeof ControlMessageNowReceiptSchema> {
  const { messageId, target } = input;
  const session = controlTarget(m, target);
  const key = chatTargetKey(target);
  const ledger = loadLedger(m);
  const index = ledger.findIndex(
    (slot) => slot?.id === messageId && chatTargetKey(slot.to) === key,
  );
  const message = ledger[index];
  if (!message) return { messageId, outcome: 'unknown' };
  if (!canHurryLetter(m, message, principal, session))
    return { messageId, outcome: 'not-yours' };
  const cursors = loadCursors(m);
  const state = letterState(message, index, loadAcks(m), cursors);
  if (state !== 'pending') return { messageId, outcome: state };
  if (cursors.pickups[key]?.messageId === messageId)
    return { messageId, outcome: 'delivered' };
  if (!breaksIn(message, loadHurried(m)))
    appendHurried(m, messageId, principalLabel(principal));
  return { messageId, outcome: takesLettersMidTurn(session) ? 'now' : 'next' };
}
