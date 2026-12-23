import { afterEach, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageSummaryCache } from '../src/usage/summary/cache.ts';
import { scanClaudeFile } from '../src/usage/summary/claudeScanner.ts';
import { scanCodexFile } from '../src/usage/summary/codexScanner.ts';
import type {
  ScannedFileOutcome,
  ScannedUsageRecord,
} from '../src/usage/summary/types.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-appended-'));
  dirs.push(dir);
  return dir;
}

const answer = (id: string, output: number, more: object = {}) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-05T10:00:00.000Z',
    sessionId: 'ses-c',
    message: {
      id,
      model: 'claude-opus-5-5',
      usage: { input_tokens: 7, output_tokens: output },
    },
    ...more,
  });
const event = (seconds: number, payload: object, type = 'event_msg') =>
  JSON.stringify({
    type,
    timestamp: new Date(1_796_464_800_000 + seconds * 1000),
    payload,
  });
const counted = (
  seconds: number,
  input: number,
  output: number,
  last?: [number, number],
) => {
  const usage = ([i, o]: [number, number]) => ({
    input_tokens: i,
    output_tokens: o,
    total_tokens: i + o,
  });
  return event(seconds, {
    type: 'token_count',
    info: {
      total_token_usage: usage([input, output]),
      ...(last ? { last_token_usage: usage(last) } : {}),
    },
  });
};

// The same request in several lines, a line without any id, words outside ASCII, a broken line.
const CLAUDE = [
  answer('m1', 1),
  JSON.stringify({
    type: 'user',
    message: { content: 'na\u00efve \u2028 \ud83d\ude80' },
  }),
  answer('m1', 90),
  answer('', 5),
  '{"type":"assistant","message":{"usage":',
  answer('m2', 40),
  answer('m1', 120),
  // A late copy that says less.
  answer('m1', 100),
];
// Every kind of memory the reader keeps between lines: who, which model, copies of a fork, the
// running total, a request met before its counter, and the order of requests without an id.
const CODEX = [
  event(0, { id: 'child', forked_from_id: 'parent' }, 'session_meta'),
  event(0.05, { model: 'gpt-6.2-astra' }, 'turn_context'),
  counted(0.4, 1500, 150),
  counted(5, 1700, 200),
  event(
    10,
    { usage: { input_tokens: 300, output_tokens: 40, total_tokens: 340 } },
    'token_usage_record',
  ),
  counted(10.05, 2000, 240, [300, 40]),
  event(20, {
    type: 'thread_settings_applied',
    thread_settings: { service_tier: 'priority' },
  }),
  counted(30, 2600, 300, [600, 60]),
  event(40, { model: 'gpt-6.3-astra' }, 'turn_context'),
  counted(41, 2700, 310, [100, 10]),
];

type Scan = (path: string, cursor: string | null) => Promise<ScannedFileOutcome>;

/** A cache that takes readings of one file the way the refresh does. */
function book(dir: string) {
  const cache = new UsageSummaryCache(join(dir, 'usage', 'cache.sqlite'));
  const root = 'a'.repeat(64);
  return {
    take(path: string, outcome: ScannedFileOutcome) {
      cache.commitBatch([
        {
          provider: 'claude',
          rootFingerprint: root,
          canonicalPath: path,
          parserVersion: 1,
          stamp: 's',
          walStamp: '',
          malformed: outcome.malformed,
          cursorJson: outcome.cursorJson ?? null,
          records: outcome.records,
          ...(outcome.appended ? { incremental: 'merge' as const } : {}),
        },
      ]);
    },
    records(): ScannedUsageRecord[] {
      const pages = cache.recordPages({
        rootFingerprints: [root],
        sinceMs: 0,
        untilMs: Number.MAX_SAFE_INTEGER,
        includeUnattributed: true,
      });
      return sorted([...pages].flat().map((row) => row.record));
    },
    close: () => cache.close(),
  };
}
const sorted = (records: ScannedUsageRecord[]) =>
  records.toSorted((a, b) => a.dedupeKey.localeCompare(b.dedupeKey));

for (const [name, lines, scan] of [
  ['claude', CLAUDE, scanClaudeFile],
  ['codex', CODEX, scanCodexFile],
] as const satisfies readonly (readonly [string, readonly string[], Scan])[])
  test(`a ${name} journal read as it grows, cut anywhere, says what one reading of the whole says`, async () => {
    const dir = folder();
    mkdirSync(join(dir, 'usage'));
    const text = Buffer.from(`${lines.join('\n')}\n`);
    // One name for all of them: a line without any id is known by its file.
    const complete = join(dir, 'whole', 'journal.jsonl');
    mkdirSync(join(dir, 'whole'));
    writeFileSync(complete, text);
    const whole = await scan(complete, null);
    expect(whole.records.length).toBeGreaterThan(2);

    // Uneven pieces, so that lines and characters are cut in the middle; and each line without its
    // end, which is read then and must not be counted again when the end arrives.
    const uneven = (piece: number) =>
      Array.from({ length: Math.ceil(text.length / piece) }, (_, at) => (at + 1) * piece);
    const ends = [...text.entries()].flatMap(([at, byte]) =>
      byte === 0x0a ? [at, at + 1] : [],
    );
    for (const [piece, cuts] of [
      uneven(13),
      uneven(97),
      uneven(211),
      uneven(640),
      ends,
    ].entries()) {
      const path = join(dir, `${piece}`, 'journal.jsonl');
      mkdirSync(join(dir, `${piece}`));
      writeFileSync(path, '');
      const held = book(dir);
      let cursor: string | null = null;
      let malformed = 0;
      let from = 0;
      for (const cut of cuts) {
        appendFileSync(path, text.subarray(from, cut));
        from = cut;
        const outcome: ScannedFileOutcome = await scan(path, cursor);
        expect(outcome.appended).toBe(cursor !== null);
        held.take(path, outcome);
        cursor = outcome.cursorJson ?? null;
        malformed = outcome.malformed;
      }
      expect(held.records()).toEqual(sorted(whole.records));
      expect(malformed).toBe(whole.malformed);
      held.close();
      rmSync(join(dir, 'usage'), { recursive: true });
      mkdirSync(join(dir, 'usage'));
    }
  });

test('only what was added is read, and a file that is another one is read whole', async () => {
  const path = join(folder(), 'grows.jsonl');
  writeFileSync(path, `${answer('m1', 1)}\n${answer('m2', 2)}\n`);
  const first = await scanClaudeFile(path);
  expect([first.records.length, first.appended]).toEqual([2, false]);

  appendFileSync(path, `${answer('m3', 3)}\n`);
  const more = await scanClaudeFile(path, first.cursorJson);
  expect(more.records.map((record) => record.dedupeKey)).toEqual(['claude:m3:']);
  expect(more.appended).toBe(true);
  // Nothing new.
  expect((await scanClaudeFile(path, more.cursorJson)).records).toEqual([]);

  // The same length and the same file, with other words before the place the reading stopped at.
  writeFileSync(path, readFileSync(path, 'utf8').replace('"m3"', '"m9"'));
  const rewritten = await scanClaudeFile(path, more.cursorJson);
  expect([rewritten.records.length, rewritten.appended]).toEqual([3, false]);

  writeFileSync(path, `${answer('m4', 4)}\n`);
  expect((await scanClaudeFile(path, rewritten.cursorJson)).appended).toBe(false);

  // A copy put in its place is another file, whatever it says.
  const before = await scanClaudeFile(path);
  writeFileSync(`${path}.new`, readFileSync(path));
  renameSync(`${path}.new`, path);
  expect((await scanClaudeFile(path, before.cursorJson)).appended).toBe(false);
  // Neither does a cursor nobody can read stop the reading.
  expect((await scanClaudeFile(path, '{"at":')).records).toHaveLength(1);
});
