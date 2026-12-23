import { Box } from 'ink';
import { memo } from 'react';
import { vendorMark } from '../../../inventory/vendor.ts';
import { modelSelectionLabel } from '../../../runtime/selectionSchema.ts';
import { Txt } from '../../components/Txt.tsx';
import { clipWidth, fmtTokens, sanitize } from '../../format.ts';
import type { NativeClientState } from '../types.ts';

export const STATUS_BAR_ROWS = 2;

function stateDisplay(
  state: NativeClientState,
  spin: string,
  isBusy: boolean,
): { readonly label: string; readonly color: string } {
  if (state.connectionStatus === 'sleeping') return { label: 'sleeping', color: 'blue' };
  if (state.connectionStatus === 'waking')
    return { label: `${spin} waking`, color: 'yellow' };
  if (state.connectionStatus === 'archived') return { label: 'archived', color: 'gray' };
  if (state.connectionStatus === 'blocked') return { label: 'blocked', color: 'red' };
  if (state.connectionStatus === 'error') return { label: 'error', color: 'red' };
  if (state.connectionStatus === 'reconnecting')
    return { label: 'reconnecting', color: 'yellow' };
  if (state.connectionStatus === 'connecting')
    return { label: `${spin} connecting`, color: 'yellow' };
  switch (state.sessionState) {
    case 'working':
      return { label: `${spin} working`, color: 'yellow' };
    case 'compacting':
      return { label: `${spin} compacting`, color: 'cyan' };
    case 'waiting-approval':
      return { label: 'waiting-approval', color: 'magenta' };
    case 'waiting-input':
      return { label: 'waiting-input', color: 'magenta' };
    case 'idle':
      return {
        label: isBusy ? `${spin} working` : 'idle',
        color: isBusy ? 'yellow' : 'green',
      };
    default:
      return { label: state.sessionState, color: 'gray' };
  }
}

function modelAndEffort(state: NativeClientState): {
  readonly modelId: string | null;
  readonly label: string;
  readonly effort: string | null;
} {
  const opts = state.selection?.options ?? state.nativeSelection?.options ?? null;
  const sel = opts?.model ?? state.nativeSelection?.model ?? null;
  const modelId = sel !== null ? modelSelectionLabel(sel) : null;
  let effort: string | null = null;
  if (opts !== null) {
    if ('effort' in opts && opts.effort !== undefined) effort = opts.effort;
    else if (opts.runtime === 'opencode' && opts.variant !== undefined)
      effort = opts.variant;
  }
  return { modelId, label: modelId ?? 'model:—', effort };
}

function formatContextUsage(state: NativeClientState): string | null {
  const ctx = state.contextUsage;
  if (ctx === null) return null;
  const pct = Math.round(ctx.percent);
  return `${fmtTokens(ctx.usedTokens)}/${fmtTokens(ctx.limitTokens)} (${pct}%)`;
}

interface StatusBarProps {
  readonly state: NativeClientState;
  readonly width: number;
  readonly spin: string;
  readonly isBusy: boolean;
}

function StatusBarImpl({ state, width, spin, isBusy }: StatusBarProps) {
  const safeW = Math.max(20, width);
  const st = stateDisplay(state, spin, isBusy);
  const { modelId, label: modelLabel, effort } = modelAndEffort(state);
  const mark = vendorMark(modelId);
  const ctxText = formatContextUsage(state);
  const chatText =
    state.chatEnabled === null ? null : state.chatEnabled ? 'chat on' : 'chat off';

  const titleParts = [
    state.target.session,
    state.target.agent,
    ...(state.isRemote ? [`remote:${state.target.machine}`] : []),
  ];
  const line1Left = titleParts.join(' · ');

  const metaParts: string[] = [
    effort !== null ? `${modelLabel} (${effort})` : modelLabel,
    ...(state.permissionMode !== null ? [`mode:${state.permissionMode}`] : []),
    ...(ctxText !== null ? [`ctx ${ctxText}`] : []),
    ...(chatText !== null ? [chatText] : []),
  ];
  const line2 = clipWidth(
    sanitize(metaParts.join(' · ')),
    Math.max(10, safeW - (mark ? 2 : 0)),
  );

  return (
    <Box flexDirection='column' width={safeW}>
      <Box justifyContent='space-between' width={safeW}>
        <Txt bold color='cyan'>
          {clipWidth(sanitize(line1Left), Math.max(10, safeW - 22))}
        </Txt>
        <Txt bold color={st.color}>
          {st.label}
        </Txt>
      </Box>
      <Box width={safeW}>
        {mark !== null && <Txt color={mark.color}>{`${mark.glyph} `}</Txt>}
        <Txt dim>{line2}</Txt>
      </Box>
    </Box>
  );
}

export const StatusBar = memo(StatusBarImpl);
