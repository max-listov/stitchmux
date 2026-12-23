import type { z } from 'zod';
import { chatPrincipalKey, managedPeer } from '../../chat/identity.ts';
import { ChatPrincipalSchema } from '../../chat/identitySchema.ts';
import { cancelDelegation } from '../../delegation/cancel.ts';
import type { DelegationCancelSchema } from '../../delegation/schema.ts';
import { stopControlBackgroundTask } from '../../runtime/backgroundProcesses.ts';
import { readRuntimeCatalog } from '../../runtime/catalog.ts';
import { typeKeys } from '../../session/keys.ts';
import {
  removeRegisteredSession,
  restartSession,
  stopSession,
} from '../../session/lifecycle.ts';
import { clearLifecycleBlock } from '../../session/lifecycleBlocks.ts';
import {
  loadSessions,
  setSessionChatEnabled,
  setSessionPinned,
} from '../../session/registry.ts';
import { withSessionRegistryLock } from '../../session/registryLock.ts';
import { renameRegisteredSession } from '../../session/rename.ts';
import { sleepIdleSessions } from '../../session/sleep/autoSleep.ts';
import { assertSleepTarget, sleepSession } from '../../session/sleep/operations.ts';
import { idleProof } from '../../session/sleep/proof.ts';
import type {
  PinRequestSchema,
  SleepIdleRequestSchema,
  SleepRequestSchema,
  SleepTargetSchema,
  WakeRequestSchema,
} from '../../session/sleep/schema.ts';
import { sleepUnsettled } from '../../session/sleep/store.ts';
import { wakeSession, wakeSleepingSession } from '../../session/sleep/wake.ts';
import { startSession } from '../../session/start.ts';
import type { ChatPrincipal } from '../../types.ts';
import { archiveControlSession } from '../archive.ts';
import {
  controlMcpServer,
  readControlCommands,
  readControlMcpServers,
  rewindControlFiles,
  runControlCommand,
  setControlPermissionMode,
} from '../command.ts';
import { settledCreateRequest } from '../createReceipts.ts';
import { readControlDirectoryWithin } from '../directoryDeadline.ts';
import { resolveDirectoryWorkspacesForGrant } from '../grants/policy.ts';
import { effectiveMachineConfig } from '../host/profileConfig.ts';
import { createControlSession } from '../lifecycle.ts';
import { acceptControlMessage } from '../message.ts';
import { readControlModels } from '../models.ts';
import { interruptControlTurn, waitControlSession } from '../native.ts';
import { readControlNative, respondControlNative } from '../nativeFeed.ts';
import { readControlPermission, updateControlPermission } from '../permission.ts';
import type { ControlTargetSchema } from '../schema/core.ts';
import type { ControlDirectoryReadSchema } from '../schema/directory.ts';
import type {
  ControlInterruptSchema,
  ControlKeysSchema,
  ControlMessageSchema,
} from '../schema/message.ts';
import type { ControlModelsReadSchema } from '../schema/model.ts';
import type {
  ControlNativeReadSchema,
  ControlNativeResponseSchema,
} from '../schema/native.ts';
import { refusals } from '../schema/refusals.ts';
import type {
  ControlBackgroundStopSchema,
  ControlCommandsReadSchema,
  ControlMcpControlSchema,
  ControlMcpReadSchema,
  ControlPermissionModeSchema,
  ControlPermissionReadSchema,
  ControlPermissionUpdateSchema,
  ControlRewindSchema,
  ControlRunCommandSchema,
  ControlWaitSchema,
} from '../schema/runtimeOps.ts';
import type { ControlCreateSchema, ControlRenameSchema } from '../schema/session.ts';
import type { SessionChatRequestSchema } from '../schema/sessionChat.ts';
import { controlTarget } from '../target.ts';
import type { OperationContext } from './context.ts';
import {
  admissionTimeoutMs,
  controlRefusal,
  innerBudget,
  type RemainingBudget,
  sleepIdleBudgetMs,
} from './refusal.ts';

type TargetInput = z.output<typeof ControlTargetSchema>;
type CreateInput = z.output<typeof ControlCreateSchema>;
type MessageInput = z.output<typeof ControlMessageSchema>;
type InterruptInput = z.output<typeof ControlInterruptSchema>;
type KeysInput = z.output<typeof ControlKeysSchema>;
type NativeReadInput = z.output<typeof ControlNativeReadSchema>;
type NativeResponseInput = z.output<typeof ControlNativeResponseSchema>;
type ModelsReadInput = z.output<typeof ControlModelsReadSchema>;
type WaitInput = z.output<typeof ControlWaitSchema>;

/** Caller budget for one bounded provider model-catalog read (inside the 10 s contract timeout). */
export const CONTROL_MODELS_CALL_BUDGET_MS = 8_000;

/** Managed sessions and their runtimes: inventory, lifecycle, native state, models, commands, permissions, MCP, rewind, responses and waiting. */
export function sessionOperations(context: OperationContext) {
  const { m, publisher, external, mutations, waits, reads, catalog, dependencies } =
    context;
  const currentMachine = () => effectiveMachineConfig(m, dependencies.currentMachine);
  const runMutation = <T>(
    key: string,
    work: (ctx: { signal: AbortSignal; remaining?: RemainingBudget }) => Promise<T>,
    defaultMs: number,
    signal?: AbortSignal,
    remainingTimeoutMs?: RemainingBudget,
  ) => {
    const timeoutMs = admissionTimeoutMs(defaultMs, remainingTimeoutMs);
    const remaining = innerBudget(Date.now() + timeoutMs);
    return mutations
      .run(key, ({ signal: admitted }) => work({ signal: admitted, remaining }), {
        ...(signal ? { signal } : {}),
        timeoutMs,
      })
      .catch(controlRefusal);
  };
  return {
    cancelDelegation: (
      input: z.output<typeof DelegationCancelSchema>,
      signal?: AbortSignal,
    ) => cancelDelegation(m, input, signal ?? new AbortController().signal),
    idle: (input: z.output<typeof SleepTargetSchema>, signal?: AbortSignal) =>
      Promise.resolve()
        .then(() => {
          const current = currentMachine();
          return idleProof(current, assertSleepTarget(current, input), {
            ...(signal === undefined ? {} : { signal }),
          });
        })
        .catch(controlRefusal),
    sleep: (
      input: z.output<typeof SleepRequestSchema>,
      signal?: AbortSignal,
      rem?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        ({ signal: admitted, remaining }) =>
          sleepSession(
            currentMachine(),
            input,
            admitted,
            remaining ? { remainingTimeoutMs: remaining } : {},
          ),
        30_000,
        signal,
        rem,
      ),
    sleepIdle: (
      input: z.output<typeof SleepIdleRequestSchema>,
      signal?: AbortSignal,
      rem?: RemainingBudget,
    ) => {
      const current = currentMachine();
      return sleepIdleSessions(current, {
        idleAfterMs: input.idleAfterMinutes * 60_000,
        dryRun: input.dryRun,
        deadlineMs: Date.now() + sleepIdleBudgetMs(rem),
        ...(signal === undefined ? {} : { signal }),
      }).then((receipts) => ({
        machine: current.rcPrefix,
        dryRun: input.dryRun,
        receipts,
      }));
    },
    wake: (
      input: z.output<typeof WakeRequestSchema>,
      signal?: AbortSignal,
      rem?: RemainingBudget,
      principal?: ChatPrincipal,
    ) =>
      runMutation(
        input.target.session,
        ({ signal: admitted, remaining }) =>
          wakeSession(currentMachine(), input, admitted, {
            remainingTimeoutMs: remaining,
            ...(principal === undefined ? {} : { principal }),
          }),
        30_000,
        signal,
        rem,
      ),
    pin: (
      input: z.output<typeof PinRequestSchema>,
      signal?: AbortSignal,
      rem?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted }) => {
          const session = controlTarget(m, input.target);
          if (session.archived)
            throw refusals.errors.ARCHIVED({
              message: 'Archived sessions cannot be pinned',
            });
          await setSessionPinned(m, session.name, input.pinned, admitted);
          return { target: input.target, pinned: input.pinned };
        },
        15_000,
        signal,
        rem,
      ),
    chat: (
      input: z.output<typeof SessionChatRequestSchema>,
      signal?: AbortSignal,
      rem?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted }) => {
          const current = currentMachine();
          const session = controlTarget(current, input.target);
          if (session.archived)
            throw refusals.errors.ARCHIVED({
              message: 'Archived sessions cannot change chat setting',
            });
          const updated = await setSessionChatEnabled(
            current,
            session.name,
            input.enabled ?? undefined,
            admitted,
          );
          if (!updated)
            throw refusals.errors.IDENTITY_MISMATCH({
              message: 'The exact managed session is unavailable',
            });
          dependencies.wakeObservation?.();
          const effectiveChat = input.enabled ?? current.chatEnabled;
          if (effectiveChat) dependencies.wakeDelivery?.();
          return {
            target: input.target,
            override: input.enabled,
            chatEnabled: effectiveChat,
          };
        },
        15_000,
        signal,
        rem,
      ),
    runtimes: () => readRuntimeCatalog(currentMachine()),
    list: () => publisher.read(),
    external: () => external.read(),
    get: (input: TargetInput) => {
      const session = controlTarget(m, input.target);
      const findRow = () =>
        publisher
          .read()
          .sessions.find(
            (row) =>
              row.identity.session === input.target.session &&
              row.identity.threadId === input.target.threadId,
          );
      // A native session's row is projected from its status file now (`upsertNativeSession`); a
      // row the last pass saw answers only when that file is not live.
      if (publisher.upsertNativeSession(m, session)) {
        const projected = findRow();
        if (projected) return projected;
      }
      const existing = findRow();
      if (existing) return existing;
      throw refusals.errors.UNAVAILABLE({
        message: 'Session has no prepared observation',
      });
    },
    create: (input: CreateInput, signal?: AbortSignal, principal?: ChatPrincipal) => {
      const current = currentMachine();
      const publishCreated = <
        T extends { target: { session: string; threadId: string } },
      >(
        receipt: T,
      ): T => {
        const created = loadSessions(current).find(
          (row) =>
            row.name === receipt.target.session && row.uuid === receipt.target.threadId,
        );
        if (created) publisher.upsertNativeSession(current, created);
        dependencies.wakeObservation?.();
        return receipt;
      };
      // A retry of a create that already completed is answered from its receipt, outside the
      // admission: it performs no work, and refusing it for concurrency told the caller "busy"
      // about a session that already exists.
      return settledCreateRequest(current, input.requestId)
        ? (dependencies.createManagedSession === undefined
            ? createControlSession(
                current,
                input,
                signal ?? new AbortController().signal,
                undefined,
                undefined,
                undefined,
                principal,
              )
            : createControlSession(
                current,
                input,
                signal ?? new AbortController().signal,
                dependencies.createManagedSession,
                undefined,
                undefined,
                principal,
              )
          )
            .then(publishCreated)
            .catch(controlRefusal)
        : mutations
            .run(
              `create:${input.requestId}`,
              ({ signal: admitted }) => {
                const live = currentMachine();
                return dependencies.createManagedSession === undefined
                  ? createControlSession(
                      live,
                      input,
                      admitted,
                      undefined,
                      undefined,
                      undefined,
                      principal,
                    )
                  : createControlSession(
                      live,
                      input,
                      admitted,
                      dependencies.createManagedSession,
                      undefined,
                      undefined,
                      principal,
                    );
              },
              { ...(signal ? { signal } : {}), timeoutMs: 60_000 },
            )
            .then(publishCreated)
            .catch(controlRefusal);
    },
    archive: (input: TargetInput, signal?: AbortSignal) =>
      mutations
        .run(
          input.target.session,
          () => {
            controlTarget(m, input.target);
            return archiveControlSession(m, input.target);
          },
          { ...(signal ? { signal } : {}), timeoutMs: 15_000 },
        )
        .catch(controlRefusal),
    message: (
      input: MessageInput,
      principal: ChatPrincipal,
      signal?: AbortSignal,
      rem?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted, remaining }) => {
          const receipt = await acceptControlMessage(
            currentMachine(),
            ChatPrincipalSchema.parse(principal),
            input,
            admitted,
            remaining,
          );
          const notBeforeMs =
            input.notBefore === null ? null : Date.parse(input.notBefore);
          if (
            notBeforeMs === null ||
            !Number.isFinite(notBeforeMs) ||
            notBeforeMs <= Date.now()
          )
            dependencies.wakeDelivery?.();
          return receipt;
        },
        15_000,
        signal,
        rem,
      ),
    start: (
      input: TargetInput,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted, remaining }) => {
          // Check sleeping state OUTSIDE `withSessionRegistryLock` to preserve the strict lock
          // hierarchy (`profile-policy.lock -> admission.lock -> registry.lock`).
          admitted.throwIfAborted();
          const current = currentMachine();
          const candidate = controlTarget(current, input.target);
          if (candidate.archived)
            throw refusals.errors.ARCHIVED({
              message: 'Archived sessions cannot be started',
            });
          if (sleepUnsettled(current, candidate)) {
            clearLifecycleBlock(current, candidate.name);
            await wakeSleepingSession(current, candidate, admitted, {
              remainingTimeoutMs: remaining,
            });
            return { target: input.target, accepted: true as const };
          }
          return withSessionRegistryLock(
            current,
            async () => {
              admitted.throwIfAborted();
              const session = controlTarget(current, input.target);
              if (session.archived)
                throw refusals.errors.ARCHIVED({
                  message: 'Archived sessions cannot be started',
                });
              clearLifecycleBlock(current, session.name);
              await startSession(current, session.name, session.dir, admitted);
              return { target: input.target, accepted: true as const };
            },
            admitted,
          );
        },
        30_000,
        signal,
        remainingTimeoutMs,
      ),
    stop: (
      input: TargetInput,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted }) => {
          admitted.throwIfAborted();
          const current = currentMachine();
          const session = controlTarget(current, input.target);
          const outcome = await stopSession(current, session.name);
          return { target: input.target, accepted: true as const, ...outcome };
        },
        15_000,
        signal,
        remainingTimeoutMs,
      ),
    restart: (
      input: TargetInput,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted }) => {
          admitted.throwIfAborted();
          const current = currentMachine();
          const session = controlTarget(current, input.target);
          try {
            await restartSession(current, session);
          } catch (error) {
            // Refused while the existing owner is still alive: nothing was stopped.
            throw refusals.errors.PRECONDITION_FAILED({
              message: `Cannot restart: ${error instanceof Error ? error.message : String(error)}`,
            });
          }
          return { target: input.target, accepted: true as const };
        },
        15_000,
        signal,
        remainingTimeoutMs,
      ),
    remove: (
      input: TargetInput,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted }) => {
          const current = currentMachine();
          const session = controlTarget(current, input.target);
          const removed = await removeRegisteredSession(current, session.name, admitted);
          if (removed === null)
            throw refusals.errors.NOT_FOUND({ message: 'Session is not registered' });
          return {
            target: input.target,
            accepted: true as const,
            stopped: true,
            ...removed,
          };
        },
        15_000,
        signal,
        remainingTimeoutMs,
      ),
    rename: (
      input: z.output<typeof ControlRenameSchema>,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted }) => {
          const current = currentMachine();
          const session = controlTarget(current, input.target);
          const result = await renameRegisteredSession(
            current,
            session.name,
            input.newName,
            {
              signal: admitted,
              expectedThreadId: input.target.threadId,
            },
          );
          return {
            previousTarget: input.target,
            target: managedPeer(current.rcPrefix, result.renamed),
            restarted: result.restarted,
          };
        },
        15_000,
        signal,
        remainingTimeoutMs,
      ),
    keys: (
      input: KeysInput,
      principal: ChatPrincipal,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) =>
      runMutation(
        input.target.session,
        async ({ signal: admitted }) => {
          admitted.throwIfAborted();
          const current = currentMachine();
          const session = controlTarget(current, input.target);
          const refused = await typeKeys(
            current,
            session,
            input.text,
            chatPrincipalKey(principal),
          );
          if (refused !== null)
            throw refusals.errors[
              refused.reason === 'menu'
                ? 'MENU_OPEN'
                : refused.reason === 'no-composer'
                  ? 'UNSUPPORTED'
                  : 'NOT_RUNNING'
            ]({ message: refused.message });
          return { target: input.target, accepted: true as const };
        },
        15_000,
        signal,
        remainingTimeoutMs,
      ),
    interrupt: (input: InterruptInput, signal?: AbortSignal) =>
      mutations
        .run(
          `interrupt/${input.target.session}`,
          async ({ signal: admitted }) => {
            const receipt = await interruptControlTurn(
              m,
              input.target,
              input.generation,
              input.turnId,
              admitted,
            );
            dependencies.wakeObservation?.();
            dependencies.wakeDelivery?.();
            return receipt;
          },
          { ...(signal ? { signal } : {}), timeoutMs: 10_000 },
        )
        .catch(controlRefusal),
    native: (input: NativeReadInput) => readControlNative(m, input.target, input.cursor),
    directories: (
      input: z.output<typeof ControlDirectoryReadSchema>,
      signal?: AbortSignal,
      principal?: ChatPrincipal,
    ) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) => {
            const allowedWorkspaces = resolveDirectoryWorkspacesForGrant(
              currentMachine(),
              principal,
            );
            return readControlDirectoryWithin(
              input,
              admitted,
              { allowedWorkspaces },
              dependencies.readDirectory,
            );
          },
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 5_000,
          },
        )
        .catch(controlRefusal),
    models: (input: ModelsReadInput, signal?: AbortSignal) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) =>
            // A cold Codex or ACP host catalog starts a separate metadata process.
            input.target === undefined &&
            (input.runtime === 'antigravity' || (input.runtime ?? 'codex') === 'codex')
              ? catalog.get(input, admitted)
              : readControlModels(currentMachine(), input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: CONTROL_MODELS_CALL_BUDGET_MS,
          },
        )
        .catch(controlRefusal),
    commands: (input: z.output<typeof ControlCommandsReadSchema>) =>
      readControlCommands(m, input.target),
    command: (input: z.output<typeof ControlRunCommandSchema>, signal?: AbortSignal) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => runControlCommand(m, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 10_000 },
        )
        .catch(controlRefusal),
    permissionRead: (input: z.output<typeof ControlPermissionReadSchema>) =>
      readControlPermission(m, input),
    permissionUpdate: (
      input: z.output<typeof ControlPermissionUpdateSchema>,
      signal?: AbortSignal,
    ) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => updateControlPermission(m, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 15_000 },
        )
        .catch(controlRefusal),
    permissionMode: (
      input: z.output<typeof ControlPermissionModeSchema>,
      signal?: AbortSignal,
    ) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => setControlPermissionMode(m, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 15_000 },
        )
        .catch(controlRefusal),
    mcpServers: (input: z.output<typeof ControlMcpReadSchema>) =>
      readControlMcpServers(m, input.target),
    mcpControl: (input: z.output<typeof ControlMcpControlSchema>, signal?: AbortSignal) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => controlMcpServer(m, input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 30_000,
          },
        )
        .catch(controlRefusal),
    backgroundStop: (
      input: z.output<typeof ControlBackgroundStopSchema>,
      signal?: AbortSignal,
    ) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => stopControlBackgroundTask(m, input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 15_000,
          },
        )
        .catch(controlRefusal),
    rewind: (input: z.output<typeof ControlRewindSchema>, signal?: AbortSignal) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => rewindControlFiles(m, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 60_000 },
        )
        .catch(controlRefusal),
    respond: (input: NativeResponseInput, signal?: AbortSignal) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => respondControlNative(m, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 10_000 },
        )
        .catch(controlRefusal),
    wait: (input: WaitInput, signal?: AbortSignal) =>
      waits
        .run(
          undefined,
          ({ signal: admitted }) =>
            waitControlSession(m, publisher, input.target, input.timeoutMs, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 61_000 },
        )
        .catch(controlRefusal),
  };
}
