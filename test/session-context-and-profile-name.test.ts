import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { historyFile } from '../src/agent/claude/resume.ts';
import { parseContext } from '../src/context/fill.ts';
import { toListItem } from '../src/inventory/rows.ts';
import { sessionContext } from '../src/session/contextFill.ts';
import {
  clearConversationSeen,
  markConversationSeen,
} from '../src/session/conversationSeen.ts';
import type { MetricsStatus } from '../src/session/metricsFile.ts';
import { listRow } from './helpers/dashboardFixture.ts';
import { standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function room() {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-context-'));
  dirs.push(dir);
  return { dir, m: makeMachine({ stateDir: dir, projectsDir: join(dir, 'projects') }) };
}

const line = (value: unknown) => JSON.stringify(value);
const said = line({ type: 'user', message: { role: 'user', content: 'Hello' } });
const answered = (tokens: number) =>
  line({
    type: 'assistant',
    message: {
      role: 'assistant',
      usage: { input_tokens: 1, cache_read_input_tokens: tokens - 1 },
    },
  });
const compacted = line({
  type: 'system',
  subtype: 'compact_boundary',
  compactMetadata: { preTokens: 288_060, postTokens: 25_997 },
});
/** A status line between a /clear or a compaction and the next answer: a window, and no tokens. */
const waiting = (usedTokens: number | null) =>
  standIn<MetricsStatus>({ usedTokens, contextSizeTokens: 1_000_000 });

function fill(lines: string[] | null, metrics: MetricsStatus | null) {
  const { dir, m } = room();
  const s = makeSession({ name: 'agent-a', dir });
  if (lines !== null) {
    const file = historyFile(s, m);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${lines.join('\n')}\n`);
  }
  return sessionContext(s, m, metrics, parseContext(null));
}

test('a conversation nobody answered in is empty, which is neither unknown nor zero tokens', () => {
  for (const lines of [null, [said]])
    expect(fill(lines, waiting(null))).toMatchObject({
      fresh: 'empty',
      text: 'empty',
      usedTokens: null,
      percent: null,
      limitTokens: 1_000_000,
    });
});

test('a compaction puts away the number measured before it until the next answer', () => {
  expect(fill([said, answered(288_060), compacted, said], waiting(0))).toMatchObject({
    fresh: 'compacted',
    usedTokens: null,
    percent: null,
  });
  const after = fill([answered(288_060), compacted, said, answered(110_000)], waiting(0));
  expect(after).toMatchObject({ usedTokens: 110_000, percent: 11 });
  expect(after.fresh).toBeUndefined();
});

test('what the status line measured is the answer, whatever the file says', () => {
  expect(fill([said], waiting(40_000))).toMatchObject({ usedTokens: 40_000, percent: 4 });
});

test('a conversation that was there and is gone stays unknown', () => {
  const { dir, m } = room();
  const s = makeSession({ name: 'agent-gone', dir });
  markConversationSeen(s.name, s.uuid);
  try {
    expect(sessionContext(s, m, waiting(null), parseContext(null))).toEqual(
      parseContext(null),
    );
  } finally {
    clearConversationSeen(s.name);
  }
});

test('a file too long to be read to its start does not pass for an empty one', () => {
  const lines = Array.from({ length: 2_100 }, () => said);
  expect(fill(lines, waiting(null)).fresh).toBeUndefined();
  // One answer a long way back is still the answer.
  const long = [answered(50_000), ...lines.slice(0, 1_000)];
  expect(fill(long, waiting(null))).toMatchObject({ usedTokens: 50_000, percent: 5 });
});

test('the list names the profile, and leaves out one that has no name', () => {
  const m = makeMachine();
  expect(toListItem(m, listRow({ name: 'a' }, { profileName: 'team' })).profile).toBe(
    'team',
  );
  expect('profile' in toListItem(m, listRow({ name: 'a' }))).toBe(false);
});
