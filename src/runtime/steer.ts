import { refusals } from '../control/schema/refusals.ts';
import type { MachineConfig, Session } from '../types.ts';
import { defineMailbox } from './mailbox.ts';
import { type RuntimeSteer, RuntimeSteerSchema } from './steerState.ts';

export type RuntimeSteerOutcome =
  | { readonly phase: 'submitted' }
  | { readonly phase: 'uncertain'; readonly reason: string | null }
  | { readonly phase: 'rejected'; readonly reason: string | null };

const mailbox = defineMailbox<RuntimeSteer, RuntimeSteerOutcome>({
  file: 'steer',
  schema: RuntimeSteerSchema,
  identity: (receipt) => receipt.operationId,
  pollMs: 25,
  deadlineMs: 10_000,
  settle: (receipt) => {
    if (receipt.phase === 'submitted') return { phase: 'submitted' };
    if (receipt.phase === 'uncertain')
      return { phase: 'uncertain', reason: receipt.reason };
    if (receipt.phase === 'rejected')
      return { phase: 'rejected', reason: receipt.reason };
    return undefined;
  },
  mismatch: () =>
    refusals.errors.IDENTITY_MISMATCH({ message: 'Steering identity changed' }),
});

export const readRuntimeSteer = (m: MachineConfig, s: Session) => mailbox.read(m, s);
export const writeRuntimeSteer = (m: MachineConfig, s: Session, value: RuntimeSteer) =>
  mailbox.write(m, s, value);

export async function requestRuntimeSteer(
  m: MachineConfig,
  s: Session,
  input: {
    readonly operationId: string;
    readonly generation: string;
    readonly turnId: string;
    readonly body: string;
    readonly images: RuntimeSteer['images'];
  },
  signal: AbortSignal,
): Promise<RuntimeSteerOutcome> {
  return mailbox.request(
    m,
    s,
    input.operationId,
    (generation) => {
      if (generation !== input.generation)
        throw refusals.errors.IDENTITY_MISMATCH({
          message: 'Steering generation changed',
        });
      return {
        operationId: input.operationId,
        generation: input.generation,
        turnId: input.turnId,
        body: input.body,
        images: [...input.images],
        phase: 'queued',
        reason: null,
      };
    },
    signal,
  );
}
