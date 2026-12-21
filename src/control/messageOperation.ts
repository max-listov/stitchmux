import { lstatSync } from 'node:fs';
import type { z } from 'zod';
import {
  type MessageOperationEvidence,
  MessageOperationReadSchema,
  type MessageOperationRecord,
  MessageOperationResultSchema,
} from '../chat/messageOperationSchema.ts';
import { messagePrincipal, readMessageJournal } from '../chat/messageOperationStore.ts';
import {
  inputTurnId,
  type RuntimeInput,
  readRuntimeInput,
  runtimeInputPath,
} from '../runtime/input.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { readChatHold } from '../session/status.ts';

import type { ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { sessionVisibleToGrant } from './grants/policy.ts';
import { findActiveAppGrantById } from './grants/store.ts';
import { controlTarget } from './target.ts';

function canReadMessageRecord(
  m: MachineConfig,
  s: Session,
  principal: ChatPrincipal,
  record: MessageOperationRecord,
): boolean {
  if (record.principal === messagePrincipal(principal)) return true;
  if (record.visibility !== 'session') return false;
  if (principal.kind === 'service') return true;
  if (principal.kind === 'cli') return principal.machine === m.rcPrefix;
  if (principal.kind === 'app-grant') {
    const grant = findActiveAppGrantById(m, principal.grantId);
    return grant !== null && sessionVisibleToGrant(grant, s);
  }
  return false;
}

/** Max age of an in-flight `dispatching` slot before a live owner's unresolved send reads `uncertain`. */
const DISPATCHING_IN_FLIGHT_MS = 30_000;

function safeReadRuntimeInput(m: MachineConfig, s: Session): RuntimeInput | null {
  try {
    return readRuntimeInput(m, s);
  } catch {
    return null;
  }
}

function safeRuntimeInputMtimeMs(m: MachineConfig, s: Session): number | null {
  try {
    const stat = lstatSync(runtimeInputPath(m, s));
    return stat.isFile() && !stat.isSymbolicLink() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

/**
 * A `dispatching` slot is treated as actively in flight only while the owner's runtime lease is
 * live, the turn has not already settled without recording `accepted`, and the dispatch has not
 * outlived its bounded in-flight window. Any dead owner, expired lease, or stale dispatch fails
 * closed to `uncertain`.
 */
function isActiveDispatchingInput(
  m: MachineConfig,
  s: Session,
  liveInput: RuntimeInput,
  now: number,
): boolean {
  const runtime = readManagedRuntimeStatus(m, s, now);
  if (runtime.status !== 'live' || runtime.snapshot === null) return false;
  const liveTurnId = inputTurnId(liveInput);
  if (runtime.snapshot.turn?.id === liveTurnId && runtime.snapshot.turn.status !== 'inProgress') {
    return false;
  }
  const dispatchedAtMs =
    liveInput.dispatchedAt !== undefined
      ? Date.parse(liveInput.dispatchedAt)
      : safeRuntimeInputMtimeMs(m, s);
  if (dispatchedAtMs === null || !Number.isFinite(dispatchedAtMs)) return false;
  return now - dispatchedAtMs <= DISPATCHING_IN_FLIGHT_MS;
}

/** Bounded metadata only: no provider call, transcript read, replay, or mutation on this path. */
export function readMessageOperation(
  m: MachineConfig,
  principal: ChatPrincipal,
  request: z.output<typeof MessageOperationReadSchema>,
  now = Date.now(),
) {
  const input = MessageOperationReadSchema.parse(request);
  const unavailable = () =>
    MessageOperationResultSchema.parse({ ...input, outcome: 'unavailable', evidence: null });
  try {
    const s = controlTarget(m, input.target);
    if (!hasNativeRuntime(s) || s.registrationGeneration !== input.registrationGeneration)
      return unavailable();
    const journal = readMessageJournal(m, s);
    const record = journal?.records.find(
      (item) => item.messageId === input.messageId && canReadMessageRecord(m, s, principal, item),
    );
    if (!journal || !record) return unavailable();
    if (record.expiresAt !== null && Date.parse(record.expiresAt) <= now)
      return MessageOperationResultSchema.parse({ ...input, outcome: 'expired', evidence: null });
    let state: MessageOperationEvidence['state'] =
      record.phase === 'preparing' ? 'uncertain' : record.phase;
    let turnId = record.turnId;
    let continuations = record.continuations;
    // Project live `input.json` read-only so observers see accurate pre-admission and
    // owner-confirmed states immediately without waiting for the next daemon delivery tick:
    // - `accepted`: exposes the confirmed turnId and continuations as `admitted`.
    // - `queued` / fresh live `dispatching`: prevents the daemon's crash-safety pre-write
    //   `uncertain` journal marker from flashing false delivery uncertainty during normal sends.
    // - `uncertain`: surfaces explicit owner uncertainty even before the journal catches up.
    if (record.expiresAt === null) {
      const liveInput = safeReadRuntimeInput(m, s);
      if (
        liveInput !== null &&
        liveInput.kind === 'message' &&
        liveInput.messageId === input.messageId
      ) {
        if (liveInput.phase === 'accepted') {
          const liveTurnId = inputTurnId(liveInput);
          const conflictsOtherRecord = journal.records.some(
            (item) => item.messageId !== record.messageId && item.turnId === liveTurnId,
          );
          if ((turnId === null || turnId === liveTurnId) && !conflictsOtherRecord) {
            if (turnId === null) {
              turnId = liveTurnId;
              state = 'admitted';
            }
            if (liveInput.continuations.length > continuations.length) {
              continuations = liveInput.continuations;
            }
          }
        } else if (turnId === null) {
          if (liveInput.phase === 'uncertain') {
            state = 'uncertain';
          } else if (
            record.phase === 'uncertain' &&
            (liveInput.phase === 'queued' ||
              (liveInput.phase === 'dispatching' && isActiveDispatchingInput(m, s, liveInput, now)))
          ) {
            state = 'queued';
          }
        }
      }
    }
    // A small local read, no provider call and no pane capture: this path stays bounded metadata.
    const hold = readChatHold(s.name);
    return MessageOperationResultSchema.parse({
      ...input,
      outcome: 'available',
      evidence: {
        state,
        nativeSession: journal.nativeSession,
        turnId,
        continuations,
        pendingApprovals: record.pendingApprovals,
        observedAt: record.observedAt,
        expiresAt: record.expiresAt,
        // Only about THIS letter. The daemon keeps one hold per recipient — the message it last
        // tried — so stamping that reason onto any waiting letter would confidently explain one
        // letter with another letter's evidence. A hold about something else is not evidence here,
        // and null says "not currently held", never "moving".
        hold:
          hold !== null && hold.msgId === input.messageId
            ? { kind: hold.kind, text: hold.reason.slice(0, 512), heldForMs: hold.heldForMs }
            : null,
      },
    });
  } catch {
    return unavailable();
  }
}
