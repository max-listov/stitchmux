import { withNativeAdmission } from '../runtime/admission.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { clearChatHold, readChatHold, writeChatHold } from '../session/status.ts';
import {
  readNativeSteering,
  steeringDependencies,
  steerNativeTurn,
} from '../steering/service.ts';
import { steeredTurns, steeringFailure } from '../steering/store.ts';
import type { ChatCursors, ChatMessage, MachineConfig, Session } from '../types.ts';
import { promptInvocation } from '../util/env.ts';
import { log } from '../util/log.ts';
import { appendAck, loadAckedIds } from './ackLog.ts';
import { formatChatInjection } from './format.ts';
import { breaksIn } from './hurry.ts';
import {
  chatTargetKey,
  managedPeer,
  managedPeerKey,
  principalLabel,
} from './identity.ts';
import type { LedgerSlot } from './ledger.ts';
import {
  ensurePeerMessageOperation,
  removeUnadmittedMessageOperationBestEffort,
} from './messageOperationStore.ts';
import { allowsRawHumanPrompt } from './origin.ts';
import { replyRouteToSender } from './replyRoute.ts';
import { type DeliveryFilter, isConditional, isDue } from './settlement.ts';

/**
 * - `delivered`: the running turn took the letter, or a later look proved that it had.
 * - `unresolved`: it may have been taken. Handing it over again could make it arrive twice.
 * - `not-now`: the usual way applies, in line at the end of the turn.
 */
export type SteeredLetter = 'delivered' | 'unresolved' | 'not-now';

function nextBreakingIn(
  ledger: readonly LedgerSlot[],
  key: string,
  cursors: ChatCursors,
  acked: ReadonlySet<string>,
  hurried: ReadonlyMap<string, string>,
  now: number,
  allow: DeliveryFilter | undefined,
): ChatMessage | null {
  const taken = cursors.pickups[key]?.messageId;
  const from = cursors.delivered[key] ?? 0;
  for (const [index, msg] of ledger.entries()) {
    if (msg === null || chatTargetKey(msg.to) !== key) continue;
    if (msg.id === taken || acked.has(msg.id) || !breaksIn(msg, hurried)) continue;
    if (isConditional(msg) ? !isDue(msg, now) : index < from) continue;
    if (allow !== undefined && !allow(msg)) continue;
    return msg;
  }
  return null;
}

/**
 * Hands a letter that breaks in to the running turn of a native session.
 *
 * The mailbox of a native runtime starts turns, so it holds everything until the runtime is idle.
 * A letter for the running turn goes the way of `turn.steer`, under its own id: the journal there
 * keeps one letter from being handed over twice when the answer to the first time was lost.
 */
export async function steerLetter(
  m: MachineConfig,
  s: Session,
  letters: {
    readonly ledger: readonly LedgerSlot[];
    readonly cursors: ChatCursors;
    readonly acked: ReadonlySet<string>;
    readonly hurried: ReadonlyMap<string, string>;
    readonly allow: DeliveryFilter | undefined;
  },
  now: number,
  signal: AbortSignal = AbortSignal.timeout(20_000),
): Promise<SteeredLetter> {
  if (s.registrationGeneration === undefined || !runtimeCapabilities(s).turnSteering)
    return 'not-now';
  const { ledger, cursors, acked, hurried, allow } = letters;
  const target = managedPeer(m.rcPrefix, s);
  const key = managedPeerKey(target);
  const msg = nextBreakingIn(ledger, key, cursors, acked, hurried, now, allow);
  if (msg === null) return 'not-now';
  const operation = {
    target,
    registrationGeneration: s.registrationGeneration,
    operationId: msg.id,
  };
  try {
    let receipt = steeredTurns(m, s).has(msg.id)
      ? (await readNativeSteering(m, msg.from, operation, signal)).operation
      : null;
    if (receipt === null) {
      const { status, snapshot } = readManagedRuntimeStatus(m, s);
      if (
        status !== 'live' ||
        snapshot?.state !== 'working' ||
        snapshot.turn?.status !== 'inProgress' ||
        snapshot.pendingRequests.length > 0
      )
        return 'not-now';
      // Whoever watches the letter sees it waiting while the turn is asked.
      await withNativeAdmission(m, s, async () =>
        ensurePeerMessageOperation(m, s, msg, now),
      );
      receipt = await steerNativeTurn(
        m,
        msg.from,
        {
          ...operation,
          generation: snapshot.generation,
          expectedTurnId: snapshot.turn.id,
          body: formatChatInjection(msg, {
            cli: promptInvocation(),
            reply: replyRouteToSender(m, msg.from),
            rawHumanPrompt: allowsRawHumanPrompt(m, msg),
          }),
          images: msg.images ?? [],
        },
        signal,
        {
          ...steeringDependencies,
          // Taken back while this waited for the lock.
          admit: () => {
            if (loadAckedIds(m).has(msg.id)) steeringFailure('NOT_IDLE');
          },
        },
      );
    }
    if (receipt.state === 'uncertain' && receipt.recorded !== true) {
      // The turn is over and its history does not have the letter: nobody has read it.
      if (receipt.turnSettled === true) return 'not-now';
      await writeChatHold(
        s.name,
        msg.id,
        'the running turn has not confirmed the letter yet',
      );
      return 'unresolved';
    }
  } catch (error) {
    // Refused before anything was sent: the turn ended meanwhile, a question is open, the letter is
    // too long to join a turn. It stays in line.
    log.info({
      msg: 'chat letter does not join the turn',
      to: s.name,
      reason: String(error),
    });
    return 'not-now';
  }
  appendAck(m, msg.id, 'daemon', target);
  // It never had a turn of its own; `message.operation` answers from the steering journal now.
  await withNativeAdmission(m, s, async () =>
    removeUnadmittedMessageOperationBestEffort(m, s, msg.id),
  ).catch((error) =>
    log.warn({
      msg: 'receipt of a steered letter stays',
      to: s.name,
      err: String(error),
    }),
  );
  if (readChatHold(s.name, Number.POSITIVE_INFINITY)?.msgId === msg.id)
    clearChatHold(s.name);
  log.info({
    msg: 'chat delivered into the turn',
    from: principalLabel(msg.from),
    to: s.name,
  });
  return 'delivered';
}
