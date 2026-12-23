import { join } from 'node:path';
import { z } from 'zod';
import { writePrivateJson } from '../../attachments/files.ts';
import { refusals } from '../../control/schema/refusals.ts';
import { managedRuntimeRoot } from '../../runtime/status.ts';
import {
  privateRuntimeDirectory,
  readPrivateJsonGeneration,
  readPrivateJsonState,
  removePrivateJsonIf,
} from '../../runtime/store.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { SleepReceiptSchema } from './schema.ts';

export const WAKE_JOURNAL_CAPACITY = 256;

const WakeOperationSchema = z
  .object({
    operationId: z.uuid(),
    sleepOperationId: z.uuid(),
    mcpOverlayDigest: z.string().min(1).max(128).nullable().optional(),
    envOverlayDigest: z.string().min(1).max(128).nullable().optional(),
    result: SleepReceiptSchema.nullable(),
  })
  .strict();
export type WakeOperation = z.infer<typeof WakeOperationSchema>;
const JournalSchema = z
  .object({
    registrationGeneration: z.uuid(),
    operations: z.array(WakeOperationSchema).max(WAKE_JOURNAL_CAPACITY),
  })
  .strict();

/**
 * Append a new wake operation, evicting stale incomplete entries from prior sleep cycles first and
 * then the oldest completed prior-cycle entry when the journal is full so long-lived sessions never
 * permanently hit `WAKE_CAPACITY`.
 */
export function appendWakeOperation(
  journal: readonly WakeOperation[],
  entry: WakeOperation,
  activeSleepOperationId: string,
): WakeOperation[] | null {
  if (journal.length < WAKE_JOURNAL_CAPACITY) return [...journal, entry];
  let evictIndex = journal.findIndex(
    (item) => item.result === null && item.sleepOperationId !== activeSleepOperationId,
  );
  if (evictIndex === -1) {
    evictIndex = journal.findIndex(
      (item) => item.result !== null && item.sleepOperationId !== activeSleepOperationId,
    );
  }
  if (evictIndex === -1) return null;
  return [...journal.slice(0, evictIndex), ...journal.slice(evictIndex + 1), entry];
}
export const WAKE_OPERATIONS_FILE = 'wake-operations.json';
const WAKE_OPERATIONS_MAX_BYTES = 262144;

export type WakeOperationsInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'current'; readonly operations: WakeOperation[] }
  | { readonly kind: 'stale'; readonly staleGeneration: string }
  | { readonly kind: 'mismatch' }
  | { readonly kind: 'corrupt'; readonly error: Error };

export function inspectWakeOperations(
  m: MachineConfig,
  s: Session,
): WakeOperationsInspection {
  const path = join(managedRuntimeRoot(m, s), WAKE_OPERATIONS_FILE);
  const result = readPrivateJsonState(path, JournalSchema, WAKE_OPERATIONS_MAX_BYTES);
  if (result.status === 'missing') return { kind: 'missing' };
  if (result.status === 'invalid') {
    return {
      kind: 'corrupt',
      error: refusals.errors.CORRUPT_STATE({ message: 'Private journal is unreadable' }),
    };
  }
  if (s.registrationGeneration === undefined) {
    return { kind: 'mismatch' };
  }
  if (result.value.registrationGeneration !== s.registrationGeneration) {
    return { kind: 'stale', staleGeneration: result.value.registrationGeneration };
  }
  return { kind: 'current', operations: result.value.operations };
}

export function hasStaleWakeOperations(m: MachineConfig, s: Session): boolean {
  if (s.registrationGeneration === undefined) return false;
  const path = join(managedRuntimeRoot(m, s), WAKE_OPERATIONS_FILE);
  const state = readPrivateJsonGeneration(
    path,
    JournalSchema,
    WAKE_OPERATIONS_MAX_BYTES,
    (row) => row.registrationGeneration,
  );
  return (
    state.status === 'value' &&
    state.generation !== null &&
    state.generation !== s.registrationGeneration
  );
}

/**
 * Remove `wake-operations.json` only when it parses as valid state of another registration and
 * still has the same `statStamp` at unlink time. Returns the removed stale generation or `null`.
 */
export function clearStaleWakeOperations(m: MachineConfig, s: Session): string | null {
  const currentGeneration = s.registrationGeneration;
  if (currentGeneration === undefined || !hasStaleWakeOperations(m, s)) return null;
  const path = join(managedRuntimeRoot(m, s), WAKE_OPERATIONS_FILE);
  const removed = removePrivateJsonIf(
    path,
    JournalSchema,
    WAKE_OPERATIONS_MAX_BYTES,
    (row) => row.registrationGeneration !== currentGeneration,
  );
  return removed.removed && removed.value !== null
    ? removed.value.registrationGeneration
    : null;
}

export function readWakeOperations(m: MachineConfig, s: Session): WakeOperation[] {
  const state = inspectWakeOperations(m, s);
  if (state.kind === 'missing') return [];
  if (state.kind === 'current') return state.operations;
  if (state.kind === 'stale' || state.kind === 'mismatch') {
    throw refusals.errors.IDENTITY_MISMATCH({ message: 'Wake registration changed' });
  }
  throw state.error;
}
export function writeWakeOperations(
  m: MachineConfig,
  s: Session,
  rows: Array<z.infer<typeof WakeOperationSchema>>,
): void {
  privateRuntimeDirectory(managedRuntimeRoot(m, s));
  writePrivateJson(
    managedRuntimeRoot(m, s),
    WAKE_OPERATIONS_FILE,
    JournalSchema.parse({
      registrationGeneration: s.registrationGeneration,
      operations: rows,
    }),
  );
}
