import type { z } from 'zod';
import type { controlContract } from '../../src/control/schema/contract.ts';
import { refusals } from '../../src/control/schema/refusals.ts';
import type { ManagedPeer } from '../../src/types.ts';
import { ago, controlRow, type Invented, peerOf } from './data.ts';
import { LiveFleet } from './live.ts';

type Endpoints = typeof controlContract.endpoints;
export type Output<K extends keyof Endpoints> = z.output<Endpoints[K]['output']>;

export const live = new LiveFleet();
export const removed = new Set<string>();
export const sleepUntil = (minutes: number) => ago(-minutes);

/** The daemon refuses an identity that is not exactly the registered one, and so does this. */
export function at(target: ManagedPeer): Invented {
  const session = live.sessions.get(target.session);
  if (
    !session ||
    removed.has(session.name) ||
    peerOf(session).threadId !== target.threadId
  )
    throw refusals.errors.IDENTITY_MISMATCH({
      message: 'The exact managed session is unavailable',
    });
  return session;
}
export const all = () =>
  [...live.sessions.values()].filter((session) => !removed.has(session.name));
export const registration = (session: Invented) =>
  controlRow(session).registrationGeneration ?? '';
export const accepted = (target: ManagedPeer) => ({ target, accepted: true as const });
