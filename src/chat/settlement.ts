import type { ChatCursors, ChatMessage } from '../types.ts';
import type { AckOutcome } from './ackLog.ts';
import { chatTargetKey } from './identity.ts';
import type { LedgerSlot } from './ledger.ts';

/**
 * The rules every question about a letter's state is answered by — delivery, `msg pending`, `inbox`,
 * cancellation and the undeliverable sweep alike.
 *
 * They were written out wherever they were needed: "is this letter conditional" six times, "is it
 * due" twice under two names, "which letter is next" three times. The copies agreed today; that they
 * agree tomorrow depended on every future edit finding all of them.
 */

/** A message is CONDITIONAL — delivered off the in-order cursor, tracked by id in the ack log — when
 *  it is deferred or carries a notBefore. Everything else is IMMEDIATE and flows through the
 *  monotonic cursor. The split is what lets a future-dated watchdog, or a held defer, not block an
 *  immediate reply that arrives behind it. */
export function isConditional(msg: Pick<ChatMessage, 'defer' | 'notBefore'>): boolean {
  return msg.defer || msg.notBefore !== null;
}

/** notBefore satisfied, or absent. An unparseable timestamp counts as due: a bad field must never
 *  trap a letter for ever. */
export function isDue(msg: Pick<ChatMessage, 'notBefore'>, now: number): boolean {
  if (msg.notBefore === null) return true;
  const at = Date.parse(msg.notBefore);
  return !Number.isFinite(at) || now >= at;
}

/**
 * Where one letter stands, from the two records that decide it.
 *
 * A conditional letter is settled by the ack log, whatever the cursors say; an immediate one is
 * settled either by an explicit `'cancelled'` / `'undeliverable'` ack-log entry (which takes
 * precedence even after `armPickup` has moved the recipient's delivery cursor past a held native
 * `intent` pickup), by its recipient's delivery cursor passing it, or by an explicit `'delivered'`
 * ack-log entry (used for off-cursor headless human delivery when an earlier peer letter is held
 * while inter-agent chat is off). A letter to the owner is settled by the Telegram mirror's index,
 * because the owner has no pane and no delivery cursor ever advances for them. An immediate letter
 * the undeliverable sweep closed reads as `delivered`: the sweep closes it by moving the same
 * cursor, and the two are not told apart by this record.
 */
export type LetterState = 'pending' | 'delivered' | 'cancelled' | 'undeliverable';

export function letterState(
  msg: ChatMessage,
  index: number,
  acks: ReadonlyMap<string, AckOutcome>,
  cursors: Pick<ChatCursors, 'delivered' | 'telegram'>,
): LetterState {
  if (isConditional(msg)) return acks.get(msg.id) ?? 'pending';
  const ack = acks.get(msg.id);
  if (ack === 'cancelled' || ack === 'undeliverable') return ack;
  const passed =
    msg.to.kind === 'owner'
      ? (cursors.telegram ?? 0) > index
      : (cursors.delivered[chatTargetKey(msg.to)] ?? 0) > index;
  if (passed) return 'delivered';
  if (ack !== undefined) return ack;
  return 'pending';
}

/** Optional per-message predicate restricting which pending letters a pass may deliver. */
export type DeliveryFilter = (msg: ChatMessage) => boolean;

/** Immediate mail retains order; deferred/not-before mail cannot head-of-line block a reply.
 *  When `allow` skips an earlier unacked immediate message, `cursor` stops at that first skipped
 *  index so a monotonic delivery cursor never jumps past held mail (e.g. peer mail while chat is
 *  disabled on a headless native session). */
export function pickPendingDelivery(
  ledger: readonly LedgerSlot[],
  recipientKey: string,
  delivered: number,
  acked: ReadonlySet<string>,
  now: number,
  allow?: DeliveryFilter,
): { pick: { msg: ChatMessage; idx: number } | null; cursor: number } {
  let firstSkipped: number | null = null;
  for (let idx = delivered; idx < ledger.length; idx++) {
    const msg = ledger[idx];
    if (
      msg &&
      chatTargetKey(msg.to) === recipientKey &&
      !isConditional(msg) &&
      !acked.has(msg.id)
    ) {
      if (allow !== undefined && !allow(msg)) {
        firstSkipped ??= idx;
        continue;
      }
      return { pick: { msg, idx }, cursor: firstSkipped ?? idx };
    }
  }
  const safeCursor = firstSkipped ?? ledger.length;
  let waitsForTurn: { msg: ChatMessage; idx: number } | null = null;
  for (let idx = 0; idx < ledger.length; idx++) {
    const msg = ledger[idx];
    if (
      msg &&
      chatTargetKey(msg.to) === recipientKey &&
      isConditional(msg) &&
      !acked.has(msg.id) &&
      isDue(msg, now) &&
      (allow === undefined || allow(msg))
    ) {
      // One that waits for the turn to end does not stand in the way of one that does not.
      if (!msg.defer) return { pick: { msg, idx }, cursor: safeCursor };
      waitsForTurn ??= { msg, idx };
    }
  }
  return { pick: waitsForTurn, cursor: safeCursor };
}

/**
 * The next letter to push to a recipient, with its delivered cursor caught up.
 *
 * Track A is the next IMMEDIATE letter at or after the cursor — the cursor catches up to it, or to
 * the end; Track B, only when A has nothing, is the first due and unresolved conditional letter.
 * Conditional mail is skipped by A, which is what prevents head-of-line blocking. `moved` says the
 * cursor changed and has to be saved.
 */
export function nextDelivery(
  ledger: readonly LedgerSlot[],
  recipientKey: string,
  cursors: Pick<ChatCursors, 'delivered'>,
  acked: ReadonlySet<string>,
  now: number,
  allow?: DeliveryFilter,
): { pick: { msg: ChatMessage; idx: number } | null; moved: boolean } {
  const next = pickPendingDelivery(
    ledger,
    recipientKey,
    cursors.delivered[recipientKey] ?? 0,
    acked,
    now,
    allow,
  );
  const moved = cursors.delivered[recipientKey] !== next.cursor;
  if (moved) cursors.delivered[recipientKey] = next.cursor;
  return { pick: next.pick, moved };
}

/**
 * Which letter a native delivery pass is about: an unresolved pickup, else the next one in line.
 *
 * Shared with the caller that has to name the message when the pass throws. Recomputing it there
 * would be a second answer to the same question, and the one place it is needed is the place where
 * being wrong is invisible — a hold recorded against the wrong id reads exactly like a right one.
 */
export function pendingMessageId(
  ledger: readonly LedgerSlot[],
  recipientKey: string,
  cursors: ChatCursors,
  acked: ReadonlySet<string>,
  now: number,
  allow?: DeliveryFilter,
): string | undefined {
  const pickup = cursors.pickups[recipientKey];
  if (pickup !== undefined) return pickup.messageId;
  return pickPendingDelivery(
    ledger,
    recipientKey,
    cursors.delivered[recipientKey] ?? 0,
    acked,
    now,
    allow,
  ).pick?.msg.id;
}

/** The letter `pendingMessageId` names, read from the ledger — or null when there is none. */
export function pendingMessage(
  ledger: readonly LedgerSlot[],
  recipientKey: string,
  cursors: ChatCursors,
  acked: ReadonlySet<string>,
  now: number,
  allow?: DeliveryFilter,
): ChatMessage | null {
  const id = pendingMessageId(ledger, recipientKey, cursors, acked, now, allow);
  if (id === undefined) return null;
  return ledger.find((msg) => msg?.id === id) ?? null;
}

/**
 * One sentence for a delivery pass that threw, in the recipient's hold.
 *
 * A pass that fails is a hold like any other, and recording it is what keeps `stitchmux inbox` honest:
 * with no live reason on record it falls back to "queued — the daemon delivers it (check the daemon
 * is running)", sending whoever waits on the mail to inspect the one component that is healthy. A
 * repeating failure is the case that most needs a name, because it is the one that never clears on
 * its own.
 */
export function nativeDeliveryHold(error: unknown): string {
  return `native delivery failed: ${error instanceof Error ? error.message : String(error)}`;
}
