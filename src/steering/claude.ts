import { findTranscriptInput } from 'stitchkit/agent-executor/claude-sdk';
import { claudeExecutorProfile } from '../agent/claude/native/driver.ts';
import { withPinnedAttachments } from '../attachments/pins.ts';
import { chatPrincipalKey } from '../chat/identity.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { readRuntimeSteer, requestRuntimeSteer } from '../runtime/steer.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { requireSteeringTurn } from './preflight.ts';
import type { SteeringProbeOutcome } from './receipt.ts';
import {
  type SteeringInput,
  type SteeringJournal,
  type SteeringOperation,
  SteeringReceiptSchema,
} from './schema.ts';
import { steeringFailure, writeSteeringJournal } from './store.ts';

/**
 * Probes a native Claude session's live status and JSONL transcript to prove whether a mid-turn
 * steer prompt was recorded into conversation history or the turn settled without recording it.
 *
 * Reads live status before scanning the transcript so a concurrent turn completion cannot race a
 * pre-flush transcript scan into a false negative. Uses `findTranscriptInput('claude-sdk', ...)`
 * with `operation.receipt.operationId` (the canonical UUID stamped onto `SDKUserMessage.uuid` by
 * `ClaudeSdkSession.steerTurn`), matching `user.uuid`, `user.mergedSendUuids`, and mid-turn folded
 * `attachment[queued_command].source_uuid`. Fails closed (`null`) when the transcript cannot prove
 * absence (for example a concurrent partial line or I/O failure).
 */
export async function probeClaudeSteeringTurn(
  m: MachineConfig,
  session: Session,
  operation: SteeringOperation,
  readStatus: typeof readManagedRuntimeStatus = readManagedRuntimeStatus,
): Promise<SteeringProbeOutcome | null> {
  const mailbox = readRuntimeSteer(m, session);
  if (
    mailbox !== null &&
    mailbox.operationId === operation.receipt.operationId &&
    mailbox.generation === operation.receipt.generation &&
    mailbox.phase === 'rejected'
  ) {
    return { found: true, recorded: false, turnSettled: true };
  }

  const nativeThreadId = session.nativeSession?.id;
  if (!nativeThreadId) return null;

  const status = readStatus(m, session);
  const snap = status.status === 'live' ? status.snapshot : null;
  const turnSettled =
    snap !== null &&
    (snap.generation !== operation.receipt.generation ||
      snap.turn?.id !== operation.receipt.turnId ||
      snap.turn?.status !== 'inProgress');

  let recorded = false;
  try {
    recorded = await findTranscriptInput('claude-sdk', {
      profile: claudeExecutorProfile(m, session),
      cwd: session.dir,
      nativeThreadId,
      clientId: operation.receipt.operationId,
    });
  } catch {
    return null;
  }

  if (!recorded && snap === null) return null;
  return { found: recorded || snap !== null, recorded, turnSettled };
}

export async function submitClaudeSteer(
  m: MachineConfig,
  session: Session,
  principal: ChatPrincipal,
  input: SteeringInput,
  signal: AbortSignal,
  readStatus: typeof readManagedRuntimeStatus,
  journal: SteeringJournal,
  fingerprint: string,
  requestSteer: typeof requestRuntimeSteer = requestRuntimeSteer,
) {
  if (input.images.length > 0) {
    await withPinnedAttachments(
      m,
      principal,
      input.target,
      input.operationId,
      input.images,
      async () => undefined,
      signal,
    );
  }
  requireSteeringTurn(m, session, input, readStatus);
  signal.throwIfAborted();
  const nowIso = new Date().toISOString();
  const operation: SteeringOperation = {
    fingerprint,
    principal: chatPrincipalKey(principal),
    phase: 'intent',
    reason: null,
    receipt: SteeringReceiptSchema.parse({
      protocol: 1,
      operationId: input.operationId,
      target: input.target,
      registrationGeneration: input.registrationGeneration,
      generation: input.generation,
      turnId: input.expectedTurnId,
      clientUserMessageId: `steer:${input.operationId}`,
      state: 'uncertain',
      recorded: false,
      recordedAt: null,
      turnSettled: false,
      observedAt: nowIso,
    }),
  };
  journal.operations.push(operation);
  writeSteeringJournal(m, session, journal);

  let outcome: Awaited<ReturnType<typeof requestRuntimeSteer>>;
  try {
    outcome = await requestSteer(
      m,
      session,
      {
        operationId: input.operationId,
        generation: input.generation,
        turnId: input.expectedTurnId,
        body: input.body,
        images: input.images,
      },
      signal,
    );
  } catch {
    outcome = { phase: 'uncertain', reason: 'native-acceptance-unresolved' };
  }

  if (outcome.phase === 'rejected') {
    journal.operations.pop();
    writeSteeringJournal(m, session, journal);
    if (outcome.reason === 'IDENTITY_MISMATCH')
      return steeringFailure('IDENTITY_MISMATCH');
    return steeringFailure('NOT_IDLE');
  }

  operation.phase = outcome.phase === 'submitted' ? 'submitted' : 'uncertain';
  operation.reason =
    outcome.phase === 'submitted'
      ? null
      : (outcome.reason ?? 'native-acceptance-unresolved');
  const probe = await probeClaudeSteeringTurn(m, session, operation, readStatus);
  const recorded = probe?.recorded === true;
  const turnSettled = probe?.turnSettled === true;
  if (recorded) {
    operation.phase = 'submitted';
    operation.reason = null;
  }
  const observedAt = new Date().toISOString();
  operation.receipt = {
    ...operation.receipt,
    state: operation.phase,
    recorded,
    recordedAt: recorded ? observedAt : null,
    turnSettled,
    observedAt,
  };
  writeSteeringJournal(m, session, journal);
  return operation.receipt;
}
