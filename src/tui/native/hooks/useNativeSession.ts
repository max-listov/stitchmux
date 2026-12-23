import { randomUUID } from 'node:crypto';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ControlCommand } from '../../../agent/claude/native/commandSchema.ts';
import type { ContentCursor } from '../../../content/schema.ts';
import { classifyControlFailure } from '../../../control/client/errors.ts';
import type { ControlNativeSnapshot } from '../../../control/schema/native.ts';
import {
  ConversationReader,
  ConversationUnavailable,
} from '../../../conversation/reader.ts';
import type { PermissionMode } from '../../../runtime/projectionSchema.ts';
import type { AcceptedTurnOptions } from '../../../runtime/selectionSchema.ts';
import { useSpinner } from '../../hooks/useSpinner.ts';
import { abortableSleep } from '../remoteStream.ts';
import {
  applyChatEnabledUpdate,
  applyChatLogRow,
  applyConnectionFailure,
  applyHistoryRefresh,
  applyNativeSnapshot,
  applyNotice,
  applyOlderHistory,
  applyOptimisticSend,
  applyPermissionUpdate,
  applySelectionUpdate,
  applySessionRow,
  applyTranscriptUnsupported,
  applyViewPrefs,
  applyWakingState,
  createInitialNativeClientState,
  removeOptimisticSend,
} from '../state.ts';
import type {
  DetailMode,
  NativeApprovalDecision,
  NativeClientState,
  NativeClientTransport,
  NativePendingItem,
  TerminalClientConfig,
} from '../types.ts';

const COALESCE_MS = 60;
const TRANSCRIPT_DEBOUNCE_MS = 120;
/** Stored messages asked for at a time: a page crosses a network for a session on another machine. */
const TRANSCRIPT_PAGE_LINES = 120;
const RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 5_000] as const;

export interface UseNativeSessionResult {
  readonly state: NativeClientState;
  readonly spin: string;
  readonly isBusy: boolean;
  readonly sending: boolean;
  readonly compacting: boolean;
  readonly nativeCommands: readonly ControlCommand[];
  readonly sendMessage: (body: string) => Promise<void>;
  readonly respondPending: (
    item: NativePendingItem,
    payload: {
      readonly decision?: NativeApprovalDecision | null;
      readonly answers?: Record<string, string[]> | null;
    },
  ) => Promise<void>;
  readonly interruptTurn: () => Promise<void>;
  readonly wakeSession: () => Promise<void>;
  readonly reconnect: () => void;
  /** Read the stored conversation further up. */
  readonly older: (budgetMs: number, signal: AbortSignal) => Promise<void>;
  readonly addNotice: (text: string, level?: 'info' | 'warn' | 'error') => void;
  readonly setDetail: (detail: DetailMode) => void;
  readonly setShowReasoning: (show: boolean) => void;
  readonly togglePlan: () => void;
  readonly setCompacting: (active: boolean) => void;
  readonly onSelectionUpdated: (selection: AcceptedTurnOptions) => void;
  readonly onPermissionUpdated: (mode: PermissionMode) => void;
  readonly onChatUpdated: (enabled: boolean) => void;
  readonly onSlept: () => void;
}

export function useNativeSession(
  transport: NativeClientTransport,
  config: TerminalClientConfig,
): UseNativeSessionResult {
  const [state, setState] = useState<NativeClientState>(() =>
    createInitialNativeClientState({
      target: transport.target,
      isRemote: transport.isRemote,
      detail: config.detail,
      showReasoning: config.showReasoning,
    }),
  );
  const [sending, setSending] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [nativeCommands, setNativeCommands] = useState<readonly ControlCommand[]>([]);
  const [watchNonce, setWatchNonce] = useState(0);

  const stateRef = useRef(state);
  stateRef.current = state;
  const cursorRef = useRef<ContentCursor | null>(null);
  const autoWokeRef = useRef(false);
  const commandsLoadedRef = useRef(false);
  const pendingFramesRef = useRef<ControlNativeSnapshot[]>([]);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFetchRef = useRef<{
    transport: NativeClientTransport;
    abort: AbortController;
    inFlight: boolean;
  } | null>(null);

  const flushFrames = useCallback(() => {
    flushTimerRef.current = null;
    const batch = pendingFramesRef.current;
    if (batch.length === 0) return;
    pendingFramesRef.current = [];
    setState((prev) => {
      let next = prev;
      for (const frame of batch) next = applyNativeSnapshot(next, frame);
      return next;
    });
  }, []);

  const enqueueFrame = useCallback(
    (frame: ControlNativeSnapshot) => {
      cursorRef.current = { generation: frame.generation, sequence: frame.sequence };
      pendingFramesRef.current.push(frame);
      if (flushTimerRef.current === null) {
        flushTimerRef.current = setTimeout(flushFrames, COALESCE_MS);
      }
    },
    [flushFrames],
  );

  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      pendingFramesRef.current = [];
    };
  }, []);

  const addNotice = useCallback(
    (text: string, level: 'info' | 'warn' | 'error' = 'info') => {
      setState((prev) => applyNotice(prev, { text, level }));
    },
    [],
  );

  const reconnect = useCallback(() => {
    setWatchNonce((n) => n + 1);
  }, []);

  const reader = useMemo(
    () =>
      new ConversationReader({
        pageLines: TRANSCRIPT_PAGE_LINES,
        read: (window, signal) => transport.readTranscript(window, signal),
      }),
    [transport],
  );
  const older = useCallback(
    async (budgetMs: number, signal: AbortSignal) => {
      const history = await reader.older(signal, budgetMs);
      setState((prev) => applyOlderHistory(prev, history));
    },
    [reader],
  );

  const refreshTranscript = useCallback(
    async (signal: AbortSignal) => {
      if (!stateRef.current.transcriptSupported) return;
      try {
        const history = await reader.refresh(signal);
        setState((prev) => applyHistoryRefresh(prev, history));
      } catch (error) {
        // Nothing stored to read yet: the live stream is the conversation until there is.
        if (signal.aborted || error instanceof ConversationUnavailable) return;
        const classified = classifyControlFailure(error);
        if (classified.code === 'UNSUPPORTED') {
          setState((prev) => applyTranscriptUnsupported(prev));
        }
      }
    },
    [reader],
  );

  const triggerWake = useCallback(
    async (signal?: AbortSignal): Promise<boolean> => {
      setState((prev) => applyWakingState(prev));
      try {
        let regGen = stateRef.current.registrationGeneration;
        if (regGen === null) {
          const row = await transport.getSession(signal);
          setState((prev) => applySessionRow(prev, row));
          regGen = row.registrationGeneration;
        }
        if (regGen === null) {
          addNotice('Cannot wake session: missing registrationGeneration.', 'error');
          return false;
        }
        await transport.wakeSession(
          { registrationGeneration: regGen, operationId: randomUUID() },
          signal,
        );
        cursorRef.current = null;
        setWatchNonce((n) => n + 1);
        return true;
      } catch (error) {
        if (signal?.aborted) return false;
        const classified = classifyControlFailure(error);
        setState((prev) =>
          applyConnectionFailure(prev, {
            code: classified.code,
            message: classified.reason,
            retryable: classified.retryable,
          }),
        );
        addNotice(`Wake failed: ${classified.reason}`, 'error');
        return false;
      }
    },
    [transport, addNotice],
  );

  // Initial session metadata + transcript load.
  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        const row = await transport.getSession(abort.signal);
        if (!abort.signal.aborted) setState((prev) => applySessionRow(prev, row));
      } catch {
        /* watchNative reports authoritative connection state */
      }
      await refreshTranscript(abort.signal);
    })();
    return () => abort.abort();
  }, [transport, refreshTranscript]);

  // Primary `watchNative` subscription with non-retryable stop (zero reconnect storm on sleep/archive/block).
  useEffect(() => {
    if (watchNonce < 0) return;
    const abort = new AbortController();
    let attempt = 0;

    void (async () => {
      while (!abort.signal.aborted) {
        try {
          for await (const frame of transport.watchNative(
            cursorRef.current,
            abort.signal,
          )) {
            if (abort.signal.aborted) return;
            attempt = 0;
            enqueueFrame(frame);
          }
          if (abort.signal.aborted) return;
          // Clean EOF without error — retry gently.
          const delay =
            RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ??
            2_000;
          attempt += 1;
          await abortableSleep(delay, abort.signal);
        } catch (error) {
          if (abort.signal.aborted) return;
          const classified = classifyControlFailure(error);
          if (
            classified.code === 'SESSION_SLEEPING' &&
            config.autoWake &&
            !autoWokeRef.current
          ) {
            autoWokeRef.current = true;
            const woke = await triggerWake(abort.signal);
            if (woke) return; // watchNonce bump starts fresh effect
          }
          setState((prev) =>
            applyConnectionFailure(prev, {
              code: classified.code,
              message: classified.reason,
              retryable: classified.retryable,
            }),
          );
          if (!classified.retryable) return;
          const delay =
            RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ??
            5_000;
          attempt += 1;
          await abortableSleep(delay, abort.signal);
        }
      }
    })();

    return () => abort.abort();
  }, [transport, watchNonce, config.autoWake, enqueueFrame, triggerWake]);

  // Local `watchChatLog` subscription (instant echo of web client / peer messages).
  useEffect(() => {
    if (watchNonce < 0) return;
    const watchChat = transport.watchChatLog;
    if (watchChat === undefined) return;
    const abort = new AbortController();
    void (async () => {
      try {
        for await (const row of watchChat(abort.signal)) {
          if (abort.signal.aborted) return;
          setState((prev) => applyChatLogRow(prev, row));
        }
      } catch {
        /* best-effort live echo; canonical transcript.read catches up */
      }
    })();
    return () => abort.abort();
  }, [transport, watchNonce]);

  // Abort any in-flight `omittedPending` fallback fetch on unmount only; 60ms streaming flushes
  // must not cancel a slow `readNative`.
  useEffect(() => {
    return () => {
      pendingFetchRef.current?.abort.abort();
      pendingFetchRef.current = null;
    };
  }, []);

  // Fallback `readNative` when frame budget shed pending requests (`omittedPending > 0`).
  // Keyed by monotonic `pendingRefreshNonce` so transient failures reliably retry on the next frame
  // while in-flight fetches for the same transport are preserved across streaming ticks.
  useEffect(() => {
    if (state.pendingRefreshNonce === 0 || state.omittedPending <= 0) return;
    let slot = pendingFetchRef.current;
    if (slot === null || slot.transport !== transport || slot.abort.signal.aborted) {
      slot?.abort.abort();
      slot = { transport, abort: new AbortController(), inFlight: false };
      pendingFetchRef.current = slot;
    }
    if (slot.inFlight) return;
    const current = slot;
    current.inFlight = true;
    void (async () => {
      try {
        const full = await transport.readNative(cursorRef.current, current.abort.signal);
        if (!current.abort.signal.aborted)
          setState((prev) => applyNativeSnapshot(prev, full));
      } catch {
        /* next snapshot with omittedPending > 0 bumps pendingRefreshNonce and retries */
      } finally {
        current.inFlight = false;
      }
    })();
  }, [state.pendingRefreshNonce, state.omittedPending, transport]);

  // Debounced canonical `transcript.read` refresh on new turn / terminal / context reset.
  useEffect(() => {
    if (!state.needsTranscriptRefresh || !state.transcriptSupported) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void refreshTranscript(abort.signal);
    }, TRANSCRIPT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [state.needsTranscriptRefresh, state.transcriptSupported, refreshTranscript]);

  // Lazy native slash command catalog discovery when supported.
  useEffect(() => {
    if (commandsLoadedRef.current || !state.driverCapabilities?.commandCatalog) return;
    commandsLoadedRef.current = true;
    const abort = new AbortController();
    void (async () => {
      try {
        const list = await transport.listCommands(abort.signal);
        if (!abort.signal.aborted) setNativeCommands(list);
      } catch {
        commandsLoadedRef.current = false;
      }
    })();
    return () => abort.abort();
  }, [state.driverCapabilities?.commandCatalog, transport]);

  const sendMessage = useCallback(
    async (body: string) => {
      const trimmed = body.trim();
      if (trimmed.length === 0) return;
      setSending(true);
      let optimisticId: string | null = null;
      try {
        if (stateRef.current.connectionStatus === 'sleeping') {
          const woke = await triggerWake();
          if (!woke) return;
        }
        const messageId = randomUUID();
        optimisticId = messageId;
        setState((prev) =>
          applyOptimisticSend(prev, {
            messageId,
            body: trimmed,
            at: new Date().toISOString(),
          }),
        );
        const regGen = stateRef.current.registrationGeneration ?? undefined;
        await transport.sendMessage({
          messageId,
          body: trimmed,
          defer: true,
          ...(regGen !== undefined ? { registrationGeneration: regGen } : {}),
        });
      } catch (error) {
        if (optimisticId !== null) {
          const failedId = optimisticId;
          setState((prev) => removeOptimisticSend(prev, failedId));
        }
        const classified = classifyControlFailure(error);
        addNotice(`Send failed: ${classified.reason}`, 'error');
      } finally {
        setSending(false);
      }
    },
    [transport, triggerWake, addNotice],
  );

  const respondPending = useCallback(
    async (
      item: NativePendingItem,
      payload: {
        readonly decision?: NativeApprovalDecision | null;
        readonly answers?: Record<string, string[]> | null;
      },
    ) => {
      const generation = stateRef.current.generation;
      if (generation === null) {
        addNotice('Cannot respond: runtime generation is unavailable.', 'error');
        return;
      }
      try {
        await transport.respondPending({
          target: transport.target,
          operationId: randomUUID(),
          generation,
          requestId: item.requestId,
          kind: item.kind,
          decision: payload.decision ?? null,
          answers: payload.answers ?? null,
        });
      } catch (error) {
        const classified = classifyControlFailure(error);
        addNotice(`Response failed: ${classified.reason}`, 'error');
      }
    },
    [transport, addNotice],
  );

  const interruptTurn = useCallback(async () => {
    const { generation, turn } = stateRef.current;
    if (generation === null || turn === null) {
      addNotice('No active turn to interrupt.', 'warn');
      return;
    }
    try {
      await transport.interruptTurn({ generation, turnId: turn.id });
      addNotice('Interrupt requested.');
    } catch (error) {
      const classified = classifyControlFailure(error);
      addNotice(`Interrupt failed: ${classified.reason}`, 'error');
    }
  }, [transport, addNotice]);

  // Strict invariant: zero intervals when idle/sleeping/waiting -> ~0% idle CPU.
  const isBusy =
    state.sessionState === 'working' ||
    state.sessionState === 'compacting' ||
    state.connectionStatus === 'connecting' ||
    state.connectionStatus === 'waking' ||
    sending ||
    compacting;
  const spin = useSpinner(isBusy);

  return {
    state,
    spin,
    isBusy,
    sending,
    compacting,
    nativeCommands,
    sendMessage,
    respondPending,
    interruptTurn,
    wakeSession: async () => {
      await triggerWake();
    },
    reconnect,
    older,
    addNotice,
    setDetail: (detail) => setState((prev) => applyViewPrefs(prev, { detail })),
    setShowReasoning: (showReasoning) =>
      setState((prev) => applyViewPrefs(prev, { showReasoning })),
    togglePlan: () =>
      setState((prev) => applyViewPrefs(prev, { showPlan: !prev.showPlan })),
    setCompacting,
    onSelectionUpdated: (selection) =>
      setState((prev) => applySelectionUpdate(prev, selection)),
    onPermissionUpdated: (mode) => setState((prev) => applyPermissionUpdate(prev, mode)),
    onChatUpdated: (enabled) => setState((prev) => applyChatEnabledUpdate(prev, enabled)),
    onSlept: () =>
      setState((prev) =>
        applyConnectionFailure(prev, {
          code: 'SESSION_SLEEPING',
          message: 'The session is sleeping; wake it first',
          retryable: false,
        }),
      ),
  };
}
