import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readOwnedCodexStatus } from '../agent/codex/owned/status.ts';
import type { MachineConfig, Session } from '../types.ts';
import { readAt } from '../util/readAt.ts';
import { NATIVE_RUNTIME_MAX_BYTES, normalizeNativeAccount } from './projectionSchema.ts';
import {
  type ManagedRuntimeRead,
  type ManagedRuntimeSnapshot,
  ManagedRuntimeSnapshotSchema,
} from './schema.ts';
import { RuntimeStatusWriter, validateRuntimeLiveness } from './statusFile.ts';
import { readPrivateJson, sharedPrivateJson } from './store.ts';

export function managedRuntimeRoot(
  m: Pick<MachineConfig, 'stateDir'>,
  s: Pick<Session, 'name' | 'uuid'>,
): string {
  const key = createHash('sha256')
    .update(JSON.stringify([s.name, s.uuid]))
    .digest('hex')
    .slice(0, 32);
  return join(m.stateDir, 'native-runtime', key);
}

/**
 * The lock a native owner process holds for its whole life. Taking it proves that no owner of this
 * session is running — the only safe moment to change what the next owner opens with.
 */
export function nativeOwnerLockPath(
  m: Pick<MachineConfig, 'stateDir'>,
  s: Pick<Session, 'name' | 'uuid'>,
): string {
  return join(managedRuntimeRoot(m, s), 'owner.lock');
}

/** Read the last on-disk snapshot for this exact session regardless of liveness (for startup recovery). */
export function readPriorManagedRuntimeSnapshot(
  m: MachineConfig,
  s: Session,
): ManagedRuntimeSnapshot | null {
  const snapshot = readPrivateJson(
    join(managedRuntimeRoot(m, s), 'status.json'),
    ManagedRuntimeSnapshotSchema,
    NATIVE_RUNTIME_MAX_BYTES,
  );
  if (
    snapshot === null ||
    snapshot.provider !== s.agent ||
    snapshot.machine !== m.rcPrefix ||
    snapshot.session !== s.name ||
    snapshot.threadId !== s.uuid ||
    snapshot.registrationGeneration !== s.registrationGeneration ||
    snapshot.nativeSession?.id !== s.nativeSession?.id ||
    snapshot.nativeSession?.runtime !== s.agent
  )
    return null;
  const account =
    snapshot.account === undefined ? undefined : normalizeNativeAccount(snapshot.account);
  return account === undefined || account === null || account === snapshot.account
    ? snapshot
    : { ...snapshot, account };
}

const readSnapshot = sharedPrivateJson(
  ManagedRuntimeSnapshotSchema,
  NATIVE_RUNTIME_MAX_BYTES,
);

export function readManagedRuntimeStatus(
  m: MachineConfig,
  s: Session,
  now?: number,
): ManagedRuntimeRead {
  if (s.agent === 'codex') return readOwnedCodexStatus(m, s, now);
  const read = readSnapshot(join(managedRuntimeRoot(m, s), 'status.json'));
  if (read.status !== 'value')
    return {
      protocol: 1,
      status: 'unavailable',
      reason: read.status,
      snapshot: null,
      retained: null,
    };
  const snapshot = read.value;
  const preAdmissionStarting =
    snapshot.connected === false &&
    snapshot.reason === 'starting' &&
    s.nativeSession === undefined &&
    snapshot.nativeSession === undefined;
  const nativeSessionMatches =
    preAdmissionStarting ||
    (snapshot.nativeSession?.id === s.nativeSession?.id &&
      snapshot.nativeSession?.runtime === s.agent);
  if (
    snapshot.provider !== s.agent ||
    snapshot.machine !== m.rcPrefix ||
    snapshot.session !== s.name ||
    snapshot.threadId !== s.uuid ||
    snapshot.registrationGeneration !== s.registrationGeneration ||
    !nativeSessionMatches
  )
    return {
      protocol: 1,
      status: 'unavailable',
      reason: 'identity-mismatch',
      snapshot: null,
      retained: null,
    };
  return validateRuntimeLiveness(snapshot, readAt(now));
}

/** The status writer for the runtimes whose state lives under `managedRuntimeRoot`. */
export class ManagedRuntimeStatusWriter extends RuntimeStatusWriter<ManagedRuntimeSnapshot> {
  constructor(m: MachineConfig, session: Session) {
    super(
      join(managedRuntimeRoot(m, session), 'status.json'),
      ManagedRuntimeSnapshotSchema,
    );
  }
}
