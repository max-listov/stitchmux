import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { refusals } from '../../control/schema/refusals.ts';
import { managedRuntimeRoot } from '../../runtime/status.ts';
import {
  privateRuntimeDirectory,
  readPrivateJsonGeneration,
  removePrivateJsonIf,
  sharedPrivateJson,
} from '../../runtime/store.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { atomicWrite } from '../../util/atomic.ts';
import { log } from '../../util/log.ts';
import { type SleepRecord, SleepRecordSchema } from './schema.ts';
import { clearStaleWakeOperations, WAKE_OPERATIONS_FILE } from './wakeStore.ts';

const SLEEP_MAX_BYTES = 65536;
const readSleepRecord = sharedPrivateJson(SleepRecordSchema, SLEEP_MAX_BYTES);
const path = (m: MachineConfig, s: Session) =>
  join(managedRuntimeRoot(m, s), 'sleep.json');

export type SleepRecordInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'current'; readonly record: SleepRecord }
  | { readonly kind: 'stale'; readonly record: SleepRecord }
  | { readonly kind: 'mismatch'; readonly record: SleepRecord }
  | { readonly kind: 'corrupt'; readonly error: Error };

export function inspectSleepRecord(m: MachineConfig, s: Session): SleepRecordInspection {
  const result = readSleepRecord(path(m, s));
  if (result.status === 'missing') return { kind: 'missing' };
  if (result.status === 'invalid') {
    return {
      kind: 'corrupt',
      error: refusals.errors.CORRUPT_STATE({ message: 'Private journal is unreadable' }),
    };
  }
  const row = result.value;
  if (s.registrationGeneration === undefined) {
    return { kind: 'mismatch', record: row };
  }
  if (row.registrationGeneration !== s.registrationGeneration) {
    return { kind: 'stale', record: row };
  }
  // Do not compare `row.target.session` against `s.name`: renaming a sleeping session migrates the
  // runtime directory without rewriting the sleep record, while keeping uuid and generation intact.
  // A threadId mismatch within the same generation is an invariant break, not a prior registration.
  if (row.target.threadId !== s.uuid) {
    return { kind: 'mismatch', record: row };
  }
  return { kind: 'current', record: row };
}

export function readSleep(m: MachineConfig, s: Session): SleepRecord | null {
  const state = inspectSleepRecord(m, s);
  if (state.kind === 'missing') return null;
  if (state.kind === 'current') return state.record;
  if (state.kind === 'stale' || state.kind === 'mismatch') {
    throw refusals.errors.IDENTITY_MISMATCH({ message: 'Sleep registration changed' });
  }
  throw state.error;
}

/**
 * Fault-isolated read for multi-session daemon loops: one corrupt `sleep.json` never aborts
 * siblings. A valid record belonging to a replaced registration returns `null` quietly here so
 * frequent read loops do not spam warnings while the owner cleans it up once.
 */
export function readSleepSafe(m: MachineConfig, s: Session): SleepRecord | null {
  const state = inspectSleepRecord(m, s);
  if (state.kind === 'current') return state.record;
  if (state.kind === 'corrupt') {
    log.warn({
      msg: 'ignoring unreadable sleep record',
      name: s.name,
      err: String(state.error),
    });
  } else if (state.kind === 'mismatch') {
    log.warn({
      msg: 'ignoring unreadable sleep record',
      name: s.name,
      err: String(
        refusals.errors.IDENTITY_MISMATCH({ message: 'Sleep registration changed' }),
      ),
    });
  }
  return null;
}

/** Forget a removed registration's sleep: its record and its wake operations. */
export function clearSleepState(m: MachineConfig, s: Session): void {
  rmSync(path(m, s), { force: true });
  rmSync(join(managedRuntimeRoot(m, s), WAKE_OPERATIONS_FILE), { force: true });
}

export interface ClearStaleSleepResult {
  readonly removedSleep: boolean;
  readonly removedWake: boolean;
  readonly staleGeneration: string | null;
}

/**
 * Remove `sleep.json` and/or `wake-operations.json` only when they parse as valid state of a
 * different registration. Never deletes corrupt files, never touches current-registration state,
 * and is a no-op until `s.registrationGeneration` is assigned.
 */
export function clearStaleSleepState(
  m: MachineConfig,
  s: Session,
): ClearStaleSleepResult {
  const currentGeneration = s.registrationGeneration;
  if (currentGeneration === undefined) {
    return { removedSleep: false, removedWake: false, staleGeneration: null };
  }
  let removedSleep = false;
  let staleGeneration: string | null = null;
  const sleepPath = path(m, s);
  const sleepGen = readPrivateJsonGeneration(
    sleepPath,
    SleepRecordSchema,
    SLEEP_MAX_BYTES,
    (row) => row.registrationGeneration,
  );
  if (
    sleepGen.status === 'value' &&
    sleepGen.generation !== null &&
    sleepGen.generation !== currentGeneration
  ) {
    const removed = removePrivateJsonIf(
      sleepPath,
      SleepRecordSchema,
      SLEEP_MAX_BYTES,
      (row) => row.registrationGeneration !== currentGeneration,
    );
    if (removed.removed && removed.value !== null) {
      removedSleep = true;
      staleGeneration = removed.value.registrationGeneration;
    }
  }
  const removedWakeGen = clearStaleWakeOperations(m, s);
  const removedWake = removedWakeGen !== null;
  staleGeneration ??= removedWakeGen;
  return { removedSleep, removedWake, staleGeneration };
}

export async function writeSleep(
  m: MachineConfig,
  s: Session,
  row: SleepRecord,
): Promise<void> {
  privateRuntimeDirectory(managedRuntimeRoot(m, s));
  await atomicWrite(path(m, s), JSON.stringify(SleepRecordSchema.parse(row)), 0o600);
}

export function sleepRecordBlocksStart(row: SleepRecord | null): boolean {
  return row !== null && row.phase !== 'awake' && row.phase !== 'waking';
}

export function sleepBlocksStart(m: MachineConfig, s: Session): boolean {
  return sleepRecordBlocksStart(readSleepSafe(m, s));
}

export function showsAsSleepingForRecord(
  s: Session,
  running: boolean | null,
  row: SleepRecord | null,
): boolean {
  return !s.archived && running !== true && sleepRecordBlocksStart(row);
}

/**
 * Whether a session is shown as sleeping — the one answer `list`, `fleet`, `whois`, monitoring, the
 * control rows and `inbox` give. A sleep that is requested or done, on a session that is not
 * archived and not running. `waking` is not sleeping: the session is coming up, and a letter to it
 * is held under its own kind until it is awake. A process still tearing down keeps reporting live
 * state rather than a premature sleep.
 */
export function showsAsSleeping(
  m: MachineConfig,
  s: Session,
  running: boolean | null,
): boolean {
  if (s.archived || running === true) return false;
  return showsAsSleepingForRecord(s, running, readSleepSafe(m, s));
}

/** True whenever a sleep record is not settled awake (`requested`, `sleeping`, or `waking`). */
export function sleepUnsettled(m: MachineConfig, s: Session): boolean {
  const row = readSleepSafe(m, s);
  return row !== null && row.phase !== 'awake';
}

/** Read by the owner itself; no process selected by name is ever signalled. */
export function ownerShouldSleep(m: MachineConfig, s: Session): boolean {
  const row = readSleepSafe(m, s);
  return (
    row?.phase === 'requested' &&
    row.proof.processes.some((entry) => entry.pid === process.pid)
  );
}
