import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AttachmentReferencesSchema } from '../attachments/reference.ts';
import { refusals } from '../control/schema/refusals.ts';
import { STEERING_LIMITS } from '../steering/schema.ts';
import type { MachineConfig, Session } from '../types.ts';
import { defineMailbox } from './mailbox.ts';
import { managedRuntimeRoot } from './status.ts';
import { readPrivateJsonGeneration, removePrivateJsonIf } from './store.ts';

/**
 * Durable mailbox carrying an explicit mid-turn steer request from the control plane to the
 * process that owns a live native session (for example an ACP owner holding its stdio transport).
 */
export const RuntimeSteerSchema = z
  .object({
    operationId: z.uuid(),
    generation: z.uuid(),
    turnId: z.string().min(1).max(256),
    body: z.string().max(STEERING_LIMITS.bodyBytes + 4096),
    images: AttachmentReferencesSchema.default([]),
    phase: z.enum(['queued', 'dispatching', 'submitted', 'uncertain', 'rejected']),
    reason: z.string().max(256).nullable().default(null),
  })
  .strict();
export type RuntimeSteer = z.infer<typeof RuntimeSteerSchema>;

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
    if (receipt.phase === 'uncertain') return { phase: 'uncertain', reason: receipt.reason };
    if (receipt.phase === 'rejected') return { phase: 'rejected', reason: receipt.reason };
    return undefined;
  },
  mismatch: () => refusals.errors.IDENTITY_MISMATCH({ message: 'Steering identity changed' }),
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
        throw refusals.errors.IDENTITY_MISMATCH({ message: 'Steering generation changed' });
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

export function clearRuntimeSteerState(m: MachineConfig, s: Session): void {
  rmSync(join(managedRuntimeRoot(m, s), 'steer.json'), { force: true });
}

export function clearStaleRuntimeSteerState(m: MachineConfig, s: Session): boolean {
  const currentGeneration = s.registrationGeneration;
  if (currentGeneration === undefined) return false;
  const path = join(managedRuntimeRoot(m, s), 'steer.json');
  const state = readPrivateJsonGeneration(
    path,
    RuntimeSteerSchema,
    64 * 1024,
    (row) => row.generation,
  );
  if (
    state.status !== 'value' ||
    state.generation === null ||
    state.generation === currentGeneration
  )
    return false;
  return removePrivateJsonIf(
    path,
    RuntimeSteerSchema,
    64 * 1024,
    (row) => row.generation !== currentGeneration,
  ).removed;
}
