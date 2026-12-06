import type { z } from 'zod';
import { readExternalContent, readExternalContentCapabilities } from '../../external/content.ts';
import type {
  ExternalContentReadSchema,
  ExternalContentSelectorSchema,
} from '../../external/contentSchema.ts';
import { readExternalMessage } from '../../external/message.ts';
import type { ExternalMessageReadSchema } from '../../external/messageSchema.ts';
import type { UsageListSchema, UsageReadSchema } from '../../usage/schema.ts';
import { listSessionUsage, readSessionUsage } from '../../usage/service.ts';
import type { DiscoverRootsOptions } from '../../usage/summary/roots.ts';
import { MachineUsageClosedError, MachineUsageService } from '../../usage/summary/service.ts';
import type { MachineUsageSummaryInput } from '../../usage/summarySchema.ts';
import { effectiveMachineConfig } from '../host/profiles.ts';
import { refusals } from '../schema/refusals.ts';
import type { OperationContext } from './context.ts';
import { controlRefusal } from './refusal.ts';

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
      return machineUsage
        .readSummary(current, input, {
          ...(signal ? { signal } : {}),
          ...(discover ? { discover } : {}),
        })
        .catch((error: unknown) => {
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
    },
    externalHistory: (input: z.output<typeof ExternalContentReadSchema>, signal?: AbortSignal) =>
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
    externalMessage: (input: z.output<typeof ExternalMessageReadSchema>, signal?: AbortSignal) =>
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
            const result = await readExternalContentCapabilities(m, input.target, admitted);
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
