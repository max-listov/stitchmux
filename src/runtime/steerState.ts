/** What a mid-turn steer request looks like on disk, and the two ways its record is dropped. Apart from the mailbox that carries it: the registry clears a removed session's record, and the mailbox asks the registry which sessions exist. */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AttachmentReferencesSchema } from '../attachments/reference.ts';
import { STEERING_LIMITS } from '../steering/schema.ts';
import type { MachineConfig, Session } from '../types.ts';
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
