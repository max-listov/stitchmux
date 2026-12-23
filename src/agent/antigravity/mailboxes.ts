import type { AgentEngineTurn } from 'stitchkit/agent-executor';
import type { AcpConfigOption, AcpSession } from 'stitchkit/agent-executor/acp';
import type { AgentMessagePart } from 'stitchkit/agent-runtime';
import { resolveMessageAttachments } from '../../attachments/pins.ts';
import type { RuntimeInput } from '../../runtime/input.ts';
import {
  isCancellableTurn,
  readRuntimeInterrupt,
  writeRuntimeInterrupt,
} from '../../runtime/interrupt.ts';
import { answerNativeCommand } from '../../runtime/response.ts';
import { readSelection } from '../../runtime/selection.ts';
import { readRuntimeMode, writeRuntimeMode } from '../../runtime/sessionMode.ts';
import { readRuntimeSteer, writeRuntimeSteer } from '../../runtime/steer.ts';
import type { RuntimeSteer } from '../../runtime/steerState.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { elicitationAnswer } from './elicitation.ts';
import { toAcpMode } from './preflight.ts';
import type { AntigravityProjection } from './projection.ts';

export interface AntigravityMailboxes {
  m: MachineConfig;
  session: Session;
  generation: string;
  acpSession: AcpSession | null;
  activeTurn: () => AgentEngineTurn | null;
  isTurnBusy?: () => boolean;
  projection: AntigravityProjection;
  resolvedFiles: Map<string, Uint8Array>;
  syncConfigState: (
    configOptions: readonly AcpConfigOption[],
    source: 'admission' | 'settings',
    turnId: string | null,
  ) => Promise<void>;
  publishNow: () => Promise<void>;
  report: (error: unknown) => Promise<void>;
  onInterruptAccepted?: (turnId: string) => void;
  onSteerSubmitted?: (op: {
    operationId: string;
    generation: string;
    turnId: string;
  }) => void;
}

export async function applyAntigravityMode(ctx: AntigravityMailboxes): Promise<void> {
  const session = ctx.acpSession;
  const busy = ctx.isTurnBusy ? ctx.isTurnBusy() : ctx.activeTurn() !== null;
  if (!session || busy) return;
  const request = readRuntimeMode(ctx.m, ctx.session);
  if (request === null || request.phase !== 'queued') return;
  if (request.generation !== ctx.session.registrationGeneration) return;
  if (ctx.session.delegation !== undefined) {
    await writeRuntimeMode(ctx.m, ctx.session, {
      ...request,
      phase: 'failed',
      reason: 'Delegated execution policy is immutable',
    });
    return;
  }
  try {
    const updated = await session.setConfigOption('mode', toAcpMode(request.mode));
    await ctx.syncConfigState(updated, 'settings', null);
    ctx.projection.setPermissionMode(request.mode);
    await writeRuntimeMode(ctx.m, ctx.session, {
      ...request,
      phase: 'complete',
      reason: null,
    });
    await ctx.publishNow();
  } catch (error) {
    await writeRuntimeMode(ctx.m, ctx.session, {
      ...request,
      phase: 'failed',
      reason: 'The runtime refused this permission mode',
    });
    await ctx.report(error);
  }
}

export async function applyAntigravityResponse(ctx: AntigravityMailboxes): Promise<void> {
  await answerNativeCommand(ctx.m, ctx.session.name, {
    generation: ctx.generation,
    pending: (requestId) => ctx.projection.pendingRequest(requestId),
    submit: async (command, request) => {
      if (ctx.session.delegation !== undefined) {
        throw new Error('Delegated execution policy refuses approval escalation');
      }
      const session = ctx.acpSession;
      if (session === null) {
        throw new Error('ACP session is unavailable for response');
      }
      if (command.kind === 'input') {
        const fields = ctx.projection.elicitationFields(command.requestId);
        if (fields !== null) {
          if (command.answers === null)
            throw new Error('Validated input answers disappeared');
          await session.respond(command.requestId, {
            kind: 'input',
            value: elicitationAnswer(fields, command.answers),
          });
          ctx.projection.resolvePending(command.requestId, 'submitted');
          await ctx.publishNow();
          return;
        }
        const question = request.questions[0];
        if (!question || command.answers === null) {
          throw new Error('Validated input question disappeared');
        }
        const answers = command.answers[question.id] ?? [];
        const selectedAnswer = answers[0];
        if (selectedAnswer === undefined) {
          throw new Error('Input answer is missing');
        }
        const matched = question.options?.find(
          (option) => option.value === selectedAnswer || option.label === selectedAnswer,
        );
        const optionId = matched?.value ?? selectedAnswer;
        await session.respond(command.requestId, { kind: 'input', value: { optionId } });
        ctx.projection.resolvePending(command.requestId, 'submitted');
        await ctx.publishNow();
        return;
      }
      if (command.decision === null) {
        throw new Error('Validated approval disappeared');
      }
      const reply =
        command.decision === 'acceptForSession'
          ? ({ kind: 'approve', scope: 'session' } as const)
          : command.decision === 'accept'
            ? ({ kind: 'approve' } as const)
            : ({ kind: 'deny', message: 'Denied by operator' } as const);
      await session.respond(command.requestId, reply);
      ctx.projection.resolvePending(command.requestId, command.decision);
      await ctx.publishNow();
    },
  });
}

export async function applyAntigravityInterrupt(
  ctx: AntigravityMailboxes,
): Promise<void> {
  const command = readRuntimeInterrupt(ctx.m, ctx.session);
  if (command === null || !['queued', 'uncertain'].includes(command.phase)) return;
  const cancellable = () =>
    isCancellableTurn(ctx.projection.snapshot(), command.generation, command.turnId);
  if (!cancellable() || ctx.activeTurn() === null) {
    await writeRuntimeInterrupt(ctx.m, ctx.session, { ...command, phase: 'rejected' });
    return;
  }
  await writeRuntimeInterrupt(ctx.m, ctx.session, { ...command, phase: 'uncertain' });
  const turn = ctx.activeTurn();
  if (!cancellable() || turn === null) {
    await writeRuntimeInterrupt(ctx.m, ctx.session, { ...command, phase: 'rejected' });
    return;
  }
  try {
    await turn.interrupt();
  } catch (error) {
    await writeRuntimeInterrupt(ctx.m, ctx.session, { ...command, phase: 'rejected' });
    await ctx.report(error);
    return;
  }
  ctx.onInterruptAccepted?.(command.turnId);
  await writeRuntimeInterrupt(ctx.m, ctx.session, { ...command, phase: 'accepted' });
  await ctx.publishNow();
}

export async function applyAntigravitySteer(ctx: AntigravityMailboxes): Promise<void> {
  const command = readRuntimeSteer(ctx.m, ctx.session);
  if (command === null || command.phase !== 'queued') return;
  const session = ctx.acpSession;
  const snap = ctx.projection.snapshot();
  if (
    !session ||
    ctx.activeTurn() === null ||
    snap.generation !== command.generation ||
    snap.turn?.id !== command.turnId
  ) {
    await writeRuntimeSteer(ctx.m, ctx.session, {
      ...command,
      phase: 'rejected',
      reason: 'IDENTITY_MISMATCH',
    });
    return;
  }
  if (
    snap.state !== 'working' ||
    snap.turn.status !== 'inProgress' ||
    snap.pendingRequests.length > 0
  ) {
    await writeRuntimeSteer(ctx.m, ctx.session, {
      ...command,
      phase: 'rejected',
      reason: 'NOT_IDLE',
    });
    return;
  }
  await writeRuntimeSteer(ctx.m, ctx.session, {
    ...command,
    phase: 'dispatching',
    reason: null,
  });
  try {
    const parts = await buildAntigravitySteerParts(ctx, command);
    await session.steerTurn({ input: parts });
    ctx.onSteerSubmitted?.({
      operationId: command.operationId,
      generation: command.generation,
      turnId: command.turnId,
    });
    await writeRuntimeSteer(ctx.m, ctx.session, {
      ...command,
      phase: 'submitted',
      reason: null,
    });
  } catch (error) {
    await writeRuntimeSteer(ctx.m, ctx.session, {
      ...command,
      phase: 'rejected',
      reason: error instanceof Error ? error.message.slice(0, 256) : 'steer-failed',
    });
    await ctx.report(error);
  }
}

async function buildAntigravitySteerParts(
  ctx: Pick<AntigravityMailboxes, 'm' | 'session' | 'resolvedFiles'>,
  command: RuntimeSteer,
): Promise<AgentMessagePart[]> {
  const parts: AgentMessagePart[] = [];
  if (command.body.length > 0) parts.push({ type: 'text', text: command.body });
  if (command.images.length === 0) return parts;
  const resolved = await resolveMessageAttachments(
    ctx.m,
    ctx.session,
    command.operationId,
    command.images,
    AbortSignal.timeout(10_000),
  );
  if (resolved.length !== command.images.length)
    throw new Error(
      `Attached images are not retained: ${command.images.length} sent, ${resolved.length} resolved`,
    );
  for (const item of resolved) {
    ctx.resolvedFiles.set(item.reference.id, new Uint8Array(item.bytes));
    parts.push({
      type: 'file',
      reference: item.reference.id,
      mediaType: item.reference.mediaType,
    });
  }
  return parts;
}

export async function applyAntigravitySelectionForTurn(
  ctx: AntigravityMailboxes,
  input: RuntimeInput,
): Promise<void> {
  const session = ctx.acpSession;
  if (!session) return;
  const desired =
    input.turnOptions?.options ?? readSelection(ctx.m, ctx.session)?.options;
  if (desired?.runtime !== 'antigravity') return;
  let currentOptions = session.configOptions;
  const currentModel = currentOptions.find((o) => o.category === 'model')?.currentValue;
  if (desired.model.model !== currentModel) {
    currentOptions = await session.setConfigOption('model', desired.model.model);
  }
  const currentEffort = currentOptions.find(
    (o) => o.category === 'thought_level',
  )?.currentValue;
  if (desired.effort !== undefined && desired.effort !== currentEffort) {
    currentOptions = await session.setConfigOption('thought_level', desired.effort);
  }
  await ctx.syncConfigState(currentOptions, 'settings', input.nativeId);
}

export async function buildAntigravityTurnParts(
  ctx: Pick<AntigravityMailboxes, 'm' | 'session' | 'resolvedFiles'>,
  input: RuntimeInput,
): Promise<AgentMessagePart[]> {
  ctx.resolvedFiles.clear();
  const parts: AgentMessagePart[] = [{ type: 'text', text: input.text }];
  const references = input.images ?? [];
  if (references.length === 0) return parts;
  const resolved = await resolveMessageAttachments(
    ctx.m,
    ctx.session,
    input.messageId,
    references,
    AbortSignal.timeout(10_000),
  );
  if (resolved.length !== references.length)
    throw new Error(
      `Attached images are not retained: ${references.length} sent, ${resolved.length} resolved`,
    );
  for (const item of resolved) {
    ctx.resolvedFiles.set(item.reference.id, new Uint8Array(item.bytes));
    parts.push({
      type: 'file',
      reference: item.reference.id,
      mediaType: item.reference.mediaType,
    });
  }
  return parts;
}
