import type { LogRow } from '../../chat/feedSchema.ts';
import type { ControlRow } from '../../control/schema/core.ts';
import type { ControlNativeSnapshot } from '../../control/schema/native.ts';
import type { PermissionMode } from '../../runtime/projectionSchema.ts';
import type { AcceptedTurnOptions } from '../../runtime/selectionSchema.ts';
import { badgeFromLogRow, extractMessageId } from './framing.ts';
import { applyContentRecord, contentItemKey, reconcileItemsWithTranscript } from './reconcile.ts';
import type {
  ControlTranscriptResult,
  DetailMode,
  LiveContentItem,
  ManagedPeerTarget,
  MessageBadge,
  NativeClientState,
  NativeFailureInfo,
  NativePendingItem,
  NativeSessionState,
  SystemNotice,
} from './types.ts';

export { contentItemKey, sliceUtf8FromByteOffset } from './reconcile.ts';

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
    liveItems: new Map(),
    liveItemOrder: [],
    terminalTurns: new Map(),
    transcriptMessages: [],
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
  items: ReadonlyMap<string, LiveContentItem>,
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

/** Pure reducer applying one `ControlNativeSnapshot` frame (`null | initial | gap | generation | context`). */
export function applyNativeSnapshot(
  state: NativeClientState,
  snap: ControlNativeSnapshot,
): NativeClientState {
  const fullReset =
    snap.reset === 'initial' || snap.reset === 'generation' || snap.reset === 'context';
  const nextItems = fullReset ? new Map<string, LiveContentItem>() : new Map(state.liveItems);
  let nextOrder = fullReset ? [] : [...state.liveItemOrder];
  const nextTerm = fullReset ? new Map<string, number | null>() : new Map(state.terminalTurns);

  const baselineKeys = new Set<string>();
  const touchedTerminalTurns = new Set<string>();
  const processRecord = (r: ControlNativeSnapshot['records'][number], fromBaseline: boolean) => {
    const key = contentItemKey(r.turnId, r.itemId);
    if (fromBaseline) baselineKeys.add(key);
    else baselineKeys.delete(key);
    applyContentRecord(nextItems, nextOrder, r);
    if (r.kind === 'terminal' && r.turnId !== null) {
      touchedTerminalTurns.add(r.turnId);
      if (!nextTerm.has(r.turnId)) nextTerm.set(r.turnId, state.transcriptCursorLine);
      for (const [k, it] of nextItems) {
        if (it.turnId === r.turnId && !it.complete) nextItems.set(k, { ...it, complete: true });
      }
    }
  };
  for (const r of snap.baseline) processRecord(r, true);
  for (const r of snap.records) processRecord(r, false);

  const nextPending =
    snap.omittedPending > 0
      ? [...new Map([...state.pending, ...snap.pending].map((p) => [p.requestId, p])).values()]
      : snap.pending;
  const nextTurn = snap.turn !== undefined ? snap.turn : state.turn;
  const nextSessionState = deriveState(snap, nextPending, nextItems);
  const activeTurnId = nextTurn?.status === 'inProgress' ? nextTurn.id : null;

  if (baselineKeys.size > 0 && state.transcriptSupported && state.transcriptLoaded) {
    nextOrder = reconcileItemsWithTranscript(
      nextItems,
      nextOrder,
      nextTerm,
      state.transcriptMessages,
      {
        activeTurnId,
        baselineKeys,
        isIdle: nextSessionState === 'idle',
        transcriptLoaded: state.transcriptLoaded,
      },
    );
  }

  let sawUnreconciledTerminal = false;
  for (const turnId of touchedTerminalTurns) {
    if (nextTerm.has(turnId)) {
      sawUnreconciledTerminal = true;
      break;
    }
  }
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
    contextUsage: snap.contextUsage !== undefined ? snap.contextUsage : state.contextUsage,
    permissionMode: snap.permissionMode !== undefined ? snap.permissionMode : state.permissionMode,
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
    liveItems: nextItems,
    liveItemOrder: nextOrder,
    terminalTurns: nextTerm,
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
  result: ControlTranscriptResult,
): NativeClientState {
  const nextCursor = result.cursor.line;
  const seenIds = new Set<string>();
  const seenTools = new Set<string>();
  for (const m of result.messages) {
    const id = extractMessageId(m.text, m.envelope);
    if (id) seenIds.add(id);
    if (m.toolCallId) seenTools.add(m.toolCallId);
  }
  const nextItems = new Map(state.liveItems);
  const nextTerm = new Map(state.terminalTurns);
  const dropped = new Set<string>();
  const drop = (k: string) => {
    nextItems.delete(k);
    dropped.add(k);
  };
  for (const [turnId, cursorAt] of state.terminalTurns) {
    const adv = nextCursor !== null && cursorAt !== null && nextCursor > cursorAt;
    if (!adv) continue;
    for (const [k, it] of nextItems) {
      if (
        it.turnId === turnId &&
        (it.kind !== 'tool' || (it.tool?.callId != null && seenTools.has(it.tool.callId)))
      ) {
        if (
          it.kind === 'assistant' ||
          it.kind === 'reasoning-summary' ||
          it.kind === 'tool' ||
          (it.kind === 'terminal' && it.status !== 'failed')
        )
          drop(k);
      }
    }
    nextTerm.delete(turnId);
  }
  for (const [k, it] of nextItems) {
    if (
      it.kind === 'tool' &&
      it.complete &&
      it.tool?.callId != null &&
      seenTools.has(it.tool.callId)
    )
      drop(k);
  }

  let nextOrder =
    dropped.size > 0
      ? state.liveItemOrder.filter((k) => !dropped.has(k))
      : [...state.liveItemOrder];
  const activeTurnId = state.turn?.status === 'inProgress' ? state.turn.id : null;
  nextOrder = reconcileItemsWithTranscript(nextItems, nextOrder, nextTerm, result.messages, {
    activeTurnId,
    isIdle: state.sessionState === 'idle',
    transcriptLoaded: true,
  });
  if (nextCursor !== null) {
    for (const [turnId, cursorAt] of nextTerm) {
      if (cursorAt === null) nextTerm.set(turnId, nextCursor);
    }
  }

  return {
    ...state,
    transcriptMessages: result.messages,
    transcriptLoaded: true,
    transcriptCursorLine: nextCursor,
    transcriptSupported: true,
    needsTranscriptRefresh: false,
    optimisticMessages: state.optimisticMessages.filter((m) => !seenIds.has(m.messageId)),
    liveItems: nextItems,
    liveItemOrder: nextOrder,
    terminalTurns: nextTerm,
  };
}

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
    state.transcriptMessages.some((m) => extractMessageId(m.text, m.envelope) === input.messageId)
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

export function applyChatLogRow(state: NativeClientState, row: LogRow): NativeClientState {
  const messageId = row.messageId ?? `${row.ts}:${row.from}:${row.body.slice(0, 32)}`;
  if (
    row.messageId &&
    state.transcriptMessages.some((m) => extractMessageId(m.text, m.envelope) === row.messageId)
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
  if (idx === -1) return { ...state, optimisticMessages: [...state.optimisticMessages, entry] };
  const updated = [...state.optimisticMessages];
  updated[idx] = entry;
  return { ...state, optimisticMessages: updated };
}

export function applySessionRow(state: NativeClientState, row: ControlRow): NativeClientState {
  const phase = row.sleep?.phase;
  const conn =
    phase === 'sleeping' || phase === 'requested'
      ? 'sleeping'
      : phase === 'waking'
        ? 'waking'
        : row.state === 'blocked'
          ? 'blocked'
          : state.connectionStatus;
  const liveStates = new Set<string>([
    'working',
    'compacting',
    'idle',
    'waiting-approval',
    'waiting-input',
  ]);
  return {
    ...state,
    registrationGeneration: row.registrationGeneration ?? state.registrationGeneration,
    connectionStatus: conn,
    sessionState: liveStates.has(row.state)
      ? (row.state as NativeSessionState)
      : state.sessionState,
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
  if (mapped) return { ...state, connectionStatus: mapped, sessionState: 'unknown', failure };
  return { ...state, connectionStatus: failure.retryable ? 'reconnecting' : 'error', failure };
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
  return { ...state, notices: next.length > MAX_NOTICES ? next.slice(-MAX_NOTICES) : next };
}

export const applySelectionUpdate = (s: NativeClientState, selection: AcceptedTurnOptions) => ({
  ...s,
  selection,
});
export const applyPermissionUpdate = (s: NativeClientState, permissionMode: PermissionMode) => ({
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
