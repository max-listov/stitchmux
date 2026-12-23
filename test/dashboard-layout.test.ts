import { describe, expect, test } from 'bun:test';
import { groupNote, limitReadings } from '../src/tui/dashboard/accounts.ts';
import {
  chooseColumns,
  rowLine,
  ruleText,
  tableWidth,
} from '../src/tui/dashboard/columns.ts';
import { groupDetails, sessionDetails } from '../src/tui/dashboard/details.ts';
import { BRAND, tabAt, tabsLine } from '../src/tui/dashboard/header.ts';
import { type HintState, hintsLine } from '../src/tui/dashboard/prompt.ts';
import { screenLayout } from '../src/tui/dashboard/screen.ts';
import {
  buildTree,
  GROUPINGS,
  type Grouping,
  groupItems,
} from '../src/tui/dashboard/tree.ts';
import {
  clipLine,
  fitLine,
  lineText,
  lineWidth,
  seg,
  spreadLine,
} from '../src/tui/segments.ts';
import {
  ASLEEP,
  listRow,
  profileView,
  sampleItems,
  sampleRows,
} from './helpers/dashboardFixture.ts';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const WIDTHS = [60, 80, 100, 120, 160, 220];

const longRows = () => [
  ...sampleRows(),
  listRow({ name: `agent-${'x'.repeat(60)}`, dir: '/w/docs' }, { stale: ['rules'] }),
];

describe('a line of segments', () => {
  test('is clipped, fitted and spread by terminal columns, not by characters', () => {
    const line = [seg('nom '), seg('🟢🟢🟢'), seg(' tail')];
    expect(lineWidth(clipLine(line, 8))).toBeLessThanOrEqual(8);
    expect(lineText(clipLine(line, 8))).toEndWith('…');
    for (const width of [3, 8, 14, 15, 40])
      expect(lineWidth(fitLine(line, width))).toBe(width);
    expect(lineText(spreadLine([seg('ab')], [seg('yz')], 8))).toBe('ab    yz');
    // No room for both ends: the left one is the one that stays.
    expect(lineText(spreadLine([seg('abcdef')], [seg('yz')], 8))).toBe('abcdef  ');
  });

  test('what fits exactly is not clipped', () => {
    expect(lineText(clipLine([seg('abc'), seg('def')], 6))).toBe('abcdef');
    expect(lineText(clipLine([seg('abc'), seg('def')], 5))).toBe('abcd…');
  });
});

describe('the table', () => {
  test.each([...GROUPINGS])(
    'grouped by %s, every row is as wide as its frame at every width',
    (grouping) => {
      const items = sampleItems(longRows());
      const { rows } = buildTree(items, {
        grouping,
        query: '',
        showArchived: true,
        folded: new Set(),
      });
      for (const width of WIDTHS) {
        const columns = chooseColumns(items, grouping, width);
        expect(tableWidth(columns)).toBe(width);
        expect(ruleText(columns, '╭', '┬', '╮')).toHaveLength(width);
        for (const row of rows)
          for (const selected of [false, true])
            expect(
              lineWidth(
                rowLine(row, { columns, grouping, selected, spin: '⠋', now: NOW }),
              ),
            ).toBe(width - 2);
      }
    },
  );

  test('narrow gives up whole columns, never the name, the state or the last activity', () => {
    const ids = (width: number, grouping: Grouping = 'flat'): string[] =>
      chooseColumns(sampleItems(), grouping, width).map((column) => column.id);
    expect(ids(200)).toHaveLength(9);
    expect(ids(50)).toEqual(['session', 'state', 'last']);
    expect(ids(60)).toEqual(['session', 'state', 'profile', 'last']);
    expect(ids(200, 'project')).not.toContain('project');
    expect(ids(200, 'profile')).not.toContain('harness');
  });

  test('a session says its state, its profile and where it stands', () => {
    const items = sampleItems();
    const columns = chooseColumns(items, 'flat', 200);
    const text = (name: string): string => {
      const item = items.find((entry) => entry.row.session.name === name);
      if (item === undefined) throw new Error(`no ${name}`);
      return lineText(
        rowLine(
          { kind: 'session', key: item.key, item, groupKey: null, last: false },
          { columns, grouping: 'flat', selected: false, spin: '⠋', now: NOW },
        ),
      );
    };
    expect(text('site-b')).toMatch(/site-b .*sleeping .*site .*claude .*2 /);
    expect(text('docs-codex')).toContain('needs answer');
    expect(text('loose')).toContain('/w/loose');
  });
});

describe('the screen', () => {
  test('the table and the inspector share the width exactly, or one has all of it', () => {
    const base = { items: sampleItems(longRows()), grouping: 'project' as const };
    for (const cols of [...WIDTHS, 110, 111]) {
      const wide = screenLayout({
        ...base,
        cols,
        inspector: true,
        zoomed: false,
        listWidth: null,
      });
      expect(wide.tableWidth + (wide.inspectorWidth ?? 0)).toBe(cols);
      expect(wide.inspectorWidth !== null).toBe(cols >= 110);
      const zoomed = screenLayout({
        ...base,
        cols,
        inspector: true,
        zoomed: true,
        listWidth: null,
      });
      expect(zoomed).toEqual({ columns: null, tableWidth: 0, inspectorWidth: cols });
    }
  });

  test('a dragged divider keeps both sides readable', () => {
    const base = { items: sampleItems(), grouping: 'flat' as const, cols: 160 };
    const at = (listWidth: number) =>
      screenLayout({ ...base, inspector: true, zoomed: false, listWidth });
    expect(at(5).tableWidth).toBe(46);
    expect(at(90).tableWidth).toBe(90);
    expect(at(999).inspectorWidth).toBe(40);
  });

  test('a click on a tab picks the grouping written there', () => {
    for (const current of GROUPINGS) {
      const text =
        BRAND +
        lineText(
          tabsLine({
            grouping: current,
            host: 'h',
            version: '1',
            dev: false,
            width: 120,
          }),
        );
      for (const [index, target] of GROUPINGS.entries())
        expect(tabAt(text.indexOf(`${index + 1} `) + 1, current)).toBe(target);
      expect(tabAt(1, current)).toBeNull();
      expect(tabAt(text.indexOf('@'), current)).toBeNull();
    }
  });
});

describe('the keys at the bottom', () => {
  const state = (name: string, over: Partial<HintState> = {}): HintState => {
    const item = sampleItems().find((entry) => entry.row.session.name === name);
    if (item === undefined) throw new Error(`no ${name}`);
    return {
      mode: { kind: 'browse' },
      row: { kind: 'session', key: item.key, item, groupKey: null, last: false },
      adopt: null,
      canMessage: item.row.running,
      inspecting: false,
      searching: false,
      ...over,
    };
  };

  test('say what enter does to a session in the state it is in', () => {
    expect(lineText(hintsLine(state('site-b'), 120))).toContain(
      '↵ wake & open  w wake only',
    );
    expect(lineText(hintsLine(state('loose'), 120))).toContain(
      '↵ start & open  w start only',
    );
    const awake = lineText(hintsLine(state('docs-b'), 120));
    expect(awake).toContain('↵ open  m message  z sleep');
    expect(awake).not.toContain('wake');
  });

  test('never offer a message to a session with no terminal to type into', () => {
    expect(
      lineText(hintsLine(state('docs-b', { canMessage: false }), 120)),
    ).not.toContain('message');
  });

  test('fit the line and keep the way out on it', () => {
    for (const width of WIDTHS) {
      const line = hintsLine(state('docs-b'), width);
      expect(lineWidth(line)).toBeLessThanOrEqual(width);
      expect(lineText(line)).toContain('? help  q quit');
    }
  });
});

describe('accounts and limits', () => {
  const limits = {
    answer: 'known' as const,
    plan: 'max',
    windows: [
      {
        key: 'seven_day',
        label: null,
        percent: 84,
        windowMinutes: null,
        resetsAt: '2026-01-03T00:00:00.000Z',
        scope: null,
      },
      {
        key: 'five_hour',
        label: null,
        percent: 100,
        windowMinutes: null,
        resetsAt: '2025-12-31T00:00:00.000Z',
        scope: null,
      },
    ],
    observedAt: '2025-12-31T23:00:00.000Z',
    source: 'native' as const,
    error: null,
  };

  test('a window past its own reset is not shown beside live ones', () => {
    expect(limitReadings(limits, NOW)).toEqual([
      { label: '7d', percent: 84, resetsIn: '2d' },
    ]);
    expect(limitReadings(null, NOW)).toEqual([]);
  });

  test('the heading of a profile names its account and its limits, or that it is signed out', () => {
    const view = {
      ...profileView('/Users/user/.claude-2', 'second@example.com'),
      limits,
    };
    const note = (over: object): string => {
      const items = sampleItems([
        listRow({ name: 'a' }, { profileView: { ...view, ...over } }),
      ]);
      const group = groupItems(items, 'profile')[0];
      if (group === undefined) throw new Error('no group');
      return lineText(groupNote(group, 'profile', NOW));
    };
    expect(note({})).toBe('  second@example.com  7d 84%');
    expect(note({ signedOutAt: '2026-01-01T00:00:00.000Z' })).toBe(
      '  second@example.com  signed out',
    );
  });
});

describe('the inspector', () => {
  const details = (row: ReturnType<typeof listRow>, width = 80): string => {
    const item = sampleItems([row])[0];
    if (item === undefined) throw new Error('no item');
    const lines = sessionDetails(item, width, NOW);
    for (const line of lines) expect(lineWidth(line)).toBeLessThanOrEqual(width);
    return lines.map(lineText).join('\n');
  };

  test('gives the command that opens the session, and the question it is stuck on', () => {
    const text = details(
      listRow({ name: 'agent-a', dir: '/w/docs' }, { atPrompt: 'trust this folder' }),
    );
    expect(text).toContain('stitchmux attach agent-a');
    expect(text).toContain('asks: trust this folder');
    expect(text).toContain('docs');
  });

  test('says why a session is blocked, and leaves out what is not known', () => {
    const text = details(
      listRow(
        { name: 'agent-a' },
        {
          ...ASLEEP,
          sleeping: false,
          state: 'blocked',
          lifecycleError: 'history is missing',
          model: null,
        },
      ),
      44,
    );
    expect(text).toContain('blocked: history is missing');
    expect(text).not.toContain('null');
  });

  test('adds a group up', () => {
    const group = groupItems(sampleItems(), 'project')[0];
    if (group === undefined) throw new Error('no group');
    const text = groupDetails(group, 80, NOW).map(lineText).join('\n');
    expect(text).toContain('docs  4 sessions');
    expect(text).toContain('claude · 2, claude · default, codex · default');
  });
});
