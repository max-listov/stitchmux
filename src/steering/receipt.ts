import type { CodexControlConnection } from 'stitchkit/agent-executor/codex';
import { chatPrincipalKey } from '../chat/identity.ts';
import type { ChatPrincipal } from '../types.ts';
import {
  type SteeringJournal,
  type SteeringOperation,
  type SteeringReceipt,
  SteeringReceiptSchema,
} from './schema.ts';
import { steeringFailure } from './store.ts';

const STEERING_TURNS_PAGE_LIMIT = 20;
const STEERING_TURNS_MAX_PAGES = 8;

export interface SteeringProbeOutcome {
  readonly found: boolean;
  readonly recorded: boolean;
  readonly turnSettled: boolean;
}

export function priorSteering(
  journal: SteeringJournal,
  principal: ChatPrincipal,
  operationId: string,
  fingerprint?: string,
): SteeringOperation | null {
  const prior = journal.operations.find((row) => row.receipt.operationId === operationId);
  if (!prior) return null;
  if (
    prior.principal !== chatPrincipalKey(principal) ||
    (fingerprint !== undefined && prior.fingerprint !== fingerprint)
  )
    return steeringFailure('IDEMPOTENCY_CONFLICT');
  return prior;
}

export function isSteeringTerminal(receipt: SteeringReceipt): boolean {
  if (receipt.recorded === true && receipt.state !== 'submitted') return false;
  return receipt.recorded === true || receipt.turnSettled === true;
}

/**
 * Bounded reverse scan of provider turns for one exact turn and steering client identity.
 * Returns `null` when the provider cannot be reached; never infers absence from truncated items.
 */
export async function probeSteeringTurn(
  controls: Pick<CodexControlConnection, 'listTurns'>,
  threadId: string,
  turnId: string,
  clientUserMessageId: string,
  signal?: AbortSignal,
): Promise<SteeringProbeOutcome | null> {
  const seenCursors = new Set<string>();
  let cursor: string | null | undefined;
  try {
    for (let pageIndex = 0; pageIndex < STEERING_TURNS_MAX_PAGES; pageIndex += 1) {
      signal?.throwIfAborted();
      const page = await controls.listTurns(
        {
          threadId,
          limit: STEERING_TURNS_PAGE_LIMIT,
          itemsView: 'full',
          sortDirection: 'desc',
          ...(cursor ? { cursor } : {}),
        },
        signal ? { signal } : undefined,
      );
      const turn = page.data.find((entry) => entry.id === turnId);
      if (turn !== undefined) {
        const recorded = turn.items.some(
          (item) => item.type === 'userMessage' && item.clientId === clientUserMessageId,
        );
        const settled = turn.status !== 'inProgress';
        const fullItems = turn.itemsView === undefined || turn.itemsView === 'full';
        return {
          found: true,
          recorded,
          // Positive clientId match is authoritative; asserting absence requires full items.
          turnSettled: recorded ? settled : fullItems && settled,
        };
      }
      const next = page.nextCursor ?? null;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return { found: false, recorded: false, turnSettled: false };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return null;
  }
}

/**
 * Monotonically advances a steering operation from provider turn evidence.
 * Confirmed `submitted` never regresses to `uncertain`; unchanged probes keep `observedAt`.
 */
export function advanceSteeringOperation(
  operation: SteeringOperation,
  outcome: SteeringProbeOutcome | null,
  nowIso: string,
): { changed: boolean; operation: SteeringOperation } {
  const prev = operation.receipt;
  if (outcome === null) {
    if (
      prev.recorded === true &&
      (operation.phase !== 'submitted' || prev.state !== 'submitted')
    ) {
      const nextOperation: SteeringOperation = {
        ...operation,
        phase: 'submitted',
        reason: null,
        receipt: SteeringReceiptSchema.parse({
          ...prev,
          state: 'submitted',
          observedAt: nowIso,
        }),
      };
      return { changed: true, operation: nextOperation };
    }
    if (operation.phase !== 'intent') return { changed: false, operation };
    const nextOperation: SteeringOperation = {
      ...operation,
      phase: 'uncertain',
      reason: 'native-acceptance-unresolved',
      receipt: SteeringReceiptSchema.parse({
        ...prev,
        state: 'uncertain',
        recorded: prev.recorded ?? false,
        recordedAt: prev.recordedAt ?? null,
        turnSettled: prev.turnSettled ?? false,
        observedAt: nowIso,
      }),
    };
    return { changed: true, operation: nextOperation };
  }

  const nextRecorded = prev.recorded === true || outcome.recorded;
  const nextRecordedAt =
    prev.recordedAt !== undefined && prev.recordedAt !== null
      ? prev.recordedAt
      : outcome.recorded
        ? nowIso
        : null;
  const nextTurnSettled = prev.turnSettled === true || outcome.turnSettled;
  const nextPhase: SteeringOperation['phase'] =
    nextRecorded || operation.phase === 'submitted' ? 'submitted' : 'uncertain';
  const nextReason = nextPhase === 'submitted' ? null : 'native-acceptance-unresolved';

  const receiptUnchanged =
    operation.phase === nextPhase &&
    operation.reason === nextReason &&
    prev.state === nextPhase &&
    prev.recorded === nextRecorded &&
    prev.recordedAt === nextRecordedAt &&
    prev.turnSettled === nextTurnSettled;

  // Preserve legacy `submitted` records untouched when an indeterminate scan finds no new facts.
  const legacyNoNewFacts =
    prev.recorded === undefined &&
    prev.turnSettled === undefined &&
    !outcome.found &&
    operation.phase === nextPhase &&
    operation.reason === nextReason &&
    prev.state === nextPhase;

  if (receiptUnchanged || legacyNoNewFacts) {
    return { changed: false, operation };
  }

  const nextOperation: SteeringOperation = {
    ...operation,
    phase: nextPhase,
    reason: nextReason,
    receipt: SteeringReceiptSchema.parse({
      ...prev,
      state: nextPhase,
      recorded: nextRecorded,
      recordedAt: nextRecordedAt,
      turnSettled: nextTurnSettled,
      observedAt: nowIso,
    }),
  };
  return { changed: true, operation: nextOperation };
}
