import { refusals } from '../control/schema/refusals.ts';
import type { ChatMessage, Session } from '../types.ts';
import type { CommunicationAuthorization } from './communicationAuthorizationSchema.ts';
import {
  formatLedgerMessageRef,
  parseLedgerMessageRef,
} from './communicationAuthorizationSchema.ts';
import type { CommunicationReceipt } from './communicationReceiptSchema.ts';
import {
  chatPrincipalKey,
  chatTargetKey,
  principalLabel,
  sameManagedSession,
  sameSender,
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
 * Registration boundary of a managed session of this machine named in a referenced letter.
 *
 * Compaction, a fork, `/clear`, or `renew` moves the same managed session to a new conversation
 * uuid while keeping its `registrationGeneration` and `registeredAt`. Removing a session and
 * registering a new one under the same name assigns a new `registrationGeneration` and
 * `registeredAt`, so a reused name stays a different recipient.
 */
export interface PartyRegistration {
  readonly registrationGeneration?: string | undefined;
  readonly registeredAt?: string | undefined;
}

export function managedRegistration(
  machine: string,
  party: ChatPrincipal | ChatTarget,
  sessions: readonly Pick<
    Session,
    'name' | 'agent' | 'uuid' | 'registrationGeneration' | 'registeredAt'
  >[],
): PartyRegistration | null {
  if (party.kind !== 'managed' || party.machine !== machine) return null;
  const session = sessions.find(
    (row) =>
      row.name === party.session &&
      row.agent === party.agent &&
      row.uuid === party.threadId,
  );
  if (session === undefined) return null;
  return {
    registrationGeneration: session.registrationGeneration,
    registeredAt: session.registeredAt,
  };
}

function partyKey(party: ChatPrincipal | ChatTarget): string {
  return party.kind === 'owner' || party.kind === 'external'
    ? chatTargetKey(party)
    : chatPrincipalKey(party);
}

function partyLabel(party: ChatPrincipal | ChatTarget): string {
  return party.kind === 'owner' || party.kind === 'external'
    ? targetLabel(party)
    : principalLabel(party);
}

function recipientMismatch(
  record: ChatMessage,
  current: ChatPrincipal | ChatTarget,
  registration: PartyRegistration | null | undefined,
): string | null {
  if (chatTargetKey(record.to) === partyKey(current)) return null;
  const parties = `recorded ${targetLabel(record.to)}, current ${partyLabel(current)}`;
  if (
    record.to.kind !== 'managed' ||
    current.kind !== 'managed' ||
    !sameManagedSession(record.to, current)
  ) {
    return `Referenced message was addressed to a different recipient (${parties})`;
  }
  if (registration == null) {
    return `Referenced message was addressed to a different recipient (unverified registration; ${parties})`;
  }
  if (record.registrationGeneration !== undefined) {
    return registration.registrationGeneration === record.registrationGeneration
      ? null
      : `Referenced message was addressed to a different recipient (prior registration; ${parties})`;
  }
  if (registration.registeredAt !== undefined) {
    const recordedAt = Date.parse(record.ts);
    const registeredAt = Date.parse(registration.registeredAt);
    if (
      Number.isFinite(registeredAt) &&
      (!Number.isFinite(recordedAt) || recordedAt < registeredAt)
    ) {
      return `Referenced message was addressed to a different recipient (prior registration; ${parties})`;
    }
  }
  return null;
}

/** The author of a letter, in this life or an earlier one of the same registration. A letter carries
 *  no generation of its author, so the moment of registration is what tells them apart. */
function wroteIt(
  record: ChatMessage,
  current: ChatPrincipal | ChatTarget,
  registration: PartyRegistration | null | undefined,
): boolean {
  if (chatPrincipalKey(record.from) === partyKey(current)) return true;
  return (
    record.from.kind === 'managed' &&
    current.kind === 'managed' &&
    sameManagedSession(record.from, current) &&
    registration?.registeredAt !== undefined &&
    Date.parse(record.ts) >= Date.parse(registration.registeredAt)
  );
}

function refuse(message: string): never {
  throw refusals.errors.COMMUNICATION_AUTHORIZATION_UNVERIFIED({ message });
}

function threadOf(party: ChatPrincipal | ChatTarget): string | null {
  return party.kind === 'managed' || party.kind === 'codex-app' ? party.threadId : null;
}

/** What this machine knows of the two sides: `null` for a session of another machine. */
export interface CorrespondenceRegistrations {
  readonly sender?: PartyRegistration | null | undefined;
  readonly recipient?: PartyRegistration | null | undefined;
}

type Opening = Omit<CommunicationReceipt, 'rootMessageId'> & { rootMessageId?: string };

/**
 * A letter of the same two sessions about the same task, written by either: a reply continues the
 * correspondence as much as a second letter does. What opened it travels in every letter as its
 * receipt, so a reply stands on the words its asker quoted and quotes nothing itself.
 */
function continued(
  record: ChatMessage,
  from: ChatPrincipal,
  to: ChatTarget,
  known: CorrespondenceRegistrations,
): { peerThread: string | null; receipt: CommunicationReceipt } | { refusal: string } {
  const own = wroteIt(record, from, known.sender);
  const mismatch = own
    ? recipientMismatch(record, to, known.recipient)
    : wroteIt(record, to, known.recipient)
      ? recipientMismatch(record, from, known.sender)
      : 'A continuation references a letter of yours to this recipient or of theirs to you';
  if (mismatch !== null) return { refusal: mismatch };
  if (record.communicationAuthorization === undefined)
    return { refusal: 'Referenced message carries no authorization' };
  // The opening snapshot is carried by every accepted continuation. No growing chain, no replay
  // of a deleted predecessor and no lookup across another host's storage is needed.
  // A direct instruction is an opening by itself; another machine may have recorded only that.
  const receipt =
    record.communicationReceipt ??
    (record.communicationAuthorization.basis === 'user-instruction'
      ? {
          rootMessageId: record.id,
          authorization: record.communicationAuthorization,
          sourceLetter: null,
        }
      : undefined);
  if (receipt === undefined)
    return {
      refusal:
        'Referenced message has no resolved opening receipt; establish a basis first',
    };
  return { peerThread: threadOf(own ? record.to : record.from), receipt };
}

/** A letter about this task that the session wrote or received. */
export function exchangedAbout(
  { message }: LocalMessageRecord,
  party: ChatPrincipal,
  task: string | null,
): boolean {
  if (message.task !== task) return false;
  if (sameSender(message.from, party)) return true;
  return message.to.kind === 'managed' && party.kind === 'managed'
    ? sameManagedSession(message.to, party)
    : chatTargetKey(message.to) === chatPrincipalKey(party);
}

/**
 * The basis of a letter that names none: the newest letter these two sessions have already
 * exchanged about this task. Only a first letter has to say what permits it.
 */
export function findContinuation(
  from: ChatPrincipal,
  to: ChatTarget,
  task: string | null,
  records: readonly LocalMessageRecord[],
  known: CorrespondenceRegistrations,
): CommunicationAuthorization | null {
  let newest: { ts: string; ref: string } | null = null;
  for (const { message, reachedRecipient } of records) {
    if (!reachedRecipient || message.task !== task) continue;
    if (newest !== null && message.ts <= newest.ts) continue;
    const found = continued(message, from, to, known);
    if ('refusal' in found || found.peerThread === null) continue;
    newest = {
      ts: message.ts,
      ref: formatLedgerMessageRef(found.peerThread, message.id),
    };
  }
  return newest === null
    ? null
    : { basis: 'thread-continuation', sourceMessageRef: newest.ref };
}

/** Resolve only against the originating host's records. A remote receiver cannot attest them. */
export function resolveCommunicationBasis(
  from: ChatPrincipal,
  to: ChatTarget,
  task: string | null,
  evidence: CommunicationAuthorization | null | undefined,
  lookup: LocalMessageLookup,
  known: CorrespondenceRegistrations = {},
): Opening | undefined {
  if (evidence == null) return undefined;
  if (evidence.basis === undefined)
    refuse('communicationAuthorization must name its basis');
  if (evidence.basis === 'user-instruction')
    return { authorization: evidence, sourceLetter: null };
  const ref = parseLedgerMessageRef(evidence.sourceMessageRef);
  if (ref === null)
    refuse('Invalid sourceMessageRef: expected <peer thread uuid>#<message uuid>');
  const found = lookup(ref.messageId);
  if (found === null)
    refuse(
      `sourceMessageRef names message ${ref.messageId}, of which this machine has no record`,
    );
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
    const mismatch = recipientMismatch(record, from, known.sender);
    if (mismatch !== null) refuse(mismatch);
    if (threadOf(record.from) !== ref.threadId)
      refuse('Referenced message was written in a different thread');
    // Any recipient: the words are the person's, and a letter that hands work on names others too.
    const quote = evidence.userAuthorizationQuote;
    if (quote === undefined || !record.body.includes(quote))
      refuse(
        'The authorization quote is not present verbatim in the referenced peer letter. A reply to its author needs no quote: send it with the same --task and no --communication-authorization',
      );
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
  const thread = continued(record, from, to, known);
  if ('refusal' in thread) refuse(thread.refusal);
  if (thread.peerThread !== ref.threadId)
    refuse('The reference names a different thread of the other session');
  return thread.receipt;
}
