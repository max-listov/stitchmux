import { Box, Text } from 'ink';
import { isConversationActivity } from '../../agent/transcript/activity.ts';
import type { ExternalSession } from '../../types.ts';
import { IS_DEV } from '../../util/env.ts';
import { VERSION } from '../../util/version.ts';
import { Inspector, type InspectorLayout } from '../components/Inspector.tsx';
import { LineView } from '../components/LineView.tsx';
import { SessionTable } from '../components/SessionTable.tsx';
import type { ConversationView } from '../conversation/useConversationView.ts';
import { BRAND, countsLine, tabsLine } from '../dashboard/header.ts';
import {
  helpLines,
  hintsLine,
  type Mode,
  type Notice,
  noticeLine,
} from '../dashboard/prompt.ts';
import type { ScreenLayout } from '../dashboard/screen.ts';
import type { TreeRow } from '../dashboard/tree.ts';
import type { FleetLoad } from '../fleet.ts';
import { emptyListText } from '../fleet.ts';
import { dispWidth, sanitize } from '../format.ts';
import type { SessionList } from '../hooks/useSessionList.ts';
import { clipLine, type Line, seg, TONE } from '../segments.ts';

/** The last thing said in the selected session: the line above the keys, while nothing else needs it. */
function lastWords(row: TreeRow | null, width: number): Line {
  if (row?.kind !== 'session') return [];
  const message = row.item.row.lastMessage;
  if (message === null || !isConversationActivity(message)) return [];
  const text = sanitize(message.text ?? message.title ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return [];
  return clipLine(
    [seg(message.role === 'user' ? ' › ' : ' ● ', TONE.border), seg(text, TONE.muted)],
    width,
  );
}

/** The whole screen: two lines of heading, the table with the inspector beside it, and the keys. */
export function DashboardView({
  cols,
  height,
  host,
  external,
  list,
  query,
  capacity,
  layout,
  pane,
  load,
  mode,
  prompt,
  notice,
  adopt,
  canMessage,
  inspecting,
  dividerActive,
  conversation,
  noMessages,
  spin,
}: {
  cols: number;
  /** Rows between the heading and the footer. */
  height: number;
  host: string;
  /** Threads found outside stitchmux. */
  external: number;
  list: SessionList;
  query: string;
  capacity: number;
  layout: ScreenLayout;
  pane: InspectorLayout;
  load: FleetLoad;
  mode: Mode;
  prompt: readonly Line[];
  notice: Notice | null;
  adopt: ExternalSession | null;
  canMessage: boolean;
  inspecting: boolean;
  dividerActive: boolean;
  conversation: ConversationView;
  /** What stands in place of a conversation with nothing in it. */
  noMessages: string;
  spin: string;
}) {
  const now = Date.now();
  const { row, rows, top, cursor, grouping, matched, total, hiddenArchived } = list;
  const searching = query.trim() !== '';
  const hidden = hiddenArchived > 0 ? ` · ${hiddenArchived} archived, h shows them` : '';
  const empty = searching
    ? `nothing matches “${query.trim()}” — esc clears${hidden}`
    : `${emptyListText(load, 'n creates one')}${load.loaded ? hidden : ''}`;
  const footer: readonly Line[] =
    prompt.length > 0
      ? prompt.map((line) => clipLine(line, cols))
      : [notice === null ? lastWords(row, cols) : noticeLine(notice, spin, cols)];
  return (
    <Box flexDirection='column' width={cols}>
      <Box height={1} flexShrink={0}>
        <Text backgroundColor={TONE.accent} color='black' bold>
          {BRAND}
        </Text>
        <LineView
          line={tabsLine({
            grouping,
            host,
            version: VERSION,
            dev: IS_DEV,
            width: Math.max(1, cols - dispWidth(BRAND)),
          })}
        />
      </Box>
      <LineView
        line={countsLine({
          matched,
          total,
          external,
          hiddenArchived,
          query,
          load,
          spin,
          width: cols,
        })}
      />
      <Box height={height} flexShrink={0} overflow='hidden'>
        {mode.kind === 'help' ? (
          <Box
            flexDirection='column'
            width={cols}
            height={height}
            borderStyle='round'
            borderColor={TONE.accent}
            overflow='hidden'
          >
            {helpLines(cols - 2)
              .slice(0, Math.max(1, height - 2))
              .map((line, index) => (
                <LineView key={index} line={line} />
              ))}
          </Box>
        ) : (
          <>
            {layout.columns === null ? null : (
              <SessionTable
                rows={rows}
                top={top}
                capacity={capacity}
                cursor={cursor}
                columns={layout.columns}
                grouping={grouping}
                spin={spin}
                now={now}
                focused={!inspecting}
                dividerActive={dividerActive}
                empty={empty}
              />
            )}
            {layout.inspectorWidth === null ? null : (
              <Inspector
                layout={pane}
                view={conversation}
                empty={noMessages}
                width={layout.inspectorWidth}
                height={height}
                spin={spin}
                focused={inspecting}
              />
            )}
          </>
        )}
      </Box>
      {footer.map((line, index) => (
        <LineView key={index} line={line} />
      ))}
      <LineView
        line={hintsLine({ mode, row, adopt, canMessage, inspecting, searching }, cols)}
      />
    </Box>
  );
}
