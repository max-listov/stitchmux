import type { FleetItem, FleetLoad } from '../fleet.ts';
import { inventoryLabel } from '../fleet.ts';
import { dispWidth } from '../format.ts';
import { type Line, seg, spreadLine, TONE } from '../segments.ts';
import { presenceLine } from './columns.ts';
import { GROUPING_LABEL, GROUPINGS, type Grouping, PRESENCE_LABEL } from './tree.ts';

export const BRAND = ' STITCHMUX ';

const tabText = (grouping: Grouping, index: number, current: boolean): string => {
  const text = `${index + 1} ${GROUPING_LABEL[grouping]}`;
  return current ? `[${text}]` : ` ${text} `;
};

/** The first line without its badge: the groupings to choose from, and where this is. */
export function tabsLine(options: {
  grouping: Grouping;
  host: string;
  version: string;
  dev: boolean;
  width: number;
}): Line {
  const { grouping, host, version, dev, width } = options;
  const tabs = GROUPINGS.map((entry, index) => {
    const current = entry === grouping;
    return seg(
      tabText(entry, index, current),
      current ? TONE.accent : TONE.muted,
      current,
    );
  });
  const right: Line = [
    seg(`@ ${host}`, TONE.soft),
    seg(`  v${version}`, TONE.muted),
    ...(dev ? [seg(' DEV', TONE.bad, true)] : []),
    seg(' '),
  ];
  return spreadLine([seg(' '), ...tabs], right, width);
}

/** The grouping under a one-based column of the first line, or null beside the tabs. */
export function tabAt(x: number, grouping: Grouping): Grouping | null {
  let left = dispWidth(BRAND) + 1;
  for (const [index, entry] of GROUPINGS.entries()) {
    const width = dispWidth(tabText(entry, index, entry === grouping));
    if (x > left && x <= left + width) return entry;
    left += width;
  }
  return null;
}

/** The second line: how many sessions there are and what they are doing. It doubles as the legend
 *  of the marks the table uses. */
export function countsLine(options: {
  matched: readonly FleetItem[];
  total: number;
  external: number;
  hiddenArchived: number;
  query: string;
  load: FleetLoad;
  spin: string;
  width: number;
}): Line {
  const { matched, total, external, hiddenArchived, query, load, spin, width } = options;
  if (!load.loaded) return [seg(` ${spin} reading the sessions…`, TONE.muted)];
  const managed = matched.filter((item) => !item.external);
  const searching = query.trim() !== '';
  const left: Line = [
    seg(' '),
    ...(searching
      ? [seg(`/${query.trim()}`, TONE.accent, true), seg('  ', TONE.border)]
      : []),
    seg(
      searching ? `${managed.length} of ${total}` : `${managed.length}`,
      TONE.bright,
      true,
    ),
    seg(managed.length === 1 && !searching ? ' session' : ' sessions', TONE.muted),
    ...(managed.length === 0 ? [] : [seg('  ')]),
    ...presenceLine(managed, PRESENCE_LABEL),
  ];
  // An inventory that is off says so: no external sessions listed is not "there are none".
  const right: Line = [
    ...(hiddenArchived > 0
      ? [seg(`${hiddenArchived} archived (h)`, TONE.muted), seg(' · ', TONE.border)]
      : []),
    load.externalOn
      ? seg(inventoryLabel(load, external), 'magenta')
      : seg('external off (x)', TONE.muted),
    seg(' '),
  ];
  return spreadLine(left, right, width);
}
