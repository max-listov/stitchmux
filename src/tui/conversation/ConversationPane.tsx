import { Box } from 'ink';
import { LineView } from '../components/LineView.tsx';
import { Scrollbar } from '../components/Scrollbar.tsx';
import { seg, TONE } from '../segments.ts';
import { spun } from './rows.ts';
import { type ConversationView, SCROLLBAR_COLS } from './useConversationView.ts';

/** A conversation in exactly `view.height` rows, the same on every screen that shows one. */
export function ConversationPane({
  view,
  width,
  spin,
  color,
  empty,
}: {
  view: ConversationView;
  width: number;
  spin: string;
  /** Of the scrollbar. */
  color: string;
  /** What stands in place of a conversation with nothing in it. */
  empty: string;
}) {
  const { rows, height, bar } = view;
  return (
    <Box width={width} height={height} flexShrink={0} overflow='hidden'>
      <Box
        flexDirection='column'
        width={width - SCROLLBAR_COLS}
        height={height}
        flexShrink={0}
      >
        {rows.length === 0 && height > 0 ? (
          <LineView line={[seg(empty, TONE.muted)]} />
        ) : null}
        {rows.map((row) => (
          <LineView key={row.key} line={spun(row, spin)} />
        ))}
      </Box>
      <Scrollbar
        total={bar.total}
        visible={height}
        offset={bar.top}
        height={height}
        color={color}
      />
    </Box>
  );
}
