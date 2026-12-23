import { describe, expect, test } from 'bun:test';
import {
  buildTree,
  GROUPINGS,
  type Grouping,
  initialRowKey,
  type TreeOptions,
  type TreeRow,
} from '../src/tui/dashboard/tree.ts';
import {
  clampTop,
  lastTop,
  revealRow,
  rowAtLine,
  TABLE_TOP,
  thumbRange,
} from '../src/tui/dashboard/window.ts';
import {
  ASLEEP,
  listRow,
  profileView,
  sampleItems,
  sampleRows,
} from './helpers/dashboardFixture.ts';

const tree = (over: Partial<TreeOptions> = {}, items = sampleItems()) =>
  buildTree(items, {
    grouping: 'project',
    query: '',
    showArchived: false,
    folded: new Set(),
    ...over,
  });

/** Headings as `# label`, sessions by name: the list as somebody reads it. */
const outline = (rows: readonly TreeRow[]): string[] =>
  rows.map((row) =>
    row.kind === 'group' ? `# ${row.group.label}` : row.item.row.session.name,
  );

describe('what the dashboard lists', () => {
  test('projects by name, a directory nobody declared last, the awake before the sleeping', () => {
    expect(outline(tree().rows)).toEqual([
      '# docs',
      'docs-b',
      'docs-codex',
      'docs-a',
      '# site',
      'site-a',
      'site-b',
      '# /w/loose',
      'loose',
    ]);
  });

  test('a profile is named as the profiles command names it, per harness', () => {
    const headings = outline(tree({ grouping: 'profile' }).rows).filter((line) =>
      /^#/.test(line),
    );
    expect(headings).toEqual(['# claude · 2', '# claude · default', '# codex · default']);
  });

  test('states are ordered by what they ask of a person', () => {
    const headings = outline(tree({ grouping: 'state', showArchived: true }).rows).filter(
      (line) => /^#/.test(line),
    );
    expect(headings).toEqual([
      '# needs an answer',
      '# working',
      '# idle',
      '# sleeping',
      '# stopped',
      '# archived',
    ]);
  });

  test('flat is one list without headings', () => {
    expect(tree({ grouping: 'flat' }).rows.every((row) => row.kind === 'session')).toBe(
      true,
    );
  });

  test.each([...GROUPINGS])(
    'grouping by %s shows every session exactly once',
    (grouping) => {
      const names = tree({ grouping, showArchived: true })
        .rows.flatMap((row) =>
          row.kind === 'session' ? [row.item.row.session.name] : [],
        )
        .sort();
      expect(names).toEqual(
        sampleRows()
          .map((row) => row.session.name)
          .sort(),
      );
    },
  );

  test('neither new activity nor the order of the poll moves a row', () => {
    const groupings: Grouping[] = ['project', 'profile', 'harness', 'flat'];
    for (const grouping of groupings) {
      const before = outline(tree({ grouping }).rows);
      const rows = sampleRows().reverse();
      // The last session of its group has just started a turn: it must stay where it was.
      const later = rows.map((row) =>
        row.session.name === 'docs-b'
          ? { ...row, state: 'working' as const, lastActivityMs: Date.now() }
          : row,
      );
      expect(outline(tree({ grouping }, sampleItems(later)).rows)).toEqual(before);
    }
  });

  test('archived sessions are left out, and their number is said', () => {
    expect(outline(tree().rows)).not.toContain('docs-old');
    expect(tree().hiddenArchived).toBe(1);
    expect(outline(tree({ showArchived: true }).rows)).toContain('docs-old');
    expect(tree({ showArchived: true }).hiddenArchived).toBe(0);
  });

  test('a folded group keeps its heading and gives its rows back', () => {
    const folded = tree({ folded: new Set(['group:project:docs']) });
    expect(outline(folded.rows).slice(0, 2)).toEqual(['# docs', '# site']);
    expect(folded.matched).toHaveLength(6);
  });
});

describe('search', () => {
  const found = (query: string, over: Partial<TreeOptions> = {}): string[] =>
    outline(tree({ query, ...over }).rows).filter((line) => !line.startsWith('#'));

  test('the sleeping session of one profile in one project, in three words', () => {
    expect(found('docs @default sleeping')).toEqual(['docs-a']);
    expect(found('sleeping @2')).toEqual(['site-b']);
  });

  test('an account, a harness and a question are found by their own words', () => {
    expect(found('second@example.com')).toEqual(['docs-b', 'site-b']);
    expect(found('codex')).toEqual(['docs-codex']);
    expect(found('trust')).toEqual(['docs-codex']);
  });

  test('a match inside a folded group is shown', () => {
    expect(found('docs-a', { folded: new Set(['group:project:docs']) })).toEqual([
      'docs-a',
    ]);
  });

  test('a hidden archived match is counted rather than silently missing', () => {
    expect(found('docs-old')).toEqual([]);
    expect(tree({ query: 'docs-old' }).hiddenArchived).toBe(1);
  });
});

describe('where the cursor starts', () => {
  test('on the most awake session of the directory the command was typed in', () => {
    const items = sampleItems([
      listRow({ name: 'site-1', dir: '/w/site' }, ASLEEP),
      listRow(
        { name: 'site-2', dir: '/w/site' },
        { profileView: profileView(null, 'a@b.c') },
      ),
    ]);
    const { rows } = tree({}, items);
    const key = initialRowKey(rows, '/w/site');
    const row = rows.find((entry) => entry.key === key);
    expect(row?.kind === 'session' ? row.item.row.session.name : null).toBe('site-2');
    expect(initialRowKey(rows, '/elsewhere')).toBe(rows[0]?.key ?? null);
    expect(initialRowKey([], '/w/site')).toBeNull();
  });
});

describe('the scroll window', () => {
  test('every row the cursor visits is on screen, and the window never runs past the end', () => {
    for (const count of [3, 24, 300]) {
      const capacity = 20;
      let top = 0;
      for (const index of [
        ...Array(count).keys(),
        ...[...Array(count).keys()].reverse(),
      ]) {
        top = revealRow(top, index, count, capacity);
        expect(index).toBeGreaterThanOrEqual(top);
        expect(index).toBeLessThan(top + capacity);
        expect(top).toBeLessThanOrEqual(lastTop(count, capacity));
      }
    }
  });

  test('a click lands on the row drawn there and nowhere else', () => {
    const first = TABLE_TOP + 1;
    expect(rowAtLine(first, 4, 30, 10)).toBe(4);
    expect(rowAtLine(first + 9, 4, 30, 10)).toBe(13);
    expect(rowAtLine(first - 1, 4, 30, 10)).toBeNull(); // the rule under the column names
    expect(rowAtLine(first + 10, 4, 30, 10)).toBeNull(); // the bottom border
    expect(rowAtLine(first + 5, 0, 3, 10)).toBeNull(); // an empty row under a short list
  });

  test('the thumb covers both ends and only exists when something is off screen', () => {
    expect(thumbRange(0, 10, 10)).toBeNull();
    expect(thumbRange(0, 100, 10)?.from).toBe(0);
    expect(thumbRange(clampTop(999, 100, 10), 100, 10)?.to).toBe(10);
  });
});
