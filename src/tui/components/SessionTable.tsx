import { Box, Text } from 'ink';
import { memo, type ReactNode } from 'react';
import {
  type Column,
  rowLine,
  ruleText,
  tableWidth,
  titleLine,
} from '../dashboard/columns.ts';
import type { Grouping, TreeRow } from '../dashboard/tree.ts';
import { thumbRange } from '../dashboard/window.ts';
import { TONE } from '../segments.ts';
import { LineView } from './LineView.tsx';

interface Frame {
  readonly width: number;
  readonly border: string;
  /** The right rule, which is also the scrollbar and the handle that resizes the table. */
  readonly right: string;
  readonly heavy: boolean;
}

function Framed({
  width,
  border,
  right,
  heavy,
  children,
}: Frame & { children: ReactNode }) {
  return (
    <Box height={1} flexShrink={0}>
      <Text color={border}>│</Text>
      <Box width={width - 2} flexShrink={0}>
        {children}
      </Box>
      <Text color={right}>{heavy ? '┃' : '│'}</Text>
    </Box>
  );
}

/** A row drawn again only when something it shows has changed: laying out its cells is most of what
 *  a frame costs, and a spinner turns one row in ten. */
const Row = memo(function Row({
  row,
  columns,
  grouping,
  selected,
  spin,
  minute,
  ...frame
}: Frame & {
  row: TreeRow;
  columns: readonly Column[];
  grouping: Grouping;
  selected: boolean;
  /** The spinner's frame on a row that turns one, null on the others. */
  spin: string | null;
  minute: number;
}) {
  const now = minute * 60_000;
  return (
    <Framed {...frame}>
      <LineView
        line={rowLine(row, { columns, grouping, selected, spin: spin ?? '', now })}
        background={selected ? TONE.selected : undefined}
      />
    </Framed>
  );
});

/** The table: `capacity` rows of it, whatever the list holds. The right rule is the scrollbar. */
export function SessionTable({
  rows,
  top,
  capacity,
  cursor,
  columns,
  grouping,
  spin,
  now,
  focused,
  dividerActive,
  empty,
}: {
  rows: readonly TreeRow[];
  top: number;
  capacity: number;
  cursor: number;
  columns: readonly Column[];
  grouping: Grouping;
  spin: string;
  now: number;
  focused: boolean;
  dividerActive: boolean;
  /** What to say instead of rows, when there are none. */
  empty: string;
}) {
  const width = tableWidth(columns);
  const border = focused ? TONE.accent : TONE.border;
  const right = dividerActive ? TONE.accent : border;
  const thumb = thumbRange(top, rows.length, capacity);
  const frame = (inThumb: boolean): Frame => ({
    width,
    border,
    right: inThumb ? TONE.accent : right,
    heavy: inThumb || dividerActive,
  });
  // What a row says of time — when a limit resets — it says in minutes.
  const minute = Math.floor(now / 60_000);
  const body = Array.from({ length: capacity }, (_, offset) => {
    const row = rows[top + offset];
    const around = frame(thumb !== null && offset >= thumb.from && offset < thumb.to);
    if (row === undefined) {
      const text = rows.length === 0 && offset === 0 ? ` ${empty}` : ' ';
      return (
        <Framed key={`blank-${offset}`} {...around}>
          <Text color={TONE.muted}>{text}</Text>
        </Framed>
      );
    }
    return (
      <Row
        key={row.key}
        {...{ row, columns, grouping, minute }}
        selected={top + offset === cursor}
        spin={row.kind === 'session' && row.item.status.active ? spin : null}
        {...around}
      />
    );
  });
  // The column rules run to the bottom border only when a session row is what stands on it.
  const reaches = rows[top + capacity - 1]?.kind === 'session';
  return (
    <Box flexDirection='column' width={width} flexShrink={0}>
      <Text color={border}>{ruleText(columns, '╭', '┬', '╮')}</Text>
      <Framed {...frame(false)}>
        <LineView line={titleLine(columns)} />
      </Framed>
      <Text color={border}>
        {ruleText(columns, '├', rows.length === 0 ? '┴' : '┼', '┤')}
      </Text>
      {body}
      <Text color={border}>{ruleText(columns, '╰', reaches ? '┴' : '─', '╯')}</Text>
    </Box>
  );
}
