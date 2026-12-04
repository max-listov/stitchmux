import { Box } from 'ink';
import { memo } from 'react';
import { Txt } from '../../components/Txt.tsx';
import { clipWidth } from '../../format.ts';
import { type ComposerState, composerVisualWindow } from '../composer.ts';

const MAX_COMPOSER_LINES = 5;

export function composerRowCount(
  state: ComposerState,
  width: number,
  disabled: boolean,
  maxLines = MAX_COMPOSER_LINES,
): number {
  if (disabled) return 1;
  const cap = Math.max(1, Math.min(MAX_COMPOSER_LINES, maxLines));
  const win = composerVisualWindow(state, Math.max(8, width - 6), cap);
  // border top + visible lines + border bottom + hint row
  return win.lines.length + 3;
}

export interface ComposerBoxProps {
  readonly state: ComposerState;
  readonly width: number;
  readonly disabled: boolean;
  readonly disabledHint?: string | undefined;
  readonly maxLines?: number | undefined;
  readonly isWorking: boolean;
  readonly isSleeping: boolean;
  readonly ctrlCConfirm: boolean;
  readonly canScrollUp: boolean;
  readonly canScrollDown: boolean;
}

function ComposerBoxImpl({
  state,
  width,
  disabled,
  disabledHint,
  maxLines = MAX_COMPOSER_LINES,
  isWorking,
  isSleeping,
  ctrlCConfirm,
  canScrollUp,
  canScrollDown,
}: ComposerBoxProps) {
  const safeW = Math.max(20, width);
  const innerW = Math.max(8, safeW - 6);

  if (disabled) {
    const label = disabledHint ?? 'Answer pending prompt above · Ctrl+D detach';
    return (
      <Box height={1} width={safeW}>
        <Txt dim>{clipWidth(label, safeW)}</Txt>
      </Box>
    );
  }

  const cap = Math.max(1, Math.min(MAX_COMPOSER_LINES, maxLines));
  const win = composerVisualWindow(state, innerW, cap);
  const isEmpty = state.text.length === 0;
  const scrollHint =
    canScrollUp || canScrollDown ? ` · PgUp/PgDn scroll${canScrollDown ? ' (scrolled)' : ''}` : '';
  const hint = ctrlCConfirm
    ? 'Press Ctrl+C again (or Ctrl+D) to detach'
    : isSleeping
      ? `Type a message to wake & send · w wake · Ctrl+D detach${scrollHint}`
      : isWorking
        ? `Enter queue · Shift+Enter/Ctrl+J newline · Ctrl+C interrupt · Ctrl+D detach${scrollHint}`
        : `Enter send · Shift+Enter/Ctrl+J newline · /help · Ctrl+D detach${scrollHint}`;

  return (
    <Box flexDirection="column" width={safeW}>
      <Box
        flexDirection="column"
        width={safeW}
        borderStyle="round"
        borderColor={isWorking ? 'yellow' : isSleeping ? 'blue' : 'cyan'}
        paddingX={1}
      >
        {isEmpty ? (
          <Box height={1}>
            <Txt color="cyan" bold>
              {'> '}
            </Txt>
            <Txt dim>
              {clipWidth(
                isSleeping ? 'Type to wake & send, or press w to wake…' : 'Message or /command…',
                innerW,
              )}
            </Txt>
          </Box>
        ) : (
          win.lines.map((line, idx) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Composer visual rows are positional slices of the draft buffer.
            <Box key={idx} height={1}>
              <Txt color="cyan" bold>
                {idx === 0 ? '> ' : '  '}
              </Txt>
              <Txt>{clipWidth(line, innerW)}</Txt>
            </Box>
          ))
        )}
      </Box>
      <Box height={1} width={safeW}>
        <Txt color={ctrlCConfirm ? 'yellow' : undefined} dim={!ctrlCConfirm}>
          {clipWidth(hint, safeW)}
        </Txt>
      </Box>
    </Box>
  );
}

export const ComposerBox = memo(ComposerBoxImpl);
