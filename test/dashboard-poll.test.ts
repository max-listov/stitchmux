import { expect, test } from 'bun:test';
import type { ListRow } from '../src/inventory/rows.ts';
import { looksSame } from '../src/tui/hooks/useFleet.ts';
import { listRow } from './helpers/dashboardFixture.ts';

const row = (name: string, over: Partial<ListRow> = {}): ListRow =>
  listRow({ name }, over);

const before = [row('a'), row('b')];
const onScreen = new Set(['a']);

test('a poll that would read the same is not drawn', () => {
  expect(looksSame(before, [row('a', { uptimeSeconds: 12 }), row('b')], onScreen)).toBe(
    true,
  );
  // Off the screen a row decides only the counts and the order.
  expect(looksSame(before, [row('a'), row('b', { contextLabel: '41%' })], onScreen)).toBe(
    true,
  );
});

test('anything a reader would see differently is', () => {
  expect(looksSame(before, [row('a', { contextLabel: '41%' }), row('b')], onScreen)).toBe(
    false,
  );
  expect(looksSame(before, [row('a'), row('b', { state: 'working' })], onScreen)).toBe(
    false,
  );
  expect(looksSame(before, [row('a'), row('b', { atPrompt: 'menu' })], onScreen)).toBe(
    false,
  );
  expect(looksSame(before, [row('a')], onScreen)).toBe(false);
  expect(looksSame(before, [row('b'), row('a')], onScreen)).toBe(false);
  // Nobody has said what is on screen, so everything may be.
  expect(
    looksSame(before, [row('a'), row('b', { contextLabel: '41%' })], undefined),
  ).toBe(false);
});
