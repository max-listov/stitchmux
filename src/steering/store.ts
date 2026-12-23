import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { lstatExists, readPrivate, writePrivateJson } from '../attachments/files.ts';
import { chatPrincipalKey } from '../chat/identity.ts';
import { type RefusalCode, refusals } from '../control/schema/refusals.ts';
import { managedRuntimeRoot } from '../runtime/status.ts';
import {
  clearRuntimeSteerState,
  clearStaleRuntimeSteerState,
} from '../runtime/steerState.ts';
import {
  privateRuntimeDirectory,
  readPrivateJsonGeneration,
  removePrivateJsonIf,
} from '../runtime/store.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../types.ts';
import {
  STEERING_LIMITS,
  type SteeringInput,
  type SteeringJournal,
  SteeringJournalSchema,
} from './schema.ts';

/** Refuse a steering call with a code from the refusal table and its default sentence. */
export function steeringFailure(code: RefusalCode): never {
  throw refusals.errors[code]();
}

/** Caller holds native admission. No body or provider message is retained in this journal. */
export function readSteeringJournal(m: MachineConfig, s: Session): SteeringJournal {
  const root = managedRuntimeRoot(m, s);
  privateRuntimeDirectory(root);
  const path = join(root, 'steering.json');
  try {
    const value = lstatExists(path)
      ? SteeringJournalSchema.parse(
          JSON.parse(readPrivate(path, STEERING_LIMITS.journalBytes).toString()),
        )
      : SteeringJournalSchema.parse({
          registration: s.registrationGeneration,
          threadId: s.uuid,
          operations: [],
        });
    if (value.registration !== s.registrationGeneration || value.threadId !== s.uuid)
      return steeringFailure('IDENTITY_MISMATCH');
    return value;
  } catch {
    return steeringFailure('STEERING_UNAVAILABLE');
  }
}

/** Which turn every operation that joined a running one joined. Empty when that is not on record:
 *  the journal only tells the two apart, and a conversation is read without it too. */
export function steeredTurns(m: MachineConfig, s: Session): ReadonlyMap<string, string> {
  try {
    return new Map(
      readSteeringJournal(m, s).operations.map(({ receipt }) => [
        receipt.operationId,
        receipt.turnId,
      ]),
    );
  } catch {
    return new Map();
  }
}

export function writeSteeringJournal(
  m: MachineConfig,
  s: Session,
  journal: SteeringJournal,
): void {
  try {
    const value = SteeringJournalSchema.parse(journal);
    if (Buffer.byteLength(JSON.stringify(value)) > STEERING_LIMITS.journalBytes)
      steeringFailure('JOURNAL_CAPACITY');
    writePrivateJson(managedRuntimeRoot(m, s), 'steering.json', value);
  } catch {
    steeringFailure('STEERING_UNAVAILABLE');
  }
}

export function steeringFingerprint(
  principal: ChatPrincipal,
  input: SteeringInput,
): string {
  return createHash('sha256')
    .update(JSON.stringify([chatPrincipalKey(principal), input]))
    .digest('hex');
}

export function steeringBodyDigest(body: string): string {
  return createHash('sha256').update(body.trim()).digest('hex');
}

export function hasStaleSteeringState(m: MachineConfig, s: Session): boolean {
  if (s.registrationGeneration === undefined) return false;
  const path = join(managedRuntimeRoot(m, s), 'steering.json');
  const state = readPrivateJsonGeneration(
    path,
    SteeringJournalSchema,
    STEERING_LIMITS.journalBytes,
    (row) => row.registration,
  );
  return (
    state.status === 'value' &&
    state.generation !== null &&
    state.generation !== s.registrationGeneration
  );
}

export function clearSteeringState(m: MachineConfig, s: Session): void {
  rmSync(join(managedRuntimeRoot(m, s), 'steering.json'), { force: true });
  clearRuntimeSteerState(m, s);
}

/** Remove `steering.json` only when it parses as valid state belonging to another registration. */
export function clearStaleSteeringState(m: MachineConfig, s: Session): boolean {
  const clearedRequest = clearStaleRuntimeSteerState(m, s);
  const currentGeneration = s.registrationGeneration;
  if (currentGeneration === undefined || !hasStaleSteeringState(m, s))
    return clearedRequest;
  return (
    removePrivateJsonIf(
      join(managedRuntimeRoot(m, s), 'steering.json'),
      SteeringJournalSchema,
      STEERING_LIMITS.journalBytes,
      (row) => row.registration !== currentGeneration,
    ).removed || clearedRequest
  );
}
