import type { Session } from '../types.ts';

type Held = Pick<Session, 'uuid' | 'agent' | 'registrationGeneration' | 'nativeSession'>;

/**
 * What a native runtime's writer finds when it re-reads its registration.
 *
 * `ended`: the session was archived or removed. That is how a session is stopped, so the writer
 * stops and nothing failed — archiving a session a moment after creating it used to leave a
 * runtime failure behind, because the writer read the archive before it was told to stop.
 * `changed`: another registration holds the name; writing on would put two writers on one
 * conversation, and that is a failure.
 */
export function registrationVerdict(
  current: Session | undefined,
  held: Held,
): 'current' | 'ended' | 'changed' {
  if (current === undefined || current.archived) return 'ended';
  if (
    current.uuid !== held.uuid ||
    current.agent !== held.agent ||
    current.registrationGeneration !== held.registrationGeneration ||
    current.nativeSession?.id !== held.nativeSession?.id
  )
    return 'changed';
  return 'current';
}
