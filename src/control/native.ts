import { loadCursors } from '../chat/cursors.ts';
import { managedPeerKey } from '../chat/identity.ts';
import { blockingInbound } from '../chat/inboundHold.ts';
import { nativePickupSettled } from '../chat/pickupSettled.ts';
import { readRuntimeInput } from '../runtime/input.ts';
import { requestRuntimeInterrupt } from '../runtime/interrupt.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import type { MachineConfig, ManagedPeer } from '../types.ts';
import type { ControlPublisher } from './publisher.ts';
import { refusals } from './schema/refusals.ts';
import { ControlWaitResultSchema } from './schema/runtimeOps.ts';
import { controlTarget } from './target.ts';

export async function interruptControlTurn(
  m: MachineConfig,
  target: ManagedPeer,
  generation: string,
  turnId: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const session = controlTarget(m, target);
  if (!hasNativeRuntime(session))
    throw refusals.errors.UNSUPPORTED({
      message: 'Native interruption is unavailable for this runtime',
    });
  // Do NOT hold the global session registry lock while polling the per-session interrupt mailbox
  // (up to 5 s): concurrent `message.send({ defer: false })` and other control calls must remain
  // free to acquire the registry lock without hitting `429 BUSY` / `LOCK_TIMEOUT`.
  await requestRuntimeInterrupt(m, session, generation, turnId, signal);
  return { target, accepted: true } satisfies { target: ManagedPeer; accepted: true };
}

export async function waitControlSession(
  m: MachineConfig,
  publisher: ControlPublisher,
  target: ManagedPeer,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const session = controlTarget(m, target);
  if (!hasNativeRuntime(session))
    throw refusals.errors.UNSUPPORTED({
      message: 'Resident wait requires a native runtime',
    });
  const timeout = AbortSignal.timeout(timeoutMs);
  const startedAt = Date.now();
  const combined = AbortSignal.any([signal, timeout]);
  let state =
    publisher.read().sessions.find((row) => row.identity.session === target.session) ??
    null;
  for await (const snapshot of publisher.subscribe(combined)) {
    signal.throwIfAborted();
    controlTarget(m, target);
    state =
      snapshot.sessions.find((row) => row.identity.session === target.session) ?? null;
    if (
      state?.identity.threadId !== target.threadId ||
      state.availability !== 'live' ||
      Date.parse(state.observedAt) < startedAt
    )
      continue;
    if (state.turn?.status === 'failed')
      return ControlWaitResultSchema.parse({ target, outcome: 'failed', state });
    const now = Date.now();
    const pickup = loadCursors(m).pickups[managedPeerKey(target)];
    const pickupSettled =
      pickup === undefined ||
      nativePickupSettled(
        session,
        pickup,
        readRuntimeInput(m, session),
        readManagedRuntimeStatus(m, session, now),
      );
    if (
      state.state === 'idle' &&
      state.turn?.status !== 'inProgress' &&
      pickupSettled &&
      blockingInbound(m, session, now).length === 0
    ) {
      return ControlWaitResultSchema.parse({
        target,
        outcome: state.turn?.status ?? 'idle',
        state,
      });
    }
  }
  signal.throwIfAborted();
  return ControlWaitResultSchema.parse({
    target,
    outcome: timeout.aborted ? 'timeout' : 'unavailable',
    state,
  });
}
