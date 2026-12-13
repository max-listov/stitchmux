import { chatEnabledFor } from '../config/chat.ts';
import { contextMutationPending } from '../context/store.ts';
import { withNativeAdmission } from '../runtime/admission.ts';
import {
  clearRuntimeInput,
  inputTurnId,
  type RuntimeInput,
  readRuntimeInput,
  runtimeInputId,
  writeRuntimeInput,
} from '../runtime/input.ts';
import type { ManagedRuntimeRead } from '../runtime/schema.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import type {
  PreDeliveryHandoverOptions,
  RuntimeBundleHandoverCoordinator,
} from '../session/bundleHandover.ts';
import { loadSessions } from '../session/registry.ts';
import { clearChatHold, readChatHold, writeChatHold } from '../session/status.ts';
import type { ChatCursors, ChatMessage, MachineConfig, Session } from '../types.ts';
import { promptInvocation } from '../util/env.ts';
import { appendAck, loadAckedIds } from './ackLog.ts';
import { loadCursors, saveRecipientCursor } from './cursors.ts';
import { formatChatInjection } from './format.ts';
import { isHeadlessHumanMessage } from './headlessHuman.ts';
import type { ChatHoldKind } from './holdKind.ts';
import { managedPeer, managedPeerKey } from './identity.ts';
import type { LedgerSlot } from './ledger.ts';
import {
  advanceMessageOperation,
  ensurePeerMessageOperation,
  removeUnadmittedMessageOperationBestEffort,
  syncInputContinuationsBestEffort,
} from './messageOperationStore.ts';
import { allowsRawHumanPrompt } from './origin.ts';
import { replyRouteToSender } from './replyRoute.ts';
import {
  type DeliveryFilter,
  isConditional,
  nativeDeliveryHold,
  pendingMessageId,
  pickPendingDelivery,
} from './settlement.ts';
import { armPickup } from './turnProgress.ts';

/** How long a queued letter may sit untaken beside an idle runtime before the owner is named. */
const OWNER_SILENT_MS = 30_000;

/**
 * Single source of truth for whether an armed native pickup's own turn has already reached a
 * terminal state and returned the runtime to `idle`.
 *
 * Shared by both delivery reaping (`deliverNativeRuntimePending`) and idle gates
 * (`blockingInbound` / `requireNativeIdle`) so a caller observing `terminal` in `native.read` or
 * `watchNative` is never rejected with a stale `409 NOT_IDLE` while waiting for the daemon's
 * periodic delivery pass to delete `cursors.pickups[key]`.
 */
export function nativePickupSettled(
  s: Session,
  pickup: NonNullable<ChatCursors['pickups'][string]>,
  input: RuntimeInput | null,
  read: ManagedRuntimeRead,
): boolean {
  if (read.status !== 'live' || read.snapshot === null || read.snapshot.state !== 'idle')
    return false;
  if (input === null || input.messageId !== pickup.messageId || input.phase !== 'accepted')
    return false;
  if (input.terminal !== undefined) return true;
  if (s.agent === 'custom') return false;
  const turn = read.snapshot.turn;
  if (turn === null || turn.status === 'inProgress') return false;
  const turnId = inputTurnId(input);
  const currentTurnId = input.continuations.at(-1)?.turnId ?? turnId;
  if (turn.id === currentTurnId) return true;
  // A later turn (such as an autonomous background-task wakeup) that started strictly after this
  // pickup was injected and has finished proves the earlier turn already ended even when the
  // runtime did not record `input.terminal`.
  if (turn.startedAt === null) return false;
  const turnStarted = Date.parse(turn.startedAt);
  const injected = Date.parse(pickup.injectedAt);
  return Number.isFinite(turnStarted) && Number.isFinite(injected) && turnStarted > injected;
}

function nativeDeliveryFilter(m: MachineConfig, s: Session): DeliveryFilter | undefined {
  return chatEnabledFor(s, m) ? undefined : (msg: ChatMessage) => isHeadlessHumanMessage(s, msg);
}

export interface NativeDeliveryOptions {
  readonly bundleHandover?: RuntimeBundleHandoverCoordinator;
  readonly bundleHandoverOptions?: PreDeliveryHandoverOptions;
}

interface NativeLockedDeliveryResult {
  readonly delivered: number;
  readonly handover?: boolean;
}

/** Existing chat ledger is the only queue. The runtime mailbox is one durable dispatch receipt. */
export async function deliverNativeRuntimePending(
  m: MachineConfig,
  s: Session,
  ledger: readonly LedgerSlot[],
  cursors: ReturnType<typeof loadCursors>,
  acked: ReadonlySet<string>,
  rateHeld: boolean,
  now = Date.now(),
  options?: NativeDeliveryOptions,
): Promise<number> {
  const allow = nativeDeliveryFilter(m, s);
  const recipientKey = managedPeerKey(managedPeer(m.rcPrefix, s));
  if (pendingMessageId(ledger, recipientKey, cursors, acked, now, allow) === undefined) return 0;
  try {
    const first = await withNativeAdmission(m, s, () =>
      deliverLocked(m, s, ledger, cursors, acked, rateHeld, now, allow, options),
    );
    if (!first.handover || options?.bundleHandover === undefined) {
      return first.delivered;
    }
    const handoverNow = options.bundleHandoverOptions?.now ?? now;
    const outcome = await options.bundleHandover.handoverBeforePendingDelivery(m, s, {
      ...options.bundleHandoverOptions,
      now: handoverNow,
    });
    if (outcome.status === 'restarted') {
      // Leave the due letter queued with no hold so the next tick delivers it into the new owner.
      return 0;
    }
    // Handover was skipped (state changed / already attempted) or failed: fall through immediately
    // so pending mail is never stalled behind a failed restart.
    return (
      await withNativeAdmission(m, s, () =>
        deliverLocked(m, s, ledger, cursors, acked, rateHeld, now, allow, undefined),
      )
    ).delivered;
  } catch (error) {
    let freshAcked: ReadonlySet<string> = acked;
    let freshCursors = cursors;
    try {
      freshAcked = new Set([...acked, ...loadAckedIds(m)]);
      freshCursors = loadCursors(m);
    } catch {
      // Fall back to pass-level snapshots if disk state is unreadable.
    }
    const held = pendingMessageId(ledger, recipientKey, freshCursors, freshAcked, now, allow);
    if (held !== undefined && !freshAcked.has(held)) {
      await writeChatHold(s.name, held, nativeDeliveryHold(error));
    }
    throw error;
  }
}

async function deliverLocked(
  m: MachineConfig,
  s: Session,
  ledger: readonly LedgerSlot[],
  cursors: ReturnType<typeof loadCursors>,
  acked: ReadonlySet<string>,
  rateHeld: boolean,
  now: number,
  allow: DeliveryFilter | undefined,
  options: NativeDeliveryOptions | undefined,
): Promise<NativeLockedDeliveryResult> {
  const recipient = managedPeer(m.rcPrefix, s);
  const key = managedPeerKey(recipient);
  // Union the pass-level snapshot with fresh disk acks under the session admission lock so a
  // concurrent `message.cancel` can never be overridden by a stale ack set from before the lock.
  const effectiveAcked = new Set([...acked, ...loadAckedIds(m)]);
  let pickup = cursors.pickups[key];
  const current = loadSessions(m).find((row) => row.name === s.name);
  const identityMatches =
    current?.uuid === s.uuid &&
    current.registrationGeneration === s.registrationGeneration &&
    current.nativeSession?.id === s.nativeSession?.id;

  // Crash-recovery & concurrent-cancel reap for an unadmitted native intent pickup. Runs before
  // checking runtime liveness so a stopped runtime does not stamp an unavailable hold onto an
  // already-cancelled letter, and only clears `input.json` when still `queued` for this message.
  if (
    pickup !== undefined &&
    pickup.native?.phase === 'intent' &&
    effectiveAcked.has(pickup.messageId) &&
    identityMatches
  ) {
    const input = readRuntimeInput(m, s);
    if (input === null || input.messageId !== pickup.messageId || input.phase === 'queued') {
      if (input !== null && input.messageId === pickup.messageId && input.phase === 'queued') {
        clearRuntimeInput(m, s, pickup.messageId);
      }
      if (readChatHold(s.name, Number.POSITIVE_INFINITY)?.msgId === pickup.messageId) {
        clearChatHold(s.name);
      }
      removeUnadmittedMessageOperationBestEffort(m, s, pickup.messageId);
      const cancelledId = pickup.messageId;
      delete cursors.pickups[key];
      pickup = undefined;
      await saveRecipientCursor(m, key, { clearPickupIfMessageId: cancelledId });
    }
  }

  const selection = pickPendingDelivery(
    ledger,
    key,
    cursors.delivered[key] ?? 0,
    effectiveAcked,
    now,
    allow,
  );
  const messageId = pendingMessageId(ledger, key, cursors, effectiveAcked, now, allow);
  if (messageId === undefined) return { delivered: 0 };
  const hold = (reason: string) => writeChatHold(s.name, messageId, reason);
  const read = readManagedRuntimeStatus(m, s);
  if (read.status !== 'live' || read.snapshot === null) {
    await hold('native runtime is unavailable');
    return { delivered: 0 };
  }
  if (!identityMatches) throw new Error('Managed identity changed before native dispatch');
  const input = readRuntimeInput(m, s);
  if (pickup !== undefined) {
    if (input?.messageId !== pickup.messageId) {
      const previousComplete =
        input === null ||
        (input.phase === 'accepted' &&
          (input.terminal !== undefined ||
            (s.agent !== 'custom' &&
              read.snapshot.turn?.id === inputTurnId(input) &&
              read.snapshot.turn.status !== 'inProgress')));
      const slot = pickup.ledgerIndex === null ? null : ledger[pickup.ledgerIndex];
      if (
        pickup.native?.phase === 'intent' &&
        previousComplete &&
        read.snapshot.state === 'idle' &&
        slot?.id === pickup.messageId
      ) {
        if (contextMutationPending(m, s)) {
          await hold('native context operation is unresolved');
          return { delivered: 0 };
        }
        // Cursor intent is durable before the mailbox. A crash in between is safe to repair only
        // when no unresolved native dispatch exists; corrupt or uncertain receipts never replay.
        ensurePeerMessageOperation(m, s, slot, now);
        advanceMessageOperation(m, s, slot.id, 'uncertain', null, now);
        await writeRuntimeInput(m, s, {
          messageId: slot.id,
          nativeId: runtimeInputId(s, slot.id, Date.parse(pickup.injectedAt)),
          images: slot.images,
          turnOptions: slot.turnOptions,
          phase: 'queued',
          text: formatChatInjection(slot, {
            cli: promptInvocation(),
            reply: replyRouteToSender(m, slot.from),
            rawHumanPrompt: allowsRawHumanPrompt(m, slot),
          }),
        });
        return { delivered: 1 };
      }
      await hold('native dispatch receipt is unavailable');
      return { delivered: 0 };
    }
    if (input.phase !== 'accepted') {
      if (input.phase === 'uncertain')
        await hold('native acceptance is indeterminate; automatic resubmission is blocked');
      else if (
        input.phase === 'queued' &&
        read.snapshot.state === 'idle' &&
        now - Date.parse(pickup.injectedAt) > OWNER_SILENT_MS &&
        readChatHold(s.name)?.msgId !== pickup.messageId
      )
        // An owner that is held by something says what, every tick. One that says nothing while its
        // runtime sits idle is not reading the slot at all — which is what an owner started by an
        // earlier version of stitchmux does, since it predates this mailbox.
        await hold(
          `the session's owner has not taken this letter; an owner started by an earlier stitchmux takes none — stitchmux restart ${s.name}`,
        );
      return { delivered: 0 };
    }
    const turnId = inputTurnId(input);
    pickup.native = { phase: 'accepted', turnId };
    const slot =
      (pickup.ledgerIndex !== null && ledger[pickup.ledgerIndex]?.id === pickup.messageId
        ? ledger[pickup.ledgerIndex]
        : undefined) ?? ledger.find((entry) => entry?.id === pickup.messageId);
    if (slot !== undefined && slot !== null) ensurePeerMessageOperation(m, s, slot, now);
    advanceMessageOperation(m, s, pickup.messageId, 'admitted', turnId, now);
    if (input.continuations.length > 0) {
      syncInputContinuationsBestEffort(m, s, pickup.messageId, input.continuations);
    }
    const settled = nativePickupSettled(s, pickup, input, read);
    if (settled) {
      const turn = read.snapshot.turn;
      const currentTurnId = input.continuations.at(-1)?.turnId ?? turnId;
      const terminalStatus =
        input.terminal ??
        (turn !== null && turn.id === currentTurnId && turn.status !== 'inProgress'
          ? turn.status
          : null);
      if (terminalStatus !== null)
        advanceMessageOperation(m, s, pickup.messageId, terminalStatus, turnId, now);
      if (pickup.conditional) appendAck(m, pickup.messageId, 'daemon', recipient);
      delete cursors.pickups[key];
      clearChatHold(s.name);
      const nextAcked = pickup.conditional
        ? new Set([...effectiveAcked, pickup.messageId])
        : effectiveAcked;
      const nextSelection = pickPendingDelivery(
        ledger,
        key,
        cursors.delivered[key] ?? 0,
        nextAcked,
        now,
        allow,
      );
      if (nextSelection.cursor > (cursors.delivered[key] ?? 0)) {
        cursors.delivered[key] = nextSelection.cursor;
        cursors.read[key] = Math.max(cursors.read[key] ?? 0, nextSelection.cursor);
      }
      await saveRecipientCursor(m, key, {
        delivered: cursors.delivered[key],
        read: cursors.read[key],
        pickup: null,
      });
      if (nextSelection.pick === null) return { delivered: 0 };
      return await dispatchOrRequestHandover(
        m,
        s,
        key,
        nextSelection.pick,
        nextSelection.cursor,
        cursors,
        read.snapshot,
        rateHeld,
        now,
        options,
      );
    }
    await saveRecipientCursor(m, key, {
      delivered: cursors.delivered[key],
      read: cursors.read[key],
      pickup: cursors.pickups[key] ?? null,
    });
    return { delivered: 0 };
  }
  if (selection.pick === null) return { delivered: 0 };
  return await dispatchOrRequestHandover(
    m,
    s,
    key,
    selection.pick,
    selection.cursor,
    cursors,
    read.snapshot,
    rateHeld,
    now,
    options,
  );
}

async function dispatchOrRequestHandover(
  m: MachineConfig,
  s: Session,
  key: string,
  pick: NonNullable<ReturnType<typeof pickPendingDelivery>['pick']>,
  safeCursor: number,
  cursors: ReturnType<typeof loadCursors>,
  snapshot: NonNullable<ManagedRuntimeRead['snapshot']>,
  rateHeld: boolean,
  now: number,
  options: NativeDeliveryOptions | undefined,
): Promise<NativeLockedDeliveryResult> {
  const hold = (reason: string, kind: ChatHoldKind = 'other') =>
    writeChatHold(s.name, pick.msg.id, reason, kind);
  ensurePeerMessageOperation(m, s, pick.msg, now);
  if (contextMutationPending(m, s)) {
    await hold('native context operation is unresolved');
    return { delivered: 0 };
  }
  if (rateHeld || snapshot.state !== 'idle' || snapshot.turn?.status === 'inProgress') {
    await hold(
      rateHeld ? 'native chat inbound rate limit' : `native runtime is ${snapshot.state}`,
      rateHeld
        ? 'rate-limited'
        : snapshot.state === 'working' ||
            snapshot.state === 'compacting' ||
            snapshot.turn?.status === 'inProgress'
          ? 'working'
          : 'other',
    );
    return { delivered: 0 };
  }
  if (
    options?.bundleHandover?.canHandoverBeforePendingDelivery(m, s, {
      ...options.bundleHandoverOptions,
      now: options.bundleHandoverOptions?.now ?? now,
    })
  ) {
    // Release admission lock before restarting the stale owner so shutdown never contends with it.
    return { delivered: 0, handover: true };
  }
  const delivered = await dispatchNativePick(m, s, key, pick, safeCursor, cursors, now);
  return { delivered };
}

async function dispatchNativePick(
  m: MachineConfig,
  s: Session,
  key: string,
  pick: NonNullable<ReturnType<typeof pickPendingDelivery>['pick']>,
  safeCursor: number,
  cursors: ReturnType<typeof loadCursors>,
  now: number,
): Promise<number> {
  advanceMessageOperation(m, s, pick.msg.id, 'uncertain', null, now);
  const injectedAt = new Date(now).toISOString();
  const outOfOrderImmediate = !isConditional(pick.msg) && safeCursor < pick.idx;
  if (outOfOrderImmediate) {
    // An earlier undelivered immediate letter (e.g. peer mail held while chat is disabled) sits at
    // `safeCursor < pick.idx`. Track this dispatch off-cursor in the ack log instead of letting
    // `armPickup` jump `cursors.delivered` to `pick.idx + 1`, so re-enabling chat later delivers
    // the held peer mail without dropping it or re-delivering this human turn.
    if (safeCursor > (cursors.delivered[key] ?? 0)) {
      cursors.delivered[key] = safeCursor;
      cursors.read[key] = Math.max(cursors.read[key] ?? 0, safeCursor);
    }
    cursors.pickups[key] = {
      messageId: pick.msg.id,
      injectedAt,
      ledgerIndex: pick.idx,
      conditional: true,
      native: { phase: 'intent', turnId: null },
    };
  } else {
    armPickup(cursors, key, pick, injectedAt, {
      native: { phase: 'intent', turnId: null },
    });
  }
  await saveRecipientCursor(m, key, {
    delivered: cursors.delivered[key],
    read: cursors.read[key],
    pickup: cursors.pickups[key] ?? null,
  });
  await writeRuntimeInput(m, s, {
    messageId: pick.msg.id,
    nativeId: runtimeInputId(s, pick.msg.id, now),
    phase: 'queued',
    images: pick.msg.images,
    turnOptions: pick.msg.turnOptions,
    text: formatChatInjection(pick.msg, {
      cli: promptInvocation(),
      reply: replyRouteToSender(m, pick.msg.from),
      rawHumanPrompt: allowsRawHumanPrompt(m, pick.msg),
    }),
  });
  clearChatHold(s.name);
  return 1;
}
