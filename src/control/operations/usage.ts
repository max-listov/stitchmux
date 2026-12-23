import type { z } from 'zod';
import {
  readExternalContent,
  readExternalContentCapabilities,
} from '../../external/content.ts';
import type {
  ExternalContentReadSchema,
  ExternalContentSelectorSchema,
} from '../../external/contentSchema.ts';
import { readExternalMessage } from '../../external/message.ts';
import type { ExternalMessageReadSchema } from '../../external/messageSchema.ts';
import { loadSessions } from '../../session/registry.ts';
import type { MachineConfig } from '../../types.ts';
import type { MachineUsagePaceInput } from '../../usage/paceSchema.ts';
import type { UsageListSchema, UsageReadSchema } from '../../usage/schema.ts';
import { listSessionUsage, readSessionUsage } from '../../usage/service.ts';
import type { PaceSession } from '../../usage/summary/pace.ts';
import {
  PeerUsageError,
  readPeerUsagePace,
  readPeerUsageSummary,
} from '../../usage/summary/peer.ts';
import type { DiscoverRootsOptions } from '../../usage/summary/roots.ts';
import {
  MachineUsageClosedError,
  MachineUsageService,
} from '../../usage/summary/service.ts';
import {
  type MachineUsageSummaryInput,
  MachineUsageSummaryInputSchema,
} from '../../usage/summarySchema.ts';
import { effectiveMachineConfig } from '../host/profileConfig.ts';
import { refusals } from '../schema/refusals.ts';
import type { OperationContext } from './context.ts';
import { controlRefusal } from './refusal.ts';

/** Why a machine could not say what it used, in the refusals of the wire. */
function refusing<T>(reading: Promise<T>, signal?: AbortSignal): Promise<T> {
  return reading.catch((error: unknown) => {
    if (error instanceof PeerUsageError && !signal?.aborted) {
      const refuse = error.unknownMachine
        ? refusals.errors.NOT_FOUND
        : refusals.errors.UNAVAILABLE;
      throw refuse({ message: error.message });
    }
    if (error instanceof MachineUsageClosedError) {
      throw refusals.errors.UNAVAILABLE({ message: 'Control is draining' });
    }
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw refusals.errors.CANCELLED({ message: 'Usage summary request was cancelled' });
    }
    if (
      error instanceof Error &&
      (error.message.includes('Expected since < until') ||
        error.message.includes('Requested window exceeds resolution limit'))
    ) {
      throw refusals.errors.INVALID_INPUT({ message: error.message });
    }
    return controlRefusal(error);
  });
}

/** Which session each stored conversation is, by the id its own provider gave it. */
const conversations = (m: MachineConfig): PaceSession[] =>
  loadSessions(m).map((s) => ({
    name: s.name,
    provider: s.agent,
    conversation: s.nativeSession?.id ?? s.uuid,
  }));

/** Usage and the external inventory: reads of what exists and what it cost. */
export function usageOperations(context: OperationContext) {
  const { m, external, reads, dependencies } = context;
  const machineUsage = context.machineUsage ?? new MachineUsageService();
  return {
    usage: (input: z.output<typeof UsageReadSchema>, signal?: AbortSignal) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) =>
            readSessionUsage(m, input.address, input.query, false, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 6_000,
          },
        )
        .catch(controlRefusal),
    usageList: (input: z.output<typeof UsageListSchema>, signal?: AbortSignal) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) =>
            listSessionUsage(
              m,
              input.query,
              input.cursor,
              input.limit,
              external.read().sessions.map((s) => s.identity.threadId),
              admitted,
            ),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 6_000,
          },
        )
        .catch(controlRefusal),
    usageSummary: (
      input: MachineUsageSummaryInput,
      signal?: AbortSignal,
      discover?: DiscoverRootsOptions,
    ) => {
      const current = effectiveMachineConfig(m, dependencies.currentMachine);
      const reading =
        input.machine === undefined || input.machine === current.rcPrefix
          ? machineUsage.readSummary(current, input, {
              ...(signal ? { signal } : {}),
              ...(discover ? { discover } : {}),
            })
          : readPeerUsageSummary(
              current,
              input.machine,
              MachineUsageSummaryInputSchema.parse(input),
              { runPeer: dependencies.runPeer, signal },
            );
      return refusing(reading, signal);
    },
    usagePace: (
      input: MachineUsagePaceInput,
      signal?: AbortSignal,
      discover?: DiscoverRootsOptions,
    ) => {
      const current = effectiveMachineConfig(m, dependencies.currentMachine);
      return refusing(
        input.machine === undefined || input.machine === current.rcPrefix
          ? machineUsage.readPace(current, conversations(current), {
              ...(signal ? { signal } : {}),
              ...(discover ? { discover } : {}),
            })
          : readPeerUsagePace(current, input.machine, {
              runPeer: dependencies.runPeer,
              signal,
            }),
        signal,
      );
    },
    externalHistory: (
      input: z.output<typeof ExternalContentReadSchema>,
      signal?: AbortSignal,
    ) =>
      reads
        .run(
          undefined,
          async ({ signal: admitted }) => {
            dependencies.assertExternalConfig?.();
            const result = await readExternalContent(m, input, admitted);
            dependencies.assertExternalConfig?.();
            return result;
          },
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 6_000,
          },
        )
        .catch(controlRefusal),
    externalMessage: (
      input: z.output<typeof ExternalMessageReadSchema>,
      signal?: AbortSignal,
    ) =>
      reads
        .run(
          undefined,
          async ({ signal: admitted }) => {
            dependencies.assertExternalConfig?.();
            const result = await readExternalMessage(m, input, admitted);
            dependencies.assertExternalConfig?.();
            return result;
          },
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 6_000,
          },
        )
        .catch(controlRefusal),
    externalCapabilities: (
      input: z.output<typeof ExternalContentSelectorSchema>,
      signal?: AbortSignal,
    ) =>
      reads
        .run(
          undefined,
          async ({ signal: admitted }) => {
            dependencies.assertExternalConfig?.();
            const result = await readExternalContentCapabilities(
              m,
              input.target,
              admitted,
            );
            dependencies.assertExternalConfig?.();
            return result;
          },
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 6_000,
          },
        )
        .catch(controlRefusal),
  };
}
