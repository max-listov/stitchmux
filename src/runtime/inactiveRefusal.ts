import type { AppError } from 'stitchkit/contract';
import { refusals } from '../control/schema/refusals.ts';
import { delegationStopped } from '../delegation/cancel.ts';
import { blockFromOlderVersion, readLifecycleBlockForSession } from '../session/lifecycleBlocks.ts';
import { loadSessions } from '../session/registry.ts';
import { sleepBlocksStart } from '../session/sleep/store.ts';
import type { LifecycleBlock, MachineConfig, Session } from '../types.ts';
import { log } from '../util/log.ts';
import { VERSION } from '../util/version.ts';
import type { ManagedRuntimeRead, ManagedRuntimeSnapshot } from './schema.ts';
import { readManagedRuntimeStatus } from './status.ts';

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Fault-isolated lifecycle block read for refusal classification. A concurrent unlink between
 * existence check and read is silent; a corrupt file logs a warning and degrades instead of
 * masking sleep or runtime availability with a parse exception.
 */
function readLifecycleBlockForSessionSafe(
  m: MachineConfig,
  session: Session,
): LifecycleBlock | null {
  try {
    return readLifecycleBlockForSession(m, session);
  } catch (error) {
    if (isEnoent(error)) return null;
    log.warn({
      msg: 'ignoring unreadable lifecycle block',
      name: session.name,
      err: String(error),
    });
    return null;
  }
}

/**
 * Deterministic refusal for a native session that is intentionally not live (archived, ended
 * delegation, current-version lifecycle block, or sleeping/requested sleep). Returns `null` for
 * transient states such as starting, waking, or a brief heartbeat miss so the caller emits its
 * own retryable fallback.
 */
export function inactiveNativeRefusal(m: MachineConfig, session: Session): AppError | null {
  if (session.archived) return refusals.errors.ARCHIVED({ message: 'The session is archived' });
  if (delegationStopped(m, session))
    return refusals.errors.DELEGATION_REFUSED({ message: 'Delegated work has ended' });
  // Checked before sleep: a failed wake rolls `sleep.json` back to `sleeping` while keeping the
  // lifecycle block on disk, and uses only the catalog message so raw host error text never leaks.
  const block = readLifecycleBlockForSessionSafe(m, session);
  if (block !== null && !blockFromOlderVersion(block, VERSION))
    return refusals.errors.SESSION_BLOCKED();
  if (sleepBlocksStart(m, session)) return refusals.errors.SESSION_SLEEPING();
  return null;
}

/**
 * Throw an exact non-retryable refusal when `session` is archived or its runtime is not live due
 * to an intentional inactive state (delegation ended, current-version lifecycle block, sleeping).
 * Returns the runtime status read so callers do not double-read `status.json`.
 */
export function throwIfInactiveNativeSession(
  m: MachineConfig,
  session: Session,
  read: ManagedRuntimeRead = readManagedRuntimeStatus(m, session),
): ManagedRuntimeRead {
  if (session.archived) throw refusals.errors.ARCHIVED({ message: 'The session is archived' });
  if (read.status !== 'live' || read.snapshot === null) {
    const inactive = inactiveNativeRefusal(m, session);
    if (inactive !== null) throw inactive;
  }
  return read;
}

function findRegisteredSession(m: MachineConfig, session: Session): Session | undefined {
  return loadSessions(m).find(
    (row) => row.name === session.name && row.uuid === session.uuid && row.agent === session.agent,
  );
}

/**
 * Snapshot whether `session` exists in `sessions.json` before entering a polling wait. Synthetic
 * unit tests that bypass `appendSession` return `false` and fall back to the passed `session`.
 */
export function isRegisteredNativeSession(m: MachineConfig, session: Session): boolean {
  return findRegisteredSession(m, session) !== undefined;
}

/**
 * Post-wait re-check after a polling deadline expires: refreshes the registry row if the session
 * was registered at wait entry (surfacing mid-wait `ARCHIVED` or `IDENTITY_MISMATCH`), then throws
 * any intentional inactive refusal.
 */
export function throwIfInactiveNativeSessionAfterWait(
  m: MachineConfig,
  session: Session,
  wasRegistered: boolean,
): void {
  if (!wasRegistered) {
    throwIfInactiveNativeSession(m, session);
    return;
  }
  const current = findRegisteredSession(m, session);
  if (current === undefined)
    throw refusals.errors.IDENTITY_MISMATCH({
      message: 'The session no longer matches its registered identity',
    });
  throwIfInactiveNativeSession(m, current);
}

/**
 * Require a live managed native runtime snapshot for `session`, preferring an exact non-retryable
 * inactive refusal over the caller's transient `fallback`.
 */
export function requireLiveNativeRuntime(
  m: MachineConfig,
  session: Session,
  fallback: (read: ManagedRuntimeRead) => AppError,
): { read: ManagedRuntimeRead; snapshot: ManagedRuntimeSnapshot } {
  const read = throwIfInactiveNativeSession(m, session);
  if (read.status === 'live' && read.snapshot !== null) return { read, snapshot: read.snapshot };
  throw fallback(read);
}
