import { refusals } from '../control/schema/refusals.ts';
import type { ChatMessage, Session } from '../types.ts';
import type { CommunicationAuthorization } from './communicationAuthorizationSchema.ts';
import { parseLedgerMessageRef } from './communicationAuthorizationSchema.ts';
import type { CommunicationReceipt } from './communicationReceiptSchema.ts';
import {
  chatPrincipalKey,
  chatTargetKey,
  principalLabel,
  sameManagedSession,
  targetLabel,
} from './identity.ts';
import type { ChatPrincipal, ChatTarget } from './identitySchema.ts';

/**
 * One record this machine holds, WITH the fact that decides whether it can be built on.
 *
 * `reachedRecipient` is not bookkeeping: a letter this machine failed to deliver abroad still has an
 * id, a record and a complete receipt here, and every other check a continuation makes passes on it.
 * Resolving one would let a sender open a correspondence out of a letter nobody ever received — the
 * permission would rest on a conversation that never started. The originating host is the only place
 * that knows the difference, which is the same reason references are resolved here at all.
 */
export type LocalMessageRecord = { message: ChatMessage; reachedRecipient: boolean };
export type LocalMessageLookup = (id: string) => LocalMessageRecord | null;

/**
 * Registration boundary of the local managed session resolving a `peer-letter` reference.
 *
 * Compaction, a fork, `/clear`, or `renew` moves the same managed session to a new conversation
 * uuid while keeping its `registrationGeneration` and `registeredAt`. Removing a session and
 * registering a new one under the same name assigns a new `registrationGeneration` and
 * `registeredAt`, so a reused name stays a different recipient.
 */
export interface SenderRegistration {
  readonly registrationGeneration?: string | undefined;
  readonly registeredAt?: string | undefined;
}

export function managedSenderRegistration(
  machine: string,
  from: ChatPrincipal,
  sessions: readonly Pick<
    Session,
    'name' | 'agent' | 'uuid' | 'registrationGeneration' | 'registeredAt'
  >[],
): SenderRegistration | null {
  if (from.kind !== 'managed' || from.machine !== machine) return null;
  const session = sessions.find(
    (row) => row.name === from.session && row.agent === from.agent && row.uuid === from.threadId,
  );
  if (session === undefined) return null;
  return {
    registrationGeneration: session.registrationGeneration,
    registeredAt: session.registeredAt,
  };
}

function peerLetterRecipientMismatch(
  record: ChatMessage,
  from: ChatPrincipal,
  senderRegistration: SenderRegistration | null | undefined,
): string | null {
  if (chatTargetKey(record.to) === chatPrincipalKey(from)) return null;
  const parties = `recorded ${targetLabel(record.to)}, sender ${principalLabel(from)}`;
  if (
    record.to.kind !== 'managed' ||
    from.kind !== 'managed' ||
    !sameManagedSession(record.to, from)
  ) {
    return `Referenced message was addressed to a different recipient (${parties})`;
  }
  if (senderRegistration == null) {
    return `Referenced message was addressed to a different recipient (unverified sender registration; ${parties})`;
  }
  if (record.registrationGeneration !== undefined) {
    return senderRegistration.registrationGeneration === record.registrationGeneration
      ? null
      : `Referenced message was addressed to a different recipient (prior registration; ${parties})`;
  }
  if (senderRegistration.registeredAt !== undefined) {
    const recordedAt = Date.parse(record.ts);
    const registeredAt = Date.parse(senderRegistration.registeredAt);
    if (
      Number.isFinite(registeredAt) &&
      (!Number.isFinite(recordedAt) || recordedAt < registeredAt)
    ) {
      return `Referenced message was addressed to a different recipient (prior registration; ${parties})`;
    }
  }
  return null;
}

function refuse(message: string): never {
  throw refusals.errors.COMMUNICATION_AUTHORIZATION_UNVERIFIED({ message });
}

function threadOf(party: ChatPrincipal | ChatTarget): string | null {
  return party.kind === 'managed' || party.kind === 'codex-app' ? party.threadId : null;
}

/** Resolve only against the originating host's records. A remote receiver cannot attest them. */
export function resolveCommunicationBasis(
  from: ChatPrincipal,
  to: ChatTarget,
  task: string | null,
  evidence: CommunicationAuthorization | null | undefined,
  lookup: LocalMessageLookup,
  senderRegistration?: SenderRegistration | null | undefined,
): (Omit<CommunicationReceipt, 'rootMessageId'> & { rootMessageId?: string }) | undefined {
  if (evidence == null) return undefined;
  if (evidence.basis === undefined) refuse('communicationAuthorization must name its basis');
  if (evidence.basis === 'user-instruction') return { authorization: evidence, sourceLetter: null };
  const ref = parseLedgerMessageRef(evidence.sourceMessageRef);
  if (ref === null) refuse('Invalid sourceMessageRef: expected <peer thread uuid>#<message uuid>');
  const found = lookup(ref.messageId);
  if (found === null)
    refuse(`sourceMessageRef names message ${ref.messageId}, of which this machine has no record`);
  if (!found.reachedRecipient)
    refuse(
      `Referenced message ${ref.messageId} never reached its recipient — it is still held for delivery, so no correspondence was opened by it`,
    );
  const record = found.message;
  if (record.task !== task)
    refuse(
      'Referenced message belongs to a different task; retain its --task or establish a new basis',
    );
  if (evidence.basis === 'peer-letter') {
    const recipientMismatch = peerLetterRecipientMismatch(record, from, senderRegistration);
    if (recipientMismatch !== null) refuse(recipientMismatch);
    if (threadOf(record.from) !== ref.threadId)
      refuse('Referenced message was written in a different thread');
    if (chatPrincipalKey(record.from) !== chatTargetKey(to))
      refuse('A peer-letter can only authorize a reply to that exact peer');
    const quote = evidence.userAuthorizationQuote;
    if (quote === undefined || !record.body.includes(quote))
      refuse('The authorization quote is not present verbatim in the referenced peer letter');
    if (record.body.length > 16_384)
      refuse(
        'The source letter exceeds the 16384-character receipt budget; use a bounded authorization letter',
      );
    return {
      authorization: evidence,
      sourceLetter: {
        id: record.id,
        ts: record.ts,
        from: record.from,
        to: record.to,
        task: record.task,
        body: record.body,
      },
    };
  }
  if (chatPrincipalKey(record.from) !== chatPrincipalKey(from))
    refuse('A continuation references your own earlier message');
  if (chatTargetKey(record.to) !== chatTargetKey(to))
    refuse('Referenced message went to a different recipient');
  if (threadOf(to) !== ref.threadId) refuse('The reference names a different recipient thread');
  if (record.communicationAuthorization === undefined)
    refuse('Referenced message carries no authorization');
  // The opening snapshot is carried by every accepted continuation. No growing chain, no replay
  // of a deleted predecessor and no lookup across another host's storage is needed.
  const receipt = record.communicationReceipt;
  if (receipt === undefined)
    refuse('Referenced message has no resolved opening receipt; establish a basis first');
  return receipt;
}
