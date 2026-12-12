import { Box, useInput, usePaste, useWindowSize } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { executeSlashCommand } from './commands.ts';
import { ComposerBox, composerRowCount } from './components/ComposerBox.tsx';
import { Panels, panelsRowCount } from './components/Panels.tsx';
import {
  applyPendingKey,
  createPendingPromptDraft,
  isPendingAcceptingText,
  PendingPrompt,
  type PendingPromptDraft,
  pasteIntoPendingDraft,
  pendingPromptRowCount,
} from './components/PendingPrompt.tsx';
import { SleepBanner, sleepBannerRowCount } from './components/SleepBanner.tsx';
import { STATUS_BAR_ROWS, StatusBar } from './components/StatusBar.tsx';
import { TimelineItem } from './components/TimelineItem.tsx';
import {
  applyComposerInput,
  clearComposerDraft,
  createComposerState,
  insertComposerText,
  parseSlashInput,
} from './composer.ts';
import { useNativeSession } from './hooks/useNativeSession.ts';
import { MAX_VISIBLE_CHOICES } from './pendingDraft.ts';
import { buildHistoryTimeline, buildLiveTimelineEntries, windowTimelineLines } from './timeline.ts';
import type { NativeClientTransport, TerminalClientConfig } from './types.ts';

const CTRL_C_CONFIRM_MS = 2_500;

export interface NativeClientAppProps {
  readonly transport: NativeClientTransport;
  readonly config: TerminalClientConfig;
  readonly onDetach: () => void;
  /** Optional layout overrides used by deterministic rendering tests. */
  readonly columns?: number;
  readonly rows?: number;
}

export function NativeClientApp({
  transport,
  config,
  onDetach,
  columns: columnsOverride,
  rows: rowsOverride,
}: NativeClientAppProps) {
  const windowSize = useWindowSize();
  const width = Math.max(24, columnsOverride ?? windowSize.columns ?? 80);
  const height = Math.max(10, rowsOverride ?? windowSize.rows ?? 24);

  const session = useNativeSession(transport, config);
  const { state, spin, isBusy } = session;

  const [composer, setComposer] = useState(() => createComposerState());
  const [scrollOffset, setScrollOffset] = useState(0);
  const [ctrlCConfirm, setCtrlCConfirm] = useState(false);
  const ctrlCTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activePending = state.pending[0];
  const [pendingDraft, setPendingDraft] = useState<PendingPromptDraft | null>(() =>
    activePending !== undefined ? createPendingPromptDraft(activePending) : null,
  );

  // Sync pending draft cleanly when the front-of-queue pending request changes.
  useEffect(() => {
    if (activePending === undefined) {
      setPendingDraft(null);
      return;
    }
    setPendingDraft((prev) =>
      prev !== null && prev.requestId === activePending.requestId
        ? prev
        : createPendingPromptDraft(activePending),
    );
  }, [activePending]);

  useEffect(() => {
    return () => {
      if (ctrlCTimerRef.current !== null) {
        clearTimeout(ctrlCTimerRef.current);
        ctrlCTimerRef.current = null;
      }
    };
  }, []);

  const clearCtrlCConfirm = useCallback(() => {
    setCtrlCConfirm(false);
    if (ctrlCTimerRef.current !== null) {
      clearTimeout(ctrlCTimerRef.current);
      ctrlCTimerRef.current = null;
    }
  }, []);

  const historyTimeline = useMemo(
    () => buildHistoryTimeline(state.transcriptMessages, state.showReasoning),
    [state.transcriptMessages, state.showReasoning],
  );
  const timelineEntries = useMemo(() => {
    const live = buildLiveTimelineEntries(
      {
        optimisticMessages: state.optimisticMessages,
        liveItemOrder: state.liveItemOrder,
        liveItems: state.liveItems,
        notices: state.notices,
        showReasoning: state.showReasoning,
      },
      historyTimeline.seenMsgIds,
      historyTimeline.seenToolIds,
    );
    return live.length === 0 ? historyTimeline.entries : [...historyTimeline.entries, ...live];
  }, [
    historyTimeline,
    state.optimisticMessages,
    state.liveItemOrder,
    state.liveItems,
    state.notices,
    state.showReasoning,
  ]);

  const composerDisabled =
    activePending !== undefined ||
    state.connectionStatus === 'archived' ||
    state.connectionStatus === 'blocked';
  const composerDisabledHint =
    activePending !== undefined
      ? 'Answer pending prompt above · Ctrl+D detach'
      : state.connectionStatus === 'archived'
        ? 'Session archived · Ctrl+D detach'
        : state.connectionStatus === 'blocked'
          ? 'Session blocked · Ctrl+D detach'
          : undefined;

  // Allocate vertical rows strictly within `height` so small terminals never overflow.
  let remainingRows = Math.max(0, height - STATUS_BAR_ROWS);
  const maxComposerLines = composerDisabled ? 1 : Math.max(1, Math.min(5, remainingRows - 4));
  const compRows = Math.min(
    composerRowCount(composer, width, composerDisabled, maxComposerLines),
    remainingRows,
  );
  remainingRows = Math.max(0, remainingRows - compRows);

  const pendingMaxChoices =
    activePending !== undefined && pendingDraft !== null
      ? Math.max(1, Math.min(MAX_VISIBLE_CHOICES, remainingRows - 6))
      : MAX_VISIBLE_CHOICES;
  const rawPendingRows = pendingPromptRowCount(activePending, pendingDraft, pendingMaxChoices);
  const pendingRows = Math.min(rawPendingRows, remainingRows);
  remainingRows = Math.max(0, remainingRows - pendingRows);

  const rawBannerRows = sleepBannerRowCount(state.connectionStatus);
  const showBanner = rawBannerRows > 0 && remainingRows >= rawBannerRows;
  const bannerRows = showBanner ? rawBannerRows : 0;
  remainingRows = Math.max(0, remainingRows - bannerRows);

  const panelBudget = Math.max(0, remainingRows - Math.min(remainingRows, 2));
  const panelRows = panelsRowCount(state.plan, state.subagents, state.showPlan, panelBudget);
  const availableTimelineRows = Math.max(0, remainingRows - panelRows);

  const timelineWindow = useMemo(
    () =>
      windowTimelineLines(
        timelineEntries,
        width,
        availableTimelineRows,
        scrollOffset,
        state.detail,
      ),
    [timelineEntries, width, availableTimelineRows, scrollOffset, state.detail],
  );

  // Refs keep paste/input handlers reading fresh state without re-subscribing listeners.
  const activePendingRef = useRef(activePending);
  activePendingRef.current = activePending;
  const pendingDraftRef = useRef(pendingDraft);
  pendingDraftRef.current = pendingDraft;
  const availableRowsRef = useRef(availableTimelineRows);
  availableRowsRef.current = availableTimelineRows;
  const maxScrollRef = useRef(Math.max(0, timelineWindow.totalLines - availableTimelineRows));
  maxScrollRef.current = Math.max(0, timelineWindow.totalLines - availableTimelineRows);

  // Single top-level paste handler: routes cleanly to active PendingPrompt text field or Composer.
  usePaste((pasted) => {
    const pending = activePendingRef.current;
    const draft = pendingDraftRef.current;
    if (pending !== undefined && draft !== null && isPendingAcceptingText(pending, draft)) {
      setPendingDraft(pasteIntoPendingDraft(pending, draft, pasted));
      return;
    }
    if (composerDisabled) return;
    clearCtrlCConfirm();
    setComposer((prev) => insertComposerText(prev, pasted));
  });

  const handleSubmitText = useCallback(
    (submitted: string) => {
      const slash = parseSlashInput(submitted);
      if (slash !== null) {
        void executeSlashCommand(slash, {
          transport,
          state,
          nativeCommands: session.nativeCommands,
          actions: {
            detach: onDetach,
            addNotice: session.addNotice,
            setDetail: session.setDetail,
            setShowReasoning: session.setShowReasoning,
            togglePlan: session.togglePlan,
            onWakeRequested: session.reconnect,
            onSlept: session.onSlept,
            onSelectionUpdated: session.onSelectionUpdated,
            onPermissionUpdated: session.onPermissionUpdated,
            onChatUpdated: session.onChatUpdated,
            setCompacting: session.setCompacting,
          },
        });
        return;
      }
      setScrollOffset(0);
      void session.sendMessage(submitted);
    },
    [transport, state, session, onDetach],
  );

  useInput((input, key) => {
    // Ctrl+D always detaches cleanly without stopping the managed session.
    if (key.ctrl && input.toLowerCase() === 'd') {
      clearCtrlCConfirm();
      onDetach();
      return;
    }

    // Ctrl+C semantics: interrupt active turn -> clear draft -> double-press detach.
    if (key.ctrl && input.toLowerCase() === 'c') {
      if (
        (state.sessionState === 'working' || state.sessionState === 'compacting') &&
        state.turn !== null &&
        state.generation !== null
      ) {
        clearCtrlCConfirm();
        void session.interruptTurn();
        return;
      }
      if (composer.text.length > 0) {
        clearCtrlCConfirm();
        setComposer((prev) => clearComposerDraft(prev));
        return;
      }
      if (ctrlCConfirm) {
        clearCtrlCConfirm();
        onDetach();
        return;
      }
      setCtrlCConfirm(true);
      if (ctrlCTimerRef.current !== null) clearTimeout(ctrlCTimerRef.current);
      ctrlCTimerRef.current = setTimeout(() => {
        ctrlCTimerRef.current = null;
        setCtrlCConfirm(false);
      }, CTRL_C_CONFIRM_MS);
      return;
    }

    clearCtrlCConfirm();

    // Timeline scrolling
    if (key.pageUp) {
      const step = Math.max(1, Math.floor(availableRowsRef.current / 2));
      setScrollOffset((prev) => Math.min(maxScrollRef.current, prev + step));
      return;
    }
    if (key.pageDown) {
      const step = Math.max(1, Math.floor(availableRowsRef.current / 2));
      setScrollOffset((prev) => Math.max(0, prev - step));
      return;
    }

    // Pending approval/input prompt takes priority over composer
    if (activePending !== undefined && pendingDraft !== null) {
      const outcome = applyPendingKey(activePending, pendingDraft, input, key);
      if (outcome === null) return;
      if (outcome.kind === 'update') {
        setPendingDraft(outcome.draft);
        return;
      }
      if (outcome.kind === 'submit-approval') {
        void session.respondPending(activePending, { decision: outcome.decision });
        return;
      }
      void session.respondPending(activePending, { answers: outcome.answers });
      return;
    }

    // Sleep / error banner single-key shortcuts when composer is empty
    if (composer.text.length === 0 && !key.ctrl && !key.meta) {
      if (state.connectionStatus === 'sleeping' && input.toLowerCase() === 'w') {
        void session.wakeSession();
        return;
      }
      if (state.connectionStatus === 'error' && input.toLowerCase() === 'r') {
        session.reconnect();
        return;
      }
    }

    if (composerDisabled) return;

    const outcome = applyComposerInput(composer, input, key);
    if (outcome.handled) {
      setComposer(outcome.next);
      if (outcome.submitted !== null) handleSubmitText(outcome.submitted);
    }
  });

  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <StatusBar state={state} width={width} spin={spin} isBusy={isBusy} />
      <Panels
        plan={state.plan}
        subagents={state.subagents}
        showPlan={state.showPlan}
        width={width}
        spin={spin}
        maxRows={panelBudget}
      />
      <Box
        flexDirection="column"
        flexGrow={1}
        height={availableTimelineRows}
        width={width}
        overflow="hidden"
      >
        {timelineWindow.lines.map((line) => (
          <TimelineItem key={line.key} line={line} width={width} spin={spin} />
        ))}
      </Box>
      {showBanner && (
        <SleepBanner
          status={state.connectionStatus}
          failure={state.failure}
          width={width}
          spin={spin}
        />
      )}
      {activePending !== undefined && pendingDraft !== null && pendingRows > 0 && (
        <PendingPrompt
          item={activePending}
          draft={pendingDraft}
          queueTotal={state.pending.length}
          omittedPending={state.omittedPending}
          width={width}
          maxChoices={pendingMaxChoices}
        />
      )}
      <ComposerBox
        state={composer}
        width={width}
        disabled={composerDisabled}
        disabledHint={composerDisabledHint}
        maxLines={maxComposerLines}
        isWorking={state.sessionState === 'working' || state.sessionState === 'compacting'}
        isSleeping={state.connectionStatus === 'sleeping'}
        ctrlCConfirm={ctrlCConfirm}
        canScrollUp={timelineWindow.canScrollUp}
        canScrollDown={timelineWindow.canScrollDown}
      />
    </Box>
  );
}
