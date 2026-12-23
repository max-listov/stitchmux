import { Box } from 'ink';
import { memo } from 'react';
import { Txt } from '../../components/Txt.tsx';
import { clipWidth, sanitize } from '../../format.ts';
import type { NativeConnectionStatus, NativeFailureInfo } from '../types.ts';

export function sleepBannerRowCount(status: NativeConnectionStatus): number {
  if (
    status === 'sleeping' ||
    status === 'waking' ||
    status === 'archived' ||
    status === 'blocked' ||
    status === 'error'
  ) {
    return 4;
  }
  return 0;
}

interface SleepBannerProps {
  readonly status: NativeConnectionStatus;
  readonly failure: NativeFailureInfo | null;
  readonly width: number;
  readonly spin: string;
}

function SleepBannerImpl({ status, failure, width, spin }: SleepBannerProps) {
  if (sleepBannerRowCount(status) === 0) return null;
  const safeW = Math.max(24, width);
  const innerW = Math.max(16, safeW - 4);

  if (status === 'sleeping') {
    return (
      <Box
        flexDirection='column'
        width={safeW}
        borderStyle='round'
        borderColor='blue'
        paddingX={1}
      >
        <Txt bold color='blue'>
          {clipWidth('Session is sleeping (idle, not reconnecting)', innerW)}
        </Txt>
        <Txt dim>
          {clipWidth(
            '[w] Wake now · Type a message to wake & send · [Ctrl+D] Detach',
            innerW,
          )}
        </Txt>
      </Box>
    );
  }

  if (status === 'waking') {
    return (
      <Box
        flexDirection='column'
        width={safeW}
        borderStyle='round'
        borderColor='yellow'
        paddingX={1}
      >
        <Txt bold color='yellow'>
          {clipWidth(`${spin} Waking session…`, innerW)}
        </Txt>
        <Txt dim>
          {clipWidth(
            'Waiting for native runtime to come online · [Ctrl+D] Detach',
            innerW,
          )}
        </Txt>
      </Box>
    );
  }

  const title =
    status === 'archived'
      ? 'Session is archived'
      : status === 'blocked'
        ? 'Session is blocked until repaired'
        : `Stream stopped (${failure?.code ?? 'error'})`;
  const detail = failure?.message ?? 'Reconnect paused.';
  const actions = status === 'error' ? '[r] Retry · [Ctrl+D] Detach' : '[Ctrl+D] Detach';

  return (
    <Box
      flexDirection='column'
      width={safeW}
      borderStyle='round'
      borderColor='red'
      paddingX={1}
    >
      <Txt bold color='red'>
        {clipWidth(sanitize(title), innerW)}
      </Txt>
      <Txt dim>{clipWidth(`${sanitize(detail)} · ${actions}`, innerW)}</Txt>
    </Box>
  );
}

export const SleepBanner = memo(SleepBannerImpl);
