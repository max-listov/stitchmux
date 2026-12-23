/** The record that a delegated child was stopped. Reading it asks nothing of the child's runtime, so whoever only needs to know whether a session may still work reads it here and not through cancel.ts. */

import { join } from 'node:path';
import { z } from 'zod';
import { writePrivateJson } from '../attachments/files.ts';
import { privateRuntimeDirectory, readPrivateJournal } from '../runtime/store.ts';
import type { MachineConfig, Session } from '../types.ts';
import { applicationAuthorityEnded } from './application.ts';

const ProcessIdentitySchema = z
  .object({ pid: z.number().int().positive(), startTime: z.string() })
  .strict();

const StopSchema = z
  .object({
    operationId: z.uuid(),
    reason: z.enum(['cancelled', 'deadline', 'create-aborted']),
    at: z.iso.datetime(),
    processes: z.array(ProcessIdentitySchema).max(256).optional(),
  })
  .strict();

const stopRoot = (m: MachineConfig) => join(m.stateDir, 'control', 'delegation-stops');

const stopName = (requestId: string) => `${z.uuid().parse(requestId)}.json`;

export function readStop(m: MachineConfig, requestId: string) {
  const path = join(stopRoot(m), stopName(requestId));
  const row = readPrivateJournal(path, StopSchema);
  return row;
}

export function delegationStopped(m: MachineConfig, s: Session): boolean {
  if (s.delegation === undefined) return false;
  return (
    (s.delegation.applicationAuthority !== undefined &&
      applicationAuthorityEnded(m, s.delegation.applicationAuthority)) ||
    (s.delegation.deadlineAt !== undefined &&
      Date.now() >= Date.parse(s.delegation.deadlineAt)) ||
    readStop(m, s.delegation.requestId) !== null
  );
}

export function stopDelegationRequest(
  m: MachineConfig,
  requestId: string,
  operationId: string,
  reason: z.infer<typeof StopSchema>['reason'],
  processes?: z.infer<typeof ProcessIdentitySchema>[],
): void {
  const root = stopRoot(m);
  privateRuntimeDirectory(root);
  const prior = readStop(m, requestId);
  writePrivateJson(
    root,
    stopName(requestId),
    StopSchema.parse({
      operationId,
      reason,
      at: prior?.at ?? new Date().toISOString(),
      ...(processes === undefined
        ? prior?.processes === undefined
          ? {}
          : { processes: prior.processes }
        : { processes }),
    }),
  );
}
