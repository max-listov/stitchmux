import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { lstatExists, readPrivate, writePrivateJson } from '../attachments/files.ts';
import { nativeId } from '../context/store.ts';
import { refusals } from '../control/schema/refusals.ts';
import { managedRuntimeRoot } from '../runtime/status.ts';
import {
  privateRuntimeDirectory,
  readPrivateJsonGeneration,
  removePrivateJsonIf,
} from '../runtime/store.ts';
import type { ChatMessage, ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { log } from '../util/log.ts';
import { chatPrincipalKey, chatTargetKey } from './identity.ts';
import {
  MESSAGE_OPERATION_LIMITS,
  type MessageOperationJournal,
  MessageOperationJournalSchema,
  type MessageOperationRecord,
  type MessageOperationVisibility,
  type NativeContinuation,
} from './messageOperationSchema.ts';

function messageOperationFailure(): never {
  throw refusals.errors.MESSAGE_EVIDENCE_UNAVAILABLE({
    message: 'Message evidence is unavailable',
  });
}
export function messagePrincipal(principal: ChatPrincipal): string {
  return createHash('sha256').update(chatPrincipalKey(principal)).digest('hex');
}

/** Whether a sender principal is an agent peer whose inbound letters expose session-scoped correlation. */
export function isPeerLetterPrincipal(principal: ChatPrincipal): boolean {
  return principal.kind === 'managed' || principal.kind === 'codex-app';
}

/** Deterministic receipt fingerprint for a peer letter written through the chat ledger. */
function peerMessageFingerprint(
  msg: Pick<ChatMessage, 'id' | 'from' | 'to' | 'ts' | 'body' | 'controlFingerprint'>,
): string {
  if (
    msg.controlFingerprint !== undefined &&
    /^[0-9a-f]{64}$/.test(msg.controlFingerprint)
  ) {
    return msg.controlFingerprint;
  }
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: msg.id,
        from: chatPrincipalKey(msg.from),
        to: chatTargetKey(msg.to),
        ts: msg.ts,
        body: msg.body,
      }),
    )
    .digest('hex');
}
export function readMessageJournal(
  m: MachineConfig,
  s: Session,
): MessageOperationJournal | null {
  const path = join(managedRuntimeRoot(m, s), 'message-receipts.json');
  if (!lstatExists(path)) return null;
  const journal = MessageOperationJournalSchema.parse(
    JSON.parse(readPrivate(path, MESSAGE_OPERATION_LIMITS.bytes).toString()),
  );
  const expected = nativeId(s);
  if (
    journal.registrationGeneration !== s.registrationGeneration ||
    journal.nativeSession.runtime !== s.agent ||
    journal.nativeSession.id !== expected
  )
    return messageOperationFailure();
  return journal;
}

export function hasStaleMessageJournalState(m: MachineConfig, s: Session): boolean {
  if (s.registrationGeneration === undefined) return false;
  const path = join(managedRuntimeRoot(m, s), 'message-receipts.json');
  const state = readPrivateJsonGeneration(
    path,
    MessageOperationJournalSchema,
    MESSAGE_OPERATION_LIMITS.bytes,
    (row) => row.registrationGeneration,
  );
  return (
    state.status === 'value' &&
    state.generation !== null &&
    state.generation !== s.registrationGeneration
  );
}

export function clearMessageJournalState(m: MachineConfig, s: Session): void {
  rmSync(join(managedRuntimeRoot(m, s), 'message-receipts.json'), { force: true });
}

/** Remove `message-receipts.json` only when it parses as valid state of another registration. */
export function clearStaleMessageJournalState(m: MachineConfig, s: Session): boolean {
  const currentGeneration = s.registrationGeneration;
  if (currentGeneration === undefined || !hasStaleMessageJournalState(m, s)) return false;
  return removePrivateJsonIf(
    join(managedRuntimeRoot(m, s), 'message-receipts.json'),
    MessageOperationJournalSchema,
    MESSAGE_OPERATION_LIMITS.bytes,
    (row) => row.registrationGeneration !== currentGeneration,
  ).removed;
}
function write(m: MachineConfig, s: Session, journal: MessageOperationJournal): void {
  const value = MessageOperationJournalSchema.parse(journal);
  if (Buffer.byteLength(JSON.stringify(value)) > MESSAGE_OPERATION_LIMITS.bytes)
    messageOperationFailure();
  const root = managedRuntimeRoot(m, s);
  privateRuntimeDirectory(root);
  writePrivateJson(root, 'message-receipts.json', value);
}

/** The existing native admission lock owns every transition; readers never repair or dispatch. */
export function prepareMessageOperation(
  m: MachineConfig,
  s: Session,
  from: ChatPrincipal,
  messageId: string,
  fingerprint: string,
  now = Date.now(),
  options?: { visibility?: MessageOperationVisibility },
): void {
  const journal =
    readMessageJournal(m, s) ??
    MessageOperationJournalSchema.parse({
      registrationGeneration: s.registrationGeneration,
      nativeSession: { runtime: s.agent, id: nativeId(s) },
      records: [],
    });
  const visibility = options?.visibility;
  const prior = journal.records.find((record) => record.messageId === messageId);
  if (prior) {
    if (prior.principal !== messagePrincipal(from) || prior.fingerprint !== fingerprint)
      messageOperationFailure();
    if (visibility === 'session' && prior.visibility !== 'session') {
      prior.visibility = 'session';
      write(m, s, journal);
    }
    return;
  }
  journal.records = journal.records.filter(
    (record) => record.expiresAt === null || Date.parse(record.expiresAt) > now,
  );
  if (journal.records.length >= MESSAGE_OPERATION_LIMITS.records) {
    const index = journal.records.findIndex((record) => record.expiresAt !== null);
    if (index < 0)
      throw refusals.errors.CAPACITY({ message: 'Message evidence capacity reached' });
    journal.records.splice(index, 1);
  }
  journal.records.push({
    messageId,
    principal: messagePrincipal(from),
    fingerprint,
    ...(visibility === 'session' ? { visibility } : {}),
    phase: 'preparing',
    turnId: null,
    continuations: [],
    pendingApprovals: [],
    observedAt: new Date(now).toISOString(),
    expiresAt: null,
  });
  write(m, s, journal);
}

/**
 * Best-effort receipt preparation for inbound peer letters (`managed` / `codex-app`) under
 * `withNativeAdmission`. Never throws into mail delivery when the receipt journal is full or
 * unreadable, while still providing session-visible correlation whenever the journal is healthy.
 */
export function ensurePeerMessageOperation(
  m: MachineConfig,
  s: Session,
  msg: Pick<ChatMessage, 'id' | 'from' | 'to' | 'ts' | 'body' | 'controlFingerprint'>,
  now = Date.now(),
): void {
  if (!isPeerLetterPrincipal(msg.from) || s.registrationGeneration === undefined) return;
  try {
    const existing = readMessageJournal(m, s);
    const prior = existing?.records.find((record) => record.messageId === msg.id);
    if (prior !== undefined) {
      if (prior.principal !== messagePrincipal(msg.from)) return;
      if (prior.visibility !== 'session' && existing !== null) {
        prior.visibility = 'session';
        write(m, s, existing);
      }
      return;
    }
    prepareMessageOperation(m, s, msg.from, msg.id, peerMessageFingerprint(msg), now, {
      visibility: 'session',
    });
    advanceMessageOperation(m, s, msg.id, 'queued', null, now);
  } catch (error) {
    log.warn({
      msg: 'failed to prepare peer letter message operation receipt',
      name: s.name,
      messageId: msg.id,
      error: String(error),
    });
  }
}

/**
 * Best-effort sync of accepted runtime-input continuations into an active message receipt.
 * Preserves existing `pendingApprovals` and only writes when `continuations` grew.
 */
export function syncInputContinuationsBestEffort(
  m: MachineConfig,
  s: Session,
  messageId: string,
  continuations: readonly NativeContinuation[],
): void {
  if (continuations.length === 0) return;
  try {
    const journal = readMessageJournal(m, s);
    const record = journal?.records.find((item) => item.messageId === messageId);
    if (
      !journal ||
      !record ||
      record.turnId === null ||
      record.expiresAt !== null ||
      continuations.length <= record.continuations.length
    ) {
      return;
    }
    projectMessageContinuation(m, s, messageId, {
      continuations: [...continuations],
      pendingApprovals: record.pendingApprovals,
    });
  } catch (error) {
    log.warn({
      msg: 'failed to sync runtime input continuations into message receipt',
      name: s.name,
      messageId,
      error: String(error),
    });
  }
}

/** The receipt of the letter a turn began with, whose end is also the end for a letter that joined it. */
export function messageOfTurn(
  journal: MessageOperationJournal | null,
  turnId: string,
): MessageOperationRecord | undefined {
  return journal?.records.find((record) => record.turnId === turnId);
}

/** Correlation evidence derived from canonical native admissions, never an execution queue. */
export function projectMessageContinuation(
  m: MachineConfig,
  s: Session,
  messageId: string,
  evidence: Pick<MessageOperationRecord, 'continuations' | 'pendingApprovals'>,
): void {
  const journal = readMessageJournal(m, s);
  const record = journal?.records.find((item) => item.messageId === messageId);
  if (!journal || !record || record.expiresAt !== null) return;
  if (record.turnId === null) messageOperationFailure();
  const parents = new Set([record.turnId]);
  for (const continuation of evidence.continuations) {
    if (!parents.has(continuation.parentTurnId) || parents.has(continuation.turnId))
      messageOperationFailure();
    parents.add(continuation.turnId);
  }
  if (
    JSON.stringify(evidence.continuations.slice(0, record.continuations.length)) !==
    JSON.stringify(record.continuations)
  )
    messageOperationFailure();
  if (evidence.pendingApprovals.some((approval) => !parents.has(approval.turnId)))
    messageOperationFailure();
  record.continuations = evidence.continuations;
  record.pendingApprovals = evidence.pendingApprovals;
  record.observedAt = new Date().toISOString();
  write(m, s, journal);
}

export function advanceMessageOperation(
  m: MachineConfig,
  s: Session,
  messageId: string,
  phase: MessageOperationRecord['phase'],
  turnId: string | null = null,
  now = Date.now(),
): void {
  const journal = readMessageJournal(m, s);
  const record = journal?.records.find((item) => item.messageId === messageId);
  // Messages admitted before receipt retention (and peer/CLI messages) have no public binding.
  if (!journal || !record) return;
  if (record.turnId !== null && turnId !== null && record.turnId !== turnId)
    messageOperationFailure();
  if (
    turnId !== null &&
    journal.records.some((item) => item.messageId !== messageId && item.turnId === turnId)
  )
    messageOperationFailure();
  if (record.expiresAt !== null) return;
  if (phase === 'queued' && record.phase !== 'preparing') return;
  if (phase === 'uncertain' && record.turnId !== null) return;
  if (phase === 'admitted' && turnId === null) messageOperationFailure();
  const terminal = phase === 'completed' || phase === 'interrupted' || phase === 'failed';
  if (terminal && turnId === null) messageOperationFailure();
  if (record.phase === phase && (turnId === null || record.turnId === turnId)) return;
  record.phase = phase;
  record.turnId = turnId ?? record.turnId;
  record.observedAt = new Date(now).toISOString();
  record.expiresAt = terminal
    ? new Date(now + MESSAGE_OPERATION_LIMITS.terminalTtlMs).toISOString()
    : null;
  write(m, s, journal);
}

const UNADMITTED_PHASES = new Set<MessageOperationRecord['phase']>([
  'preparing',
  'queued',
  'uncertain',
]);

/**
 * Drop a cancelled letter's pre-admission receipt so `message.operation` does not keep reporting a
 * stale `queued`/`uncertain` state forever (nor consume a non-expiring journal slot).
 *
 * Refuses to remove any record with a bound `turnId` or an admitted/terminal phase.
 */
export function removeUnadmittedMessageOperation(
  m: MachineConfig,
  s: Session,
  messageId: string,
): boolean {
  const journal = readMessageJournal(m, s);
  if (!journal) return false;
  const index = journal.records.findIndex((item) => item.messageId === messageId);
  if (index < 0) return false;
  const record = journal.records[index];
  if (!record || record.turnId !== null || !UNADMITTED_PHASES.has(record.phase))
    return false;
  journal.records.splice(index, 1);
  write(m, s, journal);
  return true;
}

/** Best-effort wrapper for cancellation/reap paths: logs cleanup failures without aborting withdrawal. */
export function removeUnadmittedMessageOperationBestEffort(
  m: MachineConfig,
  s: Session,
  messageId: string,
): void {
  try {
    removeUnadmittedMessageOperation(m, s, messageId);
  } catch (error) {
    log.warn({
      msg: 'failed to remove cancelled message operation receipt',
      name: s.name,
      messageId,
      error: String(error),
    });
  }
}
