import { inputTurnId, type RuntimeInput } from '../runtime/input.ts';
import type { ManagedRuntimeRead } from '../runtime/schema.ts';
import type { ChatCursors, Session } from '../types.ts';

/**
 * Single source of truth for whether an armed native pickup's own turn has already reached a
 * terminal state and returned the runtime to `idle`.
 *
 * Shared by both delivery reaping (`deliverNativeRuntimePending`) and idle gates
 * (`blockingInbound` / `requireNativeIdle`) so a caller observing `terminal` in `native.read` or
 * `watchNative` is never rejected with a stale `409 NOT_IDLE` while waiting for the daemon's
 * periodic delivery pass to delete `cursors.pickups[key]`.
 */
export function nativePickupSettled(
  s: Session,
  pickup: NonNullable<ChatCursors['pickups'][string]>,
  input: RuntimeInput | null,
  read: ManagedRuntimeRead,
): boolean {
  if (read.status !== 'live' || read.snapshot === null || read.snapshot.state !== 'idle')
    return false;
  if (
    input === null ||
    input.messageId !== pickup.messageId ||
    input.phase !== 'accepted'
  )
    return false;
  if (input.terminal !== undefined) return true;
  if (s.agent === 'custom') return false;
  const turn = read.snapshot.turn;
  if (turn === null || turn.status === 'inProgress') return false;
  const turnId = inputTurnId(input);
  const currentTurnId = input.continuations.at(-1)?.turnId ?? turnId;
  if (turn.id === currentTurnId) return true;
  // A later turn (such as an autonomous background-task wakeup) that started strictly after this
  // pickup was injected and has finished proves the earlier turn already ended even when the
  // runtime did not record `input.terminal`.
  if (turn.startedAt === null) return false;
  const turnStarted = Date.parse(turn.startedAt);
  const injected = Date.parse(pickup.injectedAt);
  return (
    Number.isFinite(turnStarted) && Number.isFinite(injected) && turnStarted > injected
  );
}
