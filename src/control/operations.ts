import { type ApplicationAdmission, createBoundedAdmission } from 'stitchkit/application';
import type { z } from 'zod';
import type { ExternalStatusPublisher } from '../external/residentPublisher.ts';
import type { MachineConfig } from '../types.ts';
import { MachineUsageService } from '../usage/summary/service.ts';
import { effectiveMachineConfig } from './host/profileConfig.ts';
import { HostCatalogCache } from './modelCatalogCache.ts';
import { readControlModels } from './models.ts';
import { attachmentOperations } from './operations/attachment.ts';
import type {
  ControlOperationDependencies,
  OperationContext,
} from './operations/context.ts';
import { conversationOperations } from './operations/conversation.ts';
import { externalOperations } from './operations/external.ts';
import { readingOperations } from './operations/reading.ts';
import { controlRefusal } from './operations/refusal.ts';
import { sessionOperations } from './operations/session.ts';
import { usageOperations } from './operations/usage.ts';
import { withWaitingQueue } from './operations/waitingAdmission.ts';
import type { ControlPublisher } from './publisher.ts';
import type { PerformanceConfigureSchema } from './schema/performance.ts';
import { refusals } from './schema/refusals.ts';
import { interruptTerminalTurn } from './terminalInterrupt.ts';
import { chooseTerminalModel } from './terminalModel.ts';
import { TerminalPrompts } from './terminalPrompt.ts';

/**
 * One domain operation surface shared by local IPC and declared-service ingress.
 * Admission is created once here, so adding a transport cannot add capacity or a writer.
 */
const UNMEASURED = new Set(['performance', 'performanceConfigure']);
/** Reads that may wait for a slot at once; past it a read is refused `BUSY` at once. */
const READS_WAITING = 64;

export function createControlOperations(
  m: MachineConfig,
  publisher: ControlPublisher,
  external: ExternalStatusPublisher,
  upstream?: ApplicationAdmission,
  dependencies: ControlOperationDependencies = {},
) {
  const mutations = createBoundedAdmission({
    ...(upstream ? { upstream } : {}),
    policy: { global: { maxConcurrent: 8 }, perKey: { maxConcurrent: 1, maxKeys: 256 } },
  });
  const waits = createBoundedAdmission({
    ...(upstream ? { upstream } : {}),
    policy: { global: { maxConcurrent: 16 } },
  });
  // Four reads run at once; the next ones wait their turn instead of being refused (see
  // `waitingAdmission.ts`), up to READS_WAITING and within each caller's own budget.
  const reads = withWaitingQueue(
    createBoundedAdmission({
      ...(upstream ? { upstream } : {}),
      policy: { global: { maxConcurrent: 4 } },
    }),
    { maxWaiting: READS_WAITING },
  );
  // The host catalog outlives the call that asked for it; see `modelCatalogCache.ts`.
  const catalog = new HostCatalogCache((input, signal) =>
    readControlModels(
      effectiveMachineConfig(m, dependencies.currentMachine),
      input,
      signal,
    ),
  );
  const machineUsage = new MachineUsageService(dependencies.prices);
  const context: OperationContext = {
    m,
    publisher,
    external,
    mutations,
    waits,
    reads,
    catalog,
    machineUsage,
    dependencies,
  };
  const terminalPrompts = new TerminalPrompts(m);
  const operations = {
    performance: () => {
      const profile = dependencies.performance;
      if (!profile)
        throw refusals.errors.UNAVAILABLE({
          message: 'Daemon performance collection is unavailable',
        });
      return profile.snapshot();
    },
    performanceConfigure: (
      input: z.infer<typeof PerformanceConfigureSchema>,
      signal?: AbortSignal,
    ) =>
      mutations
        .run(
          'daemon/performance',
          () => {
            const profile = dependencies.performance;
            if (!profile)
              throw refusals.errors.UNAVAILABLE({
                message: 'Daemon performance collection is unavailable',
              });
            profile.start(input.enabled, input.reset);
            return profile.snapshot();
          },
          { ...(signal ? { signal } : {}), timeoutMs: 5_000 },
        )
        .catch(controlRefusal),
    terminalPrompt: (input: Parameters<TerminalPrompts['read']>[0]) =>
      terminalPrompts.read(input),
    terminalRespond: (
      input: Parameters<TerminalPrompts['respond']>[0],
      signal?: AbortSignal,
    ) =>
      mutations.run(
        input.target.session,
        ({ signal: admitted }) => terminalPrompts.respond(input, admitted),
        { ...(signal ? { signal } : {}), timeoutMs: 5_000 },
      ),
    terminalModel: (
      input: Parameters<typeof chooseTerminalModel>[1],
      signal?: AbortSignal,
    ) =>
      mutations.run(
        input.target.session,
        ({ signal: admitted }) => chooseTerminalModel(m, input, admitted),
        { ...(signal ? { signal } : {}), timeoutMs: 25_000 },
      ),
    terminalInterrupt: (
      input: Parameters<typeof interruptTerminalTurn>[1],
      signal?: AbortSignal,
    ) =>
      mutations.run(
        input.target.session,
        ({ signal: admitted }) => interruptTerminalTurn(m, input, admitted),
        { ...(signal ? { signal } : {}), timeoutMs: 12_000 },
      ),
    ...usageOperations(context),
    ...externalOperations(
      context,
      dependencies.currentMachine === undefined
        ? {}
        : { currentMachine: dependencies.currentMachine },
    ),
    ...readingOperations(context),
    ...conversationOperations(context),
    ...attachmentOperations(context),
    ...sessionOperations(context),
  };
  // Wrapped once, here, rather than on every property read. The two performance operations read and
  // configure the measurement itself and stay outside it.
  const measure = dependencies.measure;
  for (const [key, operation] of measure ? Object.entries(operations) : []) {
    if (typeof operation !== 'function' || UNMEASURED.has(key)) continue;
    Object.defineProperty(operations, key, {
      value: (...args: unknown[]) =>
        measure?.(`control/${key}`, () => Reflect.apply(operation, operations, args)),
    });
  }
  return { operations, mutations, waits, reads, catalog, machineUsage };
}

export type ControlOperations = ReturnType<typeof createControlOperations>['operations'];
