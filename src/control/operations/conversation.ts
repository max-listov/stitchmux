import type { z } from 'zod';
import { ChatPrincipalSchema } from '../../chat/identitySchema.ts';
import type { MessageOperationReadSchema } from '../../chat/messageOperationSchema.ts';
import type { ControlHandoffReadSchema } from '../../context/handoffSchema.ts';
import type { NativeForkRequestSchema } from '../../context/schema.ts';
import type {
  SteeringInputSchema,
  SteeringSelectorSchema,
} from '../../steering/schema.ts';
import { readNativeSteering, steerNativeTurn } from '../../steering/service.ts';
import type { ChatPrincipal } from '../../types.ts';
import {
  compactControlContext,
  readControlContextOperation,
  readControlHandoff,
  readControlHistory,
} from '../context.ts';
import { followControlTranscript } from '../followTranscript.ts';
import { forkControlSession } from '../fork.ts';
import { effectiveMachineConfig } from '../host/profileConfig.ts';
import { cancelControlMessage } from '../messageCancel.ts';
import { hurryControlMessage } from '../messageNow.ts';
import { readMessageOperation } from '../messageOperation.ts';
import { readControlPendingMessages } from '../messagePending.ts';
import type {
  ControlCompactSchema,
  ControlContextOperationReadSchema,
  ControlHistoryReadSchema,
} from '../schema/context.ts';
import type { ControlTargetSchema } from '../schema/core.ts';
import type {
  ControlMessageCancelSchema,
  ControlMessageNowSchema,
} from '../schema/message.ts';
import type {
  ControlTranscriptReadSchema,
  ControlTranscriptWatch,
  TranscriptImageReadSchema,
} from '../schema/native.ts';
import type { SelectionReadSchema, SelectionUpdateSchema } from '../schema/selection.ts';
import { readControlSelection, updateControlSelection } from '../selection.ts';
import { readControlTranscript, readControlTranscriptImage } from '../transcript.ts';
import type { OperationContext } from './context.ts';
import { admissionTimeoutMs, controlRefusal, type RemainingBudget } from './refusal.ts';

/** One conversation's history and its controls: messages, transcript, context, fork, steering and model selection. */
export function conversationOperations(context: OperationContext) {
  const { m, mutations, reads, dependencies } = context;
  const currentMachine = () => effectiveMachineConfig(m, dependencies.currentMachine);
  return {
    messageCancel: (
      input: z.output<typeof ControlMessageCancelSchema>,
      principal: ChatPrincipal,
      signal?: AbortSignal,
    ) =>
      mutations
        .run(
          `message-cancel/${input.messageId}`,
          async ({ signal: admitted }) => {
            const result = await cancelControlMessage(
              m,
              input,
              ChatPrincipalSchema.parse(principal),
              admitted,
            );
            if (result.outcome === 'cancelled') {
              dependencies.wakeObservation?.();
              dependencies.wakeDelivery?.();
            }
            return result;
          },
          { ...(signal ? { signal } : {}), timeoutMs: 10_000 },
        )
        .catch(controlRefusal),
    messageNow: (
      input: z.output<typeof ControlMessageNowSchema>,
      principal: ChatPrincipal,
      signal?: AbortSignal,
    ) =>
      mutations
        .run(
          `message-now/${input.messageId}`,
          () => {
            const result = hurryControlMessage(
              m,
              input,
              ChatPrincipalSchema.parse(principal),
            );
            if (result.outcome === 'now' || result.outcome === 'next')
              dependencies.wakeDelivery?.();
            return Promise.resolve(result);
          },
          { ...(signal ? { signal } : {}), timeoutMs: 10_000 },
        )
        .catch(controlRefusal),
    messageOperation: (
      input: z.output<typeof MessageOperationReadSchema>,
      principal: ChatPrincipal,
    ) => readMessageOperation(m, ChatPrincipalSchema.parse(principal), input),
    messagePending: (
      input: z.output<typeof ControlTargetSchema>,
      principal: ChatPrincipal,
      signal?: AbortSignal,
    ) =>
      reads
        .run(
          undefined,
          () =>
            readControlPendingMessages(m, input, ChatPrincipalSchema.parse(principal)),
          { ...(signal ? { signal } : {}), timeoutMs: 5_000 },
        )
        .catch(controlRefusal),
    transcript: (
      input: z.output<typeof ControlTranscriptReadSchema>,
      signal?: AbortSignal,
    ) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) => readControlTranscript(m, input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 6_000,
          },
        )
        .catch(controlRefusal),
    transcriptImage: (
      input: z.output<typeof TranscriptImageReadSchema>,
      signal?: AbortSignal,
      remainingTimeoutMs?: RemainingBudget,
    ) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) => readControlTranscriptImage(m, input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: admissionTimeoutMs(20_000, remainingTimeoutMs),
          },
        )
        .catch(controlRefusal),
    /** Not one of `reads`: it lasts as long as its reader, and reads only what has changed. */
    followTranscript: (
      input: ControlTranscriptWatch,
      caller: ChatPrincipal,
      signal: AbortSignal,
    ) => followControlTranscript(m, input, caller, signal, dependencies),
    history: (input: z.output<typeof ControlHistoryReadSchema>, signal?: AbortSignal) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) => readControlHistory(m, input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 6_000,
          },
        )
        .catch(controlRefusal),
    handoff: (input: z.output<typeof ControlHandoffReadSchema>, signal?: AbortSignal) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) => readControlHandoff(m, input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 14_000,
          },
        )
        .catch(controlRefusal),
    compact: (input: z.output<typeof ControlCompactSchema>, signal?: AbortSignal) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => compactControlContext(m, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 5_000 },
        )
        .catch(controlRefusal),
    contextOperation: (input: z.output<typeof ControlContextOperationReadSchema>) =>
      readControlContextOperation(m, input),
    fork: (
      input: z.output<typeof NativeForkRequestSchema>,
      signal?: AbortSignal,
      principal?: ChatPrincipal,
    ) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) =>
            forkControlSession(currentMachine(), input, admitted, principal),
          { ...(signal ? { signal } : {}), timeoutMs: 60_000 },
        )
        .catch(controlRefusal),
    steer: (
      input: z.output<typeof SteeringInputSchema>,
      principal: ChatPrincipal,
      signal?: AbortSignal,
    ) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) => steerNativeTurn(m, principal, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 15_000 },
        )
        .catch(controlRefusal),
    steeringOperation: (
      input: z.output<typeof SteeringSelectorSchema>,
      principal: ChatPrincipal,
      signal?: AbortSignal,
    ) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) => readNativeSteering(m, principal, input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 15_000 },
        )
        .catch(controlRefusal),
    selection: (input: z.output<typeof SelectionReadSchema>, signal?: AbortSignal) =>
      reads
        .run(
          undefined,
          ({ signal: admitted }) => readControlSelection(m, input, admitted),
          {
            ...(signal ? { signal } : {}),
            timeoutMs: 5_000,
          },
        )
        .catch(controlRefusal),
    select: (input: z.output<typeof SelectionUpdateSchema>, signal?: AbortSignal) =>
      mutations
        .run(
          input.target.session,
          ({ signal: admitted }) =>
            updateControlSelection(currentMachine(), input, admitted),
          { ...(signal ? { signal } : {}), timeoutMs: 10_000 },
        )
        .catch(controlRefusal),
  };
}
