import { AppError } from 'stitchkit/contract';
import type { z } from 'zod';
import { namedChange, stepOf } from '../agent/transcript/step.ts';
import type { ManagedPeerSchema } from '../chat/identitySchema.ts';
import { readMessageJournal } from '../chat/messageOperationStore.ts';
import { type LetterReader, letterReader } from '../chat/transcriptLetters.ts';
import { chatEnabledFor } from '../config/chat.ts';
import { readContent, subscribeContent } from '../content/read.ts';
import type { ContentRead, ContentRecord } from '../content/schema.ts';
import { sessionApplicationPolicy } from '../policy/projection.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import {
  requireLiveNativeRuntime,
  throwIfInactiveNativeSession,
} from '../runtime/inactiveRefusal.ts';
import { inputTurnId, readRuntimeInput } from '../runtime/input.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { NativeTurn } from '../runtime/projectionSchema.ts';
import {
  nativeResponseFingerprint,
  readNativeCommand,
  readNativeReceipt,
  writeNativeCommand,
} from '../runtime/response.ts';
import { readSelection } from '../runtime/selection.ts';
import { readDeliveryHold } from '../session/status.ts';
import type { MachineConfig, Session } from '../types.ts';
import type { ControlNativeSnapshot } from './schema/native.ts';
import { refusals } from './schema/refusals.ts';
import { controlTarget } from './target.ts';

type Target = z.infer<typeof ManagedPeerSchema>;
type Cursor = { generation: string; sequence: number } | null;

export function readControlNative(
  m: MachineConfig,
  target: Target,
  cursor: Cursor,
): ControlNativeSnapshot {
  const session = controlTarget(m, target);
  if (!hasNativeRuntime(session))
    throw refusals.errors.UNSUPPORTED({
      message: 'Native feed requires an owned structured runtime',
    });
  requireLiveNativeRuntime(m, session, (read) =>
    refusals.errors.UNAVAILABLE({
      message: `Native projection is ${read.reason ?? read.status}`,
    }),
  );
  return nativeFrame(m, target, readContent(m, session, cursor));
}

function resolveTurnMessageId(
  m: MachineConfig,
  session: Session,
  turn: NativeTurn | null,
): NativeTurn | null {
  if (turn === null || turn.autonomous || turn.messageId !== undefined) return turn;
  try {
    const input = readRuntimeInput(m, session);
    if (
      input !== null &&
      input.kind === 'message' &&
      input.phase === 'accepted' &&
      (inputTurnId(input) === turn.id ||
        input.continuations.some((continuation) => continuation.turnId === turn.id))
    ) {
      return { ...turn, messageId: input.messageId };
    }
  } catch {
    // Unreadable input slot must not block native frame reads; fall through to durable receipts.
  }
  try {
    const journal = readMessageJournal(m, session);
    const match = journal?.records.find(
      (record) =>
        record.turnId === turn.id ||
        record.continuations.some((continuation) => continuation.turnId === turn.id),
    );
    if (match !== undefined) {
      return { ...turn, messageId: match.messageId };
    }
  } catch {
    // Unreadable receipt journal degrades cleanly to no messageId binding.
  }
  return turn;
}

/** Said where the feed is published, so that every runtime's calls are named by one rule. */
function withStep(record: ContentRecord, lettersOf: LetterReader): ContentRecord {
  const { tool } = record;
  if (tool === null || tool.name === null) return record;
  const step = stepOf(tool.name, tool.input ?? null, tool.title ?? null);
  const changes =
    tool.lifecycle === 'completed' && tool.outcome === 'succeeded'
      ? namedChange(step, tool.summary ?? null, tool.output ?? null)
      : [];
  const done = tool.lifecycle === 'completed';
  const letters =
    step.kind === 'command'
      ? lettersOf({
          input: tool.input ?? null,
          text: tool.title ?? null,
          // A record is dated by the last thing that happened to its call.
          startedAt: done ? null : record.at,
          endedAt: done ? record.at : null,
          done,
          failed: tool.outcome === 'failed' || tool.outcome === 'declined',
          output: tool.output ?? null,
        })
      : [];
  return {
    ...record,
    tool: {
      ...tool,
      step,
      ...(changes.length === 0 ? {} : { changes }),
      ...(letters.length === 0 ? {} : { letters }),
    },
  };
}

function nativeFrame(
  m: MachineConfig,
  target: Target,
  content: ContentRead,
): ControlNativeSnapshot {
  const session = controlTarget(m, target);
  const { read, snapshot } = requireLiveNativeRuntime(m, session, (status) =>
    refusals.errors.UNAVAILABLE({
      message: `Native projection is ${status.reason ?? status.status}`,
    }),
  );
  if (content.generation !== snapshot.generation)
    throw refusals.errors.UNAVAILABLE({ message: 'Native generation changed' });
  const deliveryHold = session.archived ? null : readDeliveryHold(session.name);
  const lettersOf = letterReader(m, session.name);
  const described = (record: ContentRecord) => withStep(record, lettersOf);
  return {
    ...content,
    records: content.records.map(described),
    baseline: content.baseline.map(described),
    observedAt: snapshot.observedAt,
    expiresAt: snapshot.expiresAt,
    pending: snapshot.pendingRequests.map(({ rpcId: _rpcId, ...pending }) => pending),
    // The daemon carries every request the runtime is blocked on. Shedding happens at the remote transport,
    // where a budget exists; here there is nothing to omit and nothing to claim was omitted.
    omittedPending: 0,
    ...(session.launchRecipe === undefined ? {} : { launchRecipe: session.launchRecipe }),
    selection: readSelection(m, session),
    nativeSelection: snapshot.nativeSelection ?? null,
    ...(snapshot.nativeProfile === undefined
      ? {}
      : { nativeProfile: snapshot.nativeProfile }),
    driverCapabilities: runtimeCapabilities(session),
    state: snapshot.state,
    turn: resolveTurnMessageId(m, session, snapshot.turn),
    chatEnabled: chatEnabledFor(session, m),
    ...(snapshot.permissionMode === undefined
      ? {}
      : { permissionMode: snapshot.permissionMode }),
    ...(snapshot.contextUsage === undefined
      ? {}
      : { contextUsage: snapshot.contextUsage }),
    ...sessionApplicationPolicy(m, session, session.applicationPolicy, read),
    ...(snapshot.nativeSession === undefined
      ? {}
      : { nativeSession: snapshot.nativeSession }),
    ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }),
    ...(snapshot.subagents === undefined ? {} : { subagents: snapshot.subagents }),
    ...(snapshot.backgroundTasks === undefined
      ? {}
      : { backgroundTasks: snapshot.backgroundTasks }),
    ...(snapshot.scheduledWaits === undefined
      ? {}
      : { scheduledWaits: snapshot.scheduledWaits }),
    ...(deliveryHold === null ? {} : { deliveryHold }),
    ...(snapshot.startupPhase === undefined
      ? {}
      : { startupPhase: snapshot.startupPhase }),
    ...(snapshot.stopState === undefined ? {} : { stopState: snapshot.stopState }),
    ...(snapshot.usageLimit === undefined ? {} : { usageLimit: snapshot.usageLimit }),
    ...(snapshot.threadDisposition === undefined
      ? {}
      : { threadDisposition: snapshot.threadDisposition }),
  };
}

export async function* subscribeControlNative(
  m: MachineConfig,
  target: Target,
  cursor: Cursor,
  signal: AbortSignal,
): AsyncIterable<ControlNativeSnapshot> {
  const session = controlTarget(m, target);
  if (!hasNativeRuntime(session))
    throw refusals.errors.UNSUPPORTED({
      message: 'Native feed requires an owned structured runtime',
    });
  throwIfInactiveNativeSession(m, session);
  let last = '';
  try {
    for await (const content of subscribeContent(m, session, cursor, signal)) {
      const frame = nativeFrame(m, target, content);
      const stamp = JSON.stringify([
        frame.generation,
        frame.sequence,
        frame.status,
        frame.observedAt,
        frame.expiresAt,
        frame.pending,
        frame.selection,
        frame.nativeSelection,
        frame.state,
        frame.turn,
        frame.chatEnabled,
        frame.permissionMode,
        frame.contextUsage,
        frame.applicationPolicy,
        frame.plan,
        frame.subagents,
        frame.backgroundTasks,
        frame.scheduledWaits,
        frame.deliveryHold ?? null,
        frame.startupPhase ?? null,
        frame.stopState ?? null,
        frame.usageLimit ?? null,
        frame.threadDisposition ?? null,
      ]);
      if (stamp === last) continue;
      last = stamp;
      yield frame;
    }
  } catch (error) {
    if (!signal.aborted && (!AppError.is(error) || error.code === 'UNAVAILABLE')) {
      const current = controlTarget(m, target);
      throwIfInactiveNativeSession(m, current);
    }
    throw error;
  }
}

export async function respondControlNative(
  m: MachineConfig,
  input: {
    target: Target;
    operationId: string;
    generation: string;
    requestId: string;
    kind: 'approval' | 'input';
    decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel' | null;
    answers: Record<string, string[]> | null;
  },
  signal: AbortSignal,
) {
  const session = controlTarget(m, input.target);
  if (session.delegation?.applicationAuthority !== undefined)
    throw refusals.errors.DELEGATION_REFUSED({
      message: 'Application child input requires its attested message route',
    });
  if (session.delegation !== undefined && session.agent === 'antigravity')
    throw refusals.errors.DELEGATION_REFUSED({
      message:
        'Delegated read-only Antigravity runtime does not accept interactive responses',
    });
  if (!hasNativeRuntime(session))
    throw refusals.errors.UNSUPPORTED({
      message: 'Native responses require an owned structured runtime',
    });
  const fingerprint = nativeResponseFingerprint(input);
  const canonical = readMessageJournal(m, session)
    ?.records.flatMap((record) => record.continuations)
    .find((continuation) => continuation.responseOperationId === input.operationId);
  if (canonical) {
    if (
      canonical.responseFingerprint !== fingerprint ||
      canonical.requestId !== input.requestId
    )
      throw refusals.errors.IDEMPOTENCY_CONFLICT({
        message: 'Native response payload changed',
      });
    return {
      operationId: input.operationId,
      requestId: input.requestId,
      outcome: 'submitted',
    } satisfies {
      operationId: string;
      requestId: string;
      outcome: 'submitted';
    };
  }
  const prior = readNativeReceipt(m, input.target.session);
  if (prior?.operationId === input.operationId) {
    if (prior.fingerprint !== fingerprint)
      throw refusals.errors.IDEMPOTENCY_CONFLICT({
        message: 'Native response payload changed',
      });
    if (prior.outcome !== 'rejected')
      return {
        operationId: input.operationId,
        requestId: input.requestId,
        outcome: prior.outcome,
      };
    throw refusals.errors.STALE_REQUEST({
      message: prior.reason ?? 'Native response was rejected',
    });
  }
  const snapshot = readControlNative(m, input.target, null);
  if (snapshot.generation !== input.generation)
    throw refusals.errors.STALE_REQUEST({ message: 'Projection generation changed' });
  const pending = snapshot.pending.find((item) => item.requestId === input.requestId);
  if (!pending || pending.kind !== input.kind)
    throw refusals.errors.STALE_REQUEST({ message: 'Native request is not pending' });
  const active = readNativeCommand(m, input.target.session);
  if (active !== null && active.operationId !== input.operationId)
    throw refusals.errors.BUSY({ message: 'Another native response is pending' });
  if (active !== null && active.fingerprint !== fingerprint)
    throw refusals.errors.IDEMPOTENCY_CONFLICT({
      message: 'Native response payload changed',
    });
  if (active === null)
    await writeNativeCommand(m, input.target.session, {
      operationId: input.operationId,
      generation: input.generation,
      requestId: input.requestId,
      fingerprint,
      kind: input.kind,
      decision: input.decision,
      answers: input.answers,
    });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const receipt = readNativeReceipt(m, input.target.session);
    if (receipt?.operationId === input.operationId) {
      if (receipt.outcome !== 'rejected')
        return {
          operationId: input.operationId,
          requestId: input.requestId,
          outcome: receipt.outcome,
        };
      throw refusals.errors.STALE_REQUEST({
        message: receipt.reason ?? 'Native response was rejected',
      });
    }
    await Bun.sleep(25);
  }
  return {
    operationId: input.operationId,
    requestId: input.requestId,
    outcome: 'uncertain' as const,
  };
}
