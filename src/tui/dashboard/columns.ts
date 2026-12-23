import { HARNESS_MARKS } from '../../inventory/harness.ts';
import { VENDOR_CELL, vendorMark } from '../../inventory/vendor.ts';
import type { FleetItem } from '../fleet.ts';
import { clipWidth, dispWidth, sanitize } from '../format.ts';
import {
  fitLine,
  type Line,
  lineWidth,
  markSeg,
  type Segment,
  seg,
  spreadLine,
  TONE,
} from '../segments.ts';
import type { Presence } from '../status.ts';
import { groupNote } from './accounts.ts';
import type { Grouping, SessionGroup, TreeRow } from './tree.ts';
import { presenceCounts } from './tree.ts';

/** The columns of the session table: which fit, how wide they are, and what each one says. */

type ColumnId =
  | 'session'
  | 'state'
  | 'project'
  | 'harness'
  | 'profile'
  | 'model'
  | 'context'
  | 'last'
  | 'up';

export interface Column {
  readonly id: ColumnId;
  readonly title: string;
  readonly width: number;
  readonly align: 'left' | 'right';
}

interface ColumnSpec {
  readonly id: ColumnId;
  readonly title: string;
  readonly min: number;
  readonly max: number;
  readonly align?: 'right';
  /** What is given up first when the table is narrow; the lowest number goes first. */
  readonly keep: number;
}

const SPECS: readonly ColumnSpec[] = [
  { id: 'session', title: 'SESSION', min: 22, max: 40, keep: 9 },
  { id: 'state', title: 'STATE', min: 14, max: 24, keep: 9 },
  { id: 'project', title: 'PROJECT', min: 8, max: 22, keep: 5 },
  { id: 'harness', title: 'HARNESS', min: 7, max: 11, keep: 3 },
  { id: 'profile', title: 'PROFILE', min: 7, max: 14, keep: 6 },
  { id: 'model', title: 'MODEL', min: 6, max: 18, keep: 2 },
  { id: 'context', title: 'CTX', min: 5, max: 5, align: 'right', keep: 4 },
  { id: 'last', title: 'LAST', min: 4, max: 4, align: 'right', keep: 7 },
  { id: 'up', title: 'UP', min: 6, max: 6, align: 'right', keep: 1 },
];

/** The grouping already names this in the heading above the rows. */
const REDUNDANT: Record<Grouping, readonly ColumnId[]> = {
  project: ['project'],
  profile: ['profile', 'harness'],
  harness: ['harness'],
  state: [],
  flat: [],
};

/** Before a name: the cursor, the branch of the tree and the harness's mark. */
const LEAD = 6;

const harnessOf = (item: FleetItem) => HARNESS_MARKS[item.row.session.agent];

/** Rows are drawn as `│ cell │ cell │`: a space on both sides of a cell and a rule after it. */
export const tableWidth = (columns: readonly Column[]): number =>
  columns.reduce((sum, column) => sum + column.width + 3, 1);

const ageText = (item: FleetItem): string =>
  (item.activityText ?? '—').replace(/ ago$/, '');

function contextText(item: FleetItem): string {
  const { percent, usedTokens, fresh } = item.row.context;
  if (fresh === 'empty') return fresh;
  if (percent !== null) return `${Math.round(percent)}%`;
  return usedTokens === null ? '—' : item.row.contextLabel;
}

/** What it asks is told in full beside the table. */
const stateText = ({ status }: FleetItem): string =>
  status.presence === 'asks' ? 'needs answer' : status.label;

function plainCell(item: FleetItem, id: ColumnId): string {
  const { row } = item;
  switch (id) {
    case 'session':
      return sanitize(row.session.name);
    case 'state':
      return `  ${stateText(item)}`;
    case 'project':
      return sanitize(item.project.label);
    case 'harness':
      return row.session.agent;
    case 'profile':
      return item.profileLabel;
    case 'model':
      return row.model ?? '—';
    case 'context':
      return contextText(item);
    case 'last':
      return ageText(item);
    case 'up':
      return row.running && row.uptimeText !== '' ? row.uptimeText : '—';
  }
}

/**
 * The columns that fit `available`, each as wide as its longest value asks for.
 *
 * Columns are given up whole, the least needed first, rather than squeezed until none of them can
 * be read; what is left over afterwards goes to the names. An infinite width asks for the natural
 * one.
 */
export function chooseColumns(
  items: readonly FleetItem[],
  grouping: Grouping,
  available: number,
): Column[] {
  const measured = SPECS.filter((spec) => !REDUNDANT[grouping].includes(spec.id)).map(
    (spec) => {
      const longest = items.reduce(
        (most, item) =>
          Math.max(
            most,
            dispWidth(plainCell(item, spec.id)) +
              (spec.id === 'model' ? lineWidth(modelMark(item)) : 0),
          ),
        dispWidth(spec.title),
      );
      const wanted = spec.id === 'session' ? longest + LEAD + 4 : longest;
      return { spec, width: Math.min(spec.max, Math.max(spec.min, wanted)) };
    },
  );
  const widthOf = (): number => measured.reduce((sum, entry) => sum + entry.width + 3, 1);
  const session = measured[0];
  if (session === undefined) return [];
  while (widthOf() > available) {
    // Names give up their slack before a column is given up.
    if (session.width > session.spec.min) {
      session.width = Math.max(session.spec.min, session.width - (widthOf() - available));
      continue;
    }
    const weakest = measured
      .filter((entry) => entry.spec.keep < 9)
      .sort((a, b) => a.spec.keep - b.spec.keep)[0];
    if (weakest === undefined) break;
    measured.splice(measured.indexOf(weakest), 1);
  }
  if (Number.isFinite(available))
    session.width = Math.max(8, session.width + available - widthOf());
  return measured.map(({ spec, width }) => ({
    id: spec.id,
    title: spec.title,
    width,
    align: spec.align ?? 'left',
  }));
}

const RESTING: readonly Presence[] = ['sleeping', 'stopped', 'archived'];

const isResting = (item: FleetItem): boolean => RESTING.includes(item.status.presence);

/** The mark in front of a model's name. A maker nobody here knows leaves its cell empty, so that
 *  the names under each other still line up. */
function modelMark(item: FleetItem): Line {
  if (item.row.model === null) return [];
  const mark = vendorMark(item.row.modelId ?? item.row.model);
  return [mark === null ? seg(`${VENDOR_CELL} `) : markSeg(mark, isResting(item))];
}

function contextTone(percent: number | null): string {
  if (percent === null) return TONE.muted;
  if (percent >= 85) return TONE.bad;
  return percent >= 65 ? TONE.warn : TONE.good;
}

function sessionCell(
  row: Extract<TreeRow, { kind: 'session' }>,
  selected: boolean,
  width: number,
): Line {
  const { item, groupKey, last } = row;
  const branch = groupKey === null ? '' : last ? '└─ ' : '├─ ';
  const resting = isResting(item);
  const mark = markSeg(harnessOf(item), resting);
  const nameTone = selected ? TONE.bright : resting ? TONE.muted : TONE.soft;
  const marks: Line = [
    ...(item.row.session.pinned === true ? [seg(' ◆', TONE.accent)] : []),
    ...(item.row.stale.length > 0 ? [seg(' ↻', TONE.warn)] : []),
  ];
  // A long name gives way to its marks: they say something the rest of the row does not.
  const room = Math.max(
    1,
    width - 1 - branch.length - dispWidth(mark.text) - lineWidth(marks),
  );
  return [
    seg(selected ? '❯' : ' ', TONE.accent, true),
    seg(branch, TONE.border),
    mark,
    seg(clipWidth(sanitize(item.row.session.name), room), nameTone, selected || !resting),
    ...marks,
  ];
}

function stateCell(item: FleetItem, spin: string): Line {
  const { status } = item;
  return [
    seg(`${status.active ? spin : status.icon} `, status.color, status.active),
    seg(
      stateText(item),
      status.color === 'gray' ? TONE.muted : status.color,
      status.active,
    ),
  ];
}

function cell(
  row: Extract<TreeRow, { kind: 'session' }>,
  column: Column,
  selected: boolean,
  spin: string,
): Line {
  const { item } = row;
  const text = plainCell(item, column.id);
  switch (column.id) {
    case 'session':
      return sessionCell(row, selected, column.width);
    case 'state':
      return stateCell(item, spin);
    case 'harness':
      return [seg(text, harnessOf(item).color)];
    case 'profile':
      return [seg(text, item.row.profileView?.signedOutAt ? TONE.bad : TONE.soft)];
    case 'context':
      return [seg(text, contextTone(item.row.context.percent))];
    case 'project':
      return [seg(text, item.project.declared ? TONE.soft : TONE.muted)];
    case 'last':
      return [seg(text, text === 'now' ? TONE.good : TONE.muted)];
    case 'model':
      return [...modelMark(item), seg(text, TONE.muted)];
    case 'up':
      return [seg(text, TONE.muted)];
  }
}

const SHOWN: readonly { presence: Presence; icon: string; tone: string }[] = [
  { presence: 'asks', icon: '?', tone: TONE.warn },
  { presence: 'blocked', icon: '✖', tone: TONE.bad },
  { presence: 'working', icon: '▸', tone: 'cyan' },
  { presence: 'idle', icon: '●', tone: TONE.good },
  { presence: 'sleeping', icon: '◌', tone: TONE.asleep },
  { presence: 'stopped', icon: '○', tone: TONE.muted },
  { presence: 'archived', icon: '▫', tone: TONE.muted },
];

/** `▸ 2  ● 5  ◌ 12` — or with the word beside each number, which is what explains the marks. */
export function presenceLine(
  items: readonly FleetItem[],
  words?: Record<Presence, string>,
): Line {
  const counts = presenceCounts(items);
  return SHOWN.filter(({ presence }) => counts[presence] > 0).flatMap(
    ({ presence, icon, tone }, index): Segment[] => [
      seg(index === 0 ? '' : words === undefined ? '  ' : ' · ', TONE.border),
      seg(`${icon} ${counts[presence]}`, tone, true),
      ...(words === undefined ? [] : [seg(` ${words[presence]}`, TONE.muted)]),
    ],
  );
}

function groupLine(
  group: SessionGroup,
  folded: boolean,
  selected: boolean,
  width: number,
  grouping: Grouping,
  now: number,
): Line {
  const right: Line = [...presenceLine(group.items), seg(' ')];
  const title: Line = [
    seg(selected ? '❯' : ' ', TONE.accent, true),
    seg(folded ? '▶ ' : '▼ ', TONE.accent),
    ...(group.agent === null ? [] : [markSeg(HARNESS_MARKS[group.agent])]),
    seg(sanitize(group.label), group.external ? 'magenta' : TONE.bright, true),
  ];
  const note = group.external ? [] : groupNote(group, grouping, now);
  const full: Line = [...title, ...note];
  const room = width - lineWidth(right) - 2;
  return spreadLine(lineWidth(full) <= room ? full : fitLine(full, room), right, width);
}

export interface RowLook {
  readonly columns: readonly Column[];
  readonly grouping: Grouping;
  readonly selected: boolean;
  readonly spin: string;
  readonly now: number;
}

/** One row of the table between its two outer rules, exactly as wide as the table is. */
export function rowLine(row: TreeRow, look: RowLook): Line {
  const { columns, grouping, selected, spin, now } = look;
  if (row.kind === 'group')
    return groupLine(
      row.group,
      row.folded,
      selected,
      tableWidth(columns) - 2,
      grouping,
      now,
    );
  return columns.flatMap(
    (column, index): Line => [
      ...(index === 0 ? [] : [seg('│', TONE.border)]),
      seg(' '),
      ...fitLine(cell(row, column, selected, spin), column.width, column.align),
      seg(' '),
    ],
  );
}

/** The column names, laid out like the rows under them. */
export const titleLine = (columns: readonly Column[]): Line =>
  columns.flatMap(
    (column, index): Line => [
      ...(index === 0 ? [] : [seg('│', TONE.border)]),
      seg(' '),
      ...fitLine([seg(column.title, TONE.muted, true)], column.width, column.align),
      seg(' '),
    ],
  );

/** A horizontal rule of the table, its joints under the column rules. */
export function ruleText(
  columns: readonly Column[],
  left: string,
  joint: string,
  right: string,
): string {
  return `${left}${columns.map((column) => '─'.repeat(column.width + 2)).join(joint)}${right}`;
}
