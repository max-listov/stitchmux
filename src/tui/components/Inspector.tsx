import { Box, Text } from 'ink';
import { useMemo } from 'react';
import { ConversationPane } from '../conversation/ConversationPane.tsx';
import type { ConversationView } from '../conversation/useConversationView.ts';
import { groupDetails, sessionDetails } from '../dashboard/details.ts';
import type { TreeRow } from '../dashboard/tree.ts';
import { type Line, seg, TONE } from '../segments.ts';
import { LineView } from './LineView.tsx';

/** Below this the conversation says nothing: a message alone takes three rows. */
const MIN_CONVERSATION_ROWS = 4;

export interface InspectorLayout {
  readonly cols: number;
  readonly details: readonly Line[];
  /** Rows left for the conversation under the details; 0 when there is none to show. */
  readonly conversation: number;
}

function inspectorLayout(
  row: TreeRow | null,
  width: number,
  height: number,
  now: number,
): InspectorLayout {
  const cols = Math.max(8, width - 4);
  const rows = Math.max(1, height - 2);
  const details = (
    row === null
      ? [[seg('nothing selected', TONE.muted)]]
      : row.kind === 'group'
        ? groupDetails(row.group, cols, now)
        : sessionDetails(row.item, cols, now)
  ).slice(0, rows);
  const left = rows - details.length - 1;
  const conversation =
    row?.kind === 'session' && left >= MIN_CONVERSATION_ROWS ? left : 0;
  return { cols, details, conversation };
}

/** Where things are inside an inspector of this size, laid out once for all the frames of a minute:
 *  the only thing it says of time is when a limit resets. */
export function useInspectorLayout(
  row: TreeRow | null,
  width: number,
  height: number,
): InspectorLayout {
  const minute = Math.floor(Date.now() / 60_000);
  return useMemo(
    () => inspectorLayout(row, width, height, minute * 60_000),
    [row, width, height, minute],
  );
}

/** Everything about the row under the cursor, and the conversation of the session it names. */
export function Inspector({
  layout,
  view,
  empty,
  width,
  height,
  spin,
  focused,
}: {
  layout: InspectorLayout;
  view: ConversationView;
  /** What stands in place of a conversation with nothing in it. */
  empty: string;
  width: number;
  height: number;
  spin: string;
  focused: boolean;
}) {
  const { cols, details, conversation } = layout;
  const title = view.below > 0 ? `─ conversation ↓${view.below} ` : '─ conversation ';
  return (
    <Box
      flexDirection='column'
      width={width}
      height={height}
      flexShrink={0}
      borderStyle='round'
      borderColor={focused ? TONE.accent : TONE.border}
      paddingX={1}
      overflow='hidden'
    >
      {details.map((line, index) => (
        <LineView key={index} line={line} />
      ))}
      {conversation > 0 ? (
        <>
          <Text color={TONE.border}>{title.padEnd(cols, '─')}</Text>
          <ConversationPane
            view={view}
            width={cols}
            spin={spin}
            color={focused ? TONE.accent : TONE.muted}
            empty={empty}
          />
        </>
      ) : null}
    </Box>
  );
}
