import { lstatSync, readFileSync } from 'node:fs';
import { antigravityTranscriptPath } from '../agent/antigravity/transcript.ts';
import {
  createFullTranscriptLookup,
  isAntigravityContentTruncated,
  unwrapAntigravityUserInput,
} from '../agent/antigravity/userInput.ts';
import { num, str } from '../agent/transcript/normalize.ts';
import { withPinnedAttachments } from '../attachments/pins.ts';
import { chatPrincipalKey } from '../chat/identity.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { readRuntimeSteer, requestRuntimeSteer } from '../runtime/steer.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { isRecord } from '../util/record.ts';
import { requireSteeringTurn } from './preflight.ts';
import type { SteeringProbeOutcome } from './receipt.ts';
import {
  type SteeringInput,
  type SteeringJournal,
  type SteeringOperation,
  SteeringReceiptSchema,
} from './schema.ts';
import { steeringBodyDigest, steeringFailure, writeSteeringJournal } from './store.ts';

const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;

function readTranscriptLines(transcriptPath: string): string[] | null {
  try {
    const stat = lstatSync(transcriptPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_TRANSCRIPT_SCAN_BYTES)
      return null;
    return readFileSync(transcriptPath, 'utf8').split('\n');
  } catch {
    return null;
  }
}

/** Highest `step_index` currently persisted in an Antigravity transcript, or `-1` when absent. */
function readAntigravityTranscriptMaxStep(m: MachineConfig, session: Session): number {
  const path = antigravityTranscriptPath(session, m);
  if (!path) return -1;
  const lines = readTranscriptLines(path);
  if (!lines) return -1;
  let maxStep = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) continue;
      const step = num(parsed.step_index);
      if (step !== null && step > maxStep) maxStep = step;
      if (maxStep >= 0) break;
    } catch {
      /* Ignore incomplete trailing line being written concurrently. */
    }
  }
  return maxStep;
}

/**
 * Probes an Antigravity session's transcript and live runtime status to prove whether a mid-turn
 * steer prompt was recorded into conversation history or the turn settled without recording it.
 */
export function probeAntigravitySteeringTurn(
  m: MachineConfig,
  session: Session,
  operation: SteeringOperation,
  readStatus: typeof readManagedRuntimeStatus = readManagedRuntimeStatus,
): SteeringProbeOutcome | null {
  const mailbox = readRuntimeSteer(m, session);
  if (
    mailbox !== null &&
    mailbox.operationId === operation.receipt.operationId &&
    mailbox.generation === operation.receipt.generation &&
    mailbox.phase === 'rejected'
  ) {
    return { found: true, recorded: false, turnSettled: true };
  }

  const status = readStatus(m, session);
  const snap = status.status === 'live' ? status.snapshot : null;
  const turnSettled =
    snap !== null &&
    (snap.generation !== operation.receipt.generation ||
      snap.turn?.id !== operation.receipt.turnId ||
      snap.turn?.status !== 'inProgress');

  let recorded = false;
  const transcriptPath = antigravityTranscriptPath(session, m);
  if (transcriptPath) {
    const lines = readTranscriptLines(transcriptPath);
    if (lines !== null) {
      const afterStep = operation.afterStepIndex ?? -1;
      const expectedDigest = operation.bodyDigest;
      const idMarker = `id: ${operation.receipt.operationId}`;
      const fullLookup = createFullTranscriptLookup(transcriptPath);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const trimmed = lines[i]?.trim();
        if (!trimmed?.includes('"USER_INPUT"')) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isRecord(parsed) || str(parsed.type) !== 'USER_INPUT') continue;
        const stepIndex = num(parsed.step_index);
        if (stepIndex !== null && stepIndex <= afterStep) break;
        let content = str(parsed.content) ?? '';
        if (isAntigravityContentTruncated(parsed)) {
          const full = fullLookup.content(i + 1, stepIndex ?? i + 1, 'USER_INPUT');
          if (full !== null) content = full;
        }
        if (!content) continue;
        const unwrapped = unwrapAntigravityUserInput(content);
        if (
          (expectedDigest !== undefined &&
            steeringBodyDigest(unwrapped) === expectedDigest) ||
          unwrapped.includes(idMarker)
        ) {
          recorded = true;
          break;
        }
      }
    }
  }

  if (!recorded && snap === null && transcriptPath === null) return null;
  return { found: recorded || snap !== null, recorded, turnSettled };
}

export async function submitAntigravitySteer(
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
  const afterStepIndex = readAntigravityTranscriptMaxStep(m, session);
  const bodyDigest = steeringBodyDigest(input.body);
  const nowIso = new Date().toISOString();
  const operation: SteeringOperation = {
    fingerprint,
    principal: chatPrincipalKey(principal),
    phase: 'intent',
    reason: null,
    bodyDigest,
    afterStepIndex,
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
  const probe = probeAntigravitySteeringTurn(m, session, operation, readStatus);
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
