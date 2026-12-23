import type { ChatPrincipal, MachineConfig } from '../../types.ts';
import {
  adoptExternalControl,
  discoverExternalControl,
  type ExternalControlDependencies,
} from '../adopt.ts';
import { effectiveMachineConfig } from '../host/profileConfig.ts';
import type {
  ExternalAdoptRequest,
  ExternalDiscoverRequest,
} from '../schema/externalAdopt.ts';
import type { OperationContext } from './context.ts';
import {
  admissionTimeoutMs,
  controlRefusal,
  innerBudget,
  innerBudgetMs,
  type RemainingBudget,
} from './refusal.ts';

const EXTERNAL_DISCOVER_TIMEOUT_MS = 15_000;
const EXTERNAL_ADOPT_TIMEOUT_MS = 30_000;

export interface ExternalOperationsOptions {
  currentMachine?: () => MachineConfig;
  deps?: ExternalControlDependencies;
}

/** Explicit host-local external session discovery and adoption operations. */
export function externalOperations(
  context: OperationContext,
  options: ExternalOperationsOptions = {},
) {
  const { m, publisher, mutations, reads, dependencies } = context;
  const currentMachine = options.currentMachine;
  const sharedDeps: ExternalControlDependencies = {
    ...(currentMachine === undefined ? {} : { currentMachine }),
    ...options.deps,
  };
  return {
    externalDiscover: async (
      input: ExternalDiscoverRequest,
      principal: ChatPrincipal,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) => {
      const timeoutMs = admissionTimeoutMs(
        EXTERNAL_DISCOVER_TIMEOUT_MS,
        remainingTimeoutMs,
      );
      return reads
        .run(
          undefined,
          ({ signal: admitted }) =>
            discoverExternalControl(m, input, principal, admitted, sharedDeps),
          {
            ...(signal ? { signal } : {}),
            timeoutMs,
          },
        )
        .catch(controlRefusal);
    },
    externalAdopt: async (
      input: ExternalAdoptRequest,
      principal: ChatPrincipal,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) => {
      const timeoutMs = admissionTimeoutMs(EXTERNAL_ADOPT_TIMEOUT_MS, remainingTimeoutMs);
      const remaining = innerBudget(Date.now() + timeoutMs);
      const key = `external-adopt:${input.provider}:${input.threadId.toLowerCase()}`;
      return mutations
        .run(
          key,
          async ({ signal: admitted }) => {
            const innerMs = innerBudgetMs(timeoutMs, remaining);
            const { session, receipt } = await adoptExternalControl(
              m,
              input,
              principal,
              admitted,
              innerMs,
              sharedDeps,
            );
            const effectiveM = effectiveMachineConfig(m, currentMachine);
            publisher.upsertNativeSession(effectiveM, session);
            dependencies.wakeObservation?.();
            return receipt;
          },
          {
            ...(signal ? { signal } : {}),
            timeoutMs,
          },
        )
        .catch(controlRefusal);
    },
  };
}
