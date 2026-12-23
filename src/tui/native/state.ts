import type { LogRow } from '../../chat/feedSchema.ts';
import type { ControlRow } from '../../control/schema/core.ts';
import type { ControlNativeSnapshot } from '../../control/schema/native.ts';
import type { History } from '../../conversation/history.ts';
import {
  type LiveContent,
  NO_LIVE_CONTENT,
  withFrame,
} from '../../conversation/liveContent.ts';
import { besideStored, type TurnNow } from '../../conversation/liveStored.ts';
import {
  badgeFromLogRow,
  extractMessageId,
  type MessageBadge,
} from '../../conversation/sender.ts';
import type { PermissionMode } from '../../runtime/projectionSchema.ts';
import type { AcceptedTurnOptions } from '../../runtime/selectionSchema.ts';
import { isOneOf } from '../../util/oneOf.ts';
import type {
  ControlTranscriptResult,
  DetailMode,
  ManagedPeerTarget,
  NativeClientState,
  NativeFailureInfo,
  NativePendingItem,
  NativeSessionState,
  SystemNotice,
} from './types.ts';

const MAX_NOTICES = 40;

export function createInitialNativeClientState(o: {
  readonly target: ManagedPeerTarget;
  readonly isRemote: boolean;
  readonly registrationGeneration?: string | null;
  readonly detail?: DetailMode;
  readonly showReasoning?: boolean;
}): NativeClientState {
  return {
    target: o.target,
    isRemote: o.isRemote,
    registrationGeneration: o.registrationGeneration ?? null,
    generation: null,
    sequence: 0,
    connectionStatus: 'connecting',
    failure: null,
    sessionState: 'unknown',
    turn: null,
    chatEnabled: null,
    contextUsage: null,
    permissionMode: null,
    selection: null,
    nativeSelection: null,
    driverCapabilities: null,
    plan: null,
    subagents: [],
    backgroundTasks: [],
    scheduledWaits: [],
    pending: [],
    omittedPending: 0,
    pendingRefreshNonce: 0,
    live: NO_LIVE_CONTENT,
    transcriptMessages: [],
    history: null,
    transcriptLoaded: false,
    transcriptCursorLine: null,
    transcriptSupported: true,
    needsTranscriptRefresh: false,
    optimisticMessages: [],
    notices: [],
    detail: o.detail ?? 'compact',
    showReasoning: o.showReasoning ?? false,
    showPlan: true,
  };
}

function deriveState(
  snap: ControlNativeSnapshot,
  pending: readonly NativePendingItem[],
  { items }: LiveContent,
): NativeSessionState {
  if (snap.state !== undefined) return snap.state;
  if (snap.status === 'unavailable') return 'unknown';
  if (pending.some((p) => p.kind === 'approval')) return 'waiting-approval';
  if (pending.some((p) => p.kind === 'input')) return 'waiting-input';
  if (snap.turn?.status === 'inProgress') return 'working';
  for (const it of items.values()) {
    if (
      !it.complete &&
      (it.kind === 'assistant' || it.kind === 'reasoning-summary' || it.kind === 'tool')
    ) {
      return 'working';
    }
  }
  return 'idle';
}

const turnNow = (
  turn: NativeClientState['turn'],
  state: NativeSessionState,
): TurnNow => ({
  activeTurnId: turn?.status === 'inProgress' ? turn.id : null,
  isIdle: state === 'idle',
});

/** Pure reducer applying one `ControlNativeSnapshot` frame (`null | initial | gap | generation | context`). */
export function applyNativeSnapshot(
  state: NativeClientState,
  snap: ControlNativeSnapshot,
): NativeClientState {
  const frame = withFrame(state.live, snap, state.transcriptCursorLine);

  const nextPending =
    snap.omittedPending > 0
      ? [
          ...new Map(
            [...state.pending, ...snap.pending].map((p) => [p.requestId, p]),
          ).values(),
        ]
      : snap.pending;
  const nextTurn = snap.turn !== undefined ? snap.turn : state.turn;
  const nextSessionState = deriveState(snap, nextPending, frame.live);
  const live =
    state.transcriptSupported && state.transcriptLoaded
      ? besideStored(
          frame.live,
          state.transcriptMessages,
          state.transcriptCursorLine,
          turnNow(nextTurn, nextSessionState),
          frame.baseline,
        )
      : frame.live;
  const sawUnreconciledTerminal = [...frame.endedTurns].some((id) =>
    live.endedTurns.has(id),
  );
  const turnChanged = nextTurn !== null && nextTurn.id !== state.turn?.id;

  return {
    ...state,
    registrationGeneration: snap.registrationGeneration ?? state.registrationGeneration,
    generation: snap.generation,
    sequence: snap.sequence,
    connectionStatus: snap.status === 'live' ? 'live' : state.connectionStatus,
    failure: snap.status === 'live' ? null : state.failure,
    sessionState: nextSessionState,
    turn: nextTurn,
    chatEnabled: snap.chatEnabled ?? state.chatEnabled,
    contextUsage:
      snap.contextUsage !== undefined ? snap.contextUsage : state.contextUsage,
    permissionMode:
      snap.permissionMode !== undefined ? snap.permissionMode : state.permissionMode,
    selection: snap.selection ?? state.selection,
    nativeSelection: snap.nativeSelection ?? state.nativeSelection,
    driverCapabilities: snap.driverCapabilities ?? state.driverCapabilities,
    plan: snap.plan !== undefined ? snap.plan : state.plan,
    subagents: snap.subagents ?? state.subagents,
    backgroundTasks: snap.backgroundTasks ?? state.backgroundTasks,
    scheduledWaits: snap.scheduledWaits ?? state.scheduledWaits,
    pending: nextPending,
    omittedPending: snap.omittedPending,
    pendingRefreshNonce:
      snap.omittedPending > 0 ? state.pendingRefreshNonce + 1 : state.pendingRefreshNonce,
    live,
    needsTranscriptRefresh:
      state.needsTranscriptRefresh ||
      sawUnreconciledTerminal ||
      turnChanged ||
      snap.reset === 'context',
  };
}

/** Reconcile canonical `transcript.read` history with live overlay items and optimistic sends. */
export function applyTranscriptResult(
  state: NativeClientState,
  result: Pick<ControlTranscriptResult, 'messages'> & { cursor: { line: number | null } },
  history: History | null = null,
): NativeClientState {
  const nextCursor = result.cursor.line;
  const seenIds = new Set(
    result.messages.flatMap(
      (message) => extractMessageId(message.text, message.envelope) ?? [],
    ),
  );

  return {
    ...state,
    transcriptMessages: result.messages,
    history,
    transcriptLoaded: true,
    transcriptCursorLine: nextCursor,
    transcriptSupported: true,
    needsTranscriptRefresh: false,
    optimisticMessages: state.optimisticMessages.filter((m) => !seenIds.has(m.messageId)),
    live: besideStored(
      state.live,
      result.messages,
      nextCursor,
      turnNow(state.turn, state.sessionState),
    ),
  };
}

/** The stored conversation read again at its end, through the reader that keeps its older pages. */
export const applyHistoryRefresh = (state: NativeClientState, history: History) =>
  applyTranscriptResult(
    state,
    { messages: [...history.recent], cursor: { line: history.lastLine } },
    history,
  );

/** Older pages read in above what is shown; nothing at the live end changes. */
export const applyOlderHistory = (state: NativeClientState, history: History) => ({
  ...state,
  history,
});

export const applyTranscriptUnsupported = (s: NativeClientState): NativeClientState => ({
  ...s,
  transcriptSupported: false,
  needsTranscriptRefresh: false,
});

export function applyOptimisticSend(
  state: NativeClientState,
  input: {
    readonly messageId: string;
    readonly body: string;
    readonly at: string;
    readonly badge?: MessageBadge;
  },
): NativeClientState {
  if (state.optimisticMessages.some((m) => m.messageId === input.messageId)) return state;
  if (
    state.transcriptMessages.some(
      (m) => extractMessageId(m.text, m.envelope) === input.messageId,
    )
  )
    return state;
  return {
    ...state,
    optimisticMessages: [
      ...state.optimisticMessages,
      {
        messageId: input.messageId,
        body: input.body,
        at: input.at,
        source: 'local-send',
        badge: input.badge ?? { kind: 'you', label: 'you' },
      },
    ],
  };
}

/** Remove a failed optimistic message so it never lingers as sent. */
export function removeOptimisticSend(
  state: NativeClientState,
  messageId: string,
): NativeClientState {
  if (!state.optimisticMessages.some((m) => m.messageId === messageId)) return state;
  return {
    ...state,
    optimisticMessages: state.optimisticMessages.filter((m) => m.messageId !== messageId),
  };
}

export function applyChatLogRow(
  state: NativeClientState,
  row: LogRow,
): NativeClientState {
  const messageId = row.messageId ?? `${row.ts}:${row.from}:${row.body.slice(0, 32)}`;
  if (
    row.messageId &&
    state.transcriptMessages.some(
      (m) => extractMessageId(m.text, m.envelope) === row.messageId,
    )
  )
    return state;
  const entry = {
    messageId,
    body: row.body,
    at: row.ts,
    source: 'chat-log' as const,
    badge: badgeFromLogRow(row),
  };
  const idx = state.optimisticMessages.findIndex((m) => m.messageId === messageId);
  if (idx === -1)
    return { ...state, optimisticMessages: [...state.optimisticMessages, entry] };
  const updated = [...state.optimisticMessages];
  updated[idx] = entry;
  return { ...state, optimisticMessages: updated };
}

const LIVE_STATES: readonly NativeSessionState[] = [
  'working',
  'compacting',
  'idle',
  'waiting-approval',
  'waiting-input',
];

export function applySessionRow(
  state: NativeClientState,
  row: ControlRow,
): NativeClientState {
  const phase = row.sleep?.phase;
  const conn =
    phase === 'sleeping' || phase === 'requested'
      ? 'sleeping'
      : phase === 'waking'
        ? 'waking'
        : row.state === 'blocked'
          ? 'blocked'
          : state.connectionStatus;
  return {
    ...state,
    registrationGeneration: row.registrationGeneration ?? state.registrationGeneration,
    connectionStatus: conn,
    sessionState: isOneOf(LIVE_STATES, row.state) ? row.state : state.sessionState,
    turn: row.turn ?? state.turn,
    chatEnabled: state.chatEnabled ?? row.capabilities.message,
    selection: row.selection ?? state.selection,
    nativeSelection: row.nativeSelection ?? state.nativeSelection,
    driverCapabilities: row.driverCapabilities ?? state.driverCapabilities,
  };
}

export function applyConnectionFailure(
  state: NativeClientState,
  failure: NativeFailureInfo,
): NativeClientState {
  const byCode: Record<string, NativeClientState['connectionStatus']> = {
    SESSION_SLEEPING: 'sleeping',
    ARCHIVED: 'archived',
    SESSION_BLOCKED: 'blocked',
  };
  const mapped = failure.code ? byCode[failure.code] : undefined;
  if (mapped)
    return { ...state, connectionStatus: mapped, sessionState: 'unknown', failure };
  return {
    ...state,
    connectionStatus: failure.retryable ? 'reconnecting' : 'error',
    failure,
  };
}

export const applyWakingState = (s: NativeClientState): NativeClientState => ({
  ...s,
  connectionStatus: 'waking',
  failure: null,
});

let noticeSeq = 0;

export function applyNotice(
  state: NativeClientState,
  n: Omit<SystemNotice, 'id' | 'at'> & { readonly id?: string; readonly at?: string },
): NativeClientState {
  noticeSeq += 1;
  const item: SystemNotice = {
    id: n.id ?? `${Date.now()}-${noticeSeq}`,
    at: n.at ?? new Date().toISOString(),
    text: n.text,
    level: n.level,
  };
  const next = [...state.notices, item];
  return {
    ...state,
    notices: next.length > MAX_NOTICES ? next.slice(-MAX_NOTICES) : next,
  };
}

export const applySelectionUpdate = (
  s: NativeClientState,
  selection: AcceptedTurnOptions,
) => ({
  ...s,
  selection,
});
export const applyPermissionUpdate = (
  s: NativeClientState,
  permissionMode: PermissionMode,
) => ({
  ...s,
  permissionMode,
});
export const applyChatEnabledUpdate = (s: NativeClientState, chatEnabled: boolean) => ({
  ...s,
  chatEnabled,
});
export const applyViewPrefs = (
  s: NativeClientState,
  p: {
    readonly detail?: DetailMode;
    readonly showReasoning?: boolean;
    readonly showPlan?: boolean;
  },
): NativeClientState => ({ ...s, ...p });
