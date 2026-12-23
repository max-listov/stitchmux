import type { z } from 'zod';
import { stableJson } from '../agent/launch/launchInputs.ts';
import { controlTarget } from '../control/target.ts';
import { isDescendantProcess, processSnapshot } from '../external/processes.ts';
import { withNativeAdmission } from '../runtime/admission.ts';
import { readRuntimeOwnership } from '../runtime/ownership.ts';
import { clearStaleSleepStateIfActive } from '../session/sleep/reconcile.ts';
import { readSleep } from '../session/sleep/store.ts';
import type { MachineConfig } from '../types.ts';
import { delegationRefused } from './refusal.ts';
import { DelegationCancelReceiptSchema, type DelegationCancelSchema } from './schema.ts';
import { readStop, stopDelegationRequest } from './stopRecord.ts';

export async function cancelDelegation(
  m: MachineConfig,
  input: z.infer<typeof DelegationCancelSchema>,
  signal: AbortSignal,
) {
  const s = controlTarget(m, input.target);
  if (
    s.registrationGeneration !== input.registrationGeneration ||
    s.delegation === undefined ||
    stableJson(s.delegation.parent.target) !== stableJson(input.parent.target) ||
    s.delegation.parent.registrationGeneration !== input.parent.registrationGeneration
  )
    delegationRefused('Exact parent and child registrations required');
  const requestId = s.delegation.requestId;
  const held = await withNativeAdmission(m, s, async () => {
    clearStaleSleepStateIfActive(m, s);
    const ownership = readRuntimeOwnership(m, s);
    const sleep = readSleep(m, s);
    const prior = readStop(m, requestId);
    const rows = processSnapshot();
    const ownerLive =
      ownership !== null &&
      rows?.some(
        (row) =>
          row.pid === ownership.owner.pid && row.startTime === ownership.owner.startTime,
      );
    const providerLive =
      ownership !== null &&
      rows?.some(
        (row) =>
          row.pid === ownership.provider.pid &&
          row.startTime === ownership.provider.startTime,
      );
    const current =
      ownership === null || rows === null
        ? []
        : rows.filter(
            (row) =>
              (ownerLive &&
                (row.pid === ownership.owner.pid ||
                  isDescendantProcess(rows, row.pid, ownership.owner.pid))) ||
              (providerLive && row.processGroup === ownership.provider.processGroup),
          );
    const identities = [
      ...(prior?.processes ?? sleep?.proof.processes ?? ownership?.baseline ?? []),
      ...current,
    ].map(({ pid, startTime }) => ({ pid, startTime }));
    const processes = [
      ...new Map(identities.map((row) => [`${row.pid}:${row.startTime}`, row])).values(),
    ];
    // The durable stop survives a caller timeout even when ownership is not readable yet.
    stopDelegationRequest(
      m,
      requestId,
      input.operationId,
      'cancelled',
      processes.length ? processes : undefined,
    );
    return processes;
  });
  if (!held.length)
    delegationRefused('Cancellation pending; owned process evidence is unavailable');
  const deadline = Date.now() + 10000;
  for (;;) {
    signal.throwIfAborted();
    const rows = processSnapshot();
    if (
      rows !== null &&
      held.every(
        (row) =>
          !rows.some((now) => now.pid === row.pid && now.startTime === row.startTime),
      )
    )
      return DelegationCancelReceiptSchema.parse({
        target: input.target,
        registrationGeneration: input.registrationGeneration,
        operationId: input.operationId,
        stopped: true,
      });
    if (Date.now() >= deadline)
      delegationRefused('Cancellation pending; retry exact operation');
    await Bun.sleep(50);
  }
}
