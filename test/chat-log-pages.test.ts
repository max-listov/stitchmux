import { afterEach, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LogFrame } from '../src/chat/feedSchema.ts';
import { appendMessage } from '../src/chat/ledger.ts';
import {
  formatCursor,
  parseCursor,
  readLog,
  rowsAfter,
  ZERO_CURSOR,
} from '../src/chat/logFeed.ts';
import { chatLedgerPath } from '../src/config/paths.ts';
import { readingOperations } from '../src/control/operations/reading.ts';
import { chatLogAnswer } from '../src/fleet/chatLog.ts';
import { jsonlReader } from '../src/util/jsonl.ts';
import { standIn } from './helpers/present.ts';
import { makeChatMessage, makeMachine, makePeer } from './helpers.ts';

let root: string;
let m: ReturnType<typeof makeMachine>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-chat-pages-')));
  m = makeMachine({ rcPrefix: 'host-a', stateDir: join(root, 'state') });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const peer = (session: string) => ({ ...makePeer(), machine: 'host-a', session });
const letter = (from: string, to: string, minute: number, body = `${from} ${minute}`) =>
  makeChatMessage({
    from: peer(from),
    to: peer(to),
    ts: new Date(Date.UTC(2026, 0, 2, 3, minute)).toISOString(),
    body,
  });

test('older letters are read page by page, and only those between two sessions', async () => {
  for (let minute = 0; minute < 30; minute += 3) {
    appendMessage(m, letter('agent-a', 'agent-b', minute));
    appendMessage(m, letter('agent-b', 'agent-a', minute + 1));
    appendMessage(m, letter('agent-c', 'agent-a', minute + 2));
  }
  const page = async (limit: number, until: string | null, between: string[] = []) =>
    (await chatLogAnswer(m, { limit, fleet: false, until, between })).rows;
  const words = (rows: { body: string }[]) => rows.map((row) => row.body);

  const newest = await page(5, null);
  expect(words(newest)).toEqual([
    'agent-b 25',
    'agent-c 26',
    'agent-a 27',
    'agent-b 28',
    'agent-c 29',
  ]);
  // The oldest letter of a page is the last one of the next: the pages join without a gap.
  expect(words(await page(3, newest[0]?.ts ?? null))).toEqual([
    'agent-c 23',
    'agent-a 24',
    'agent-b 25',
  ]);
  // The same moment without its milliseconds.
  expect(words(await page(1, '2026-01-02T03:24:00Z'))).toEqual(['agent-a 24']);
  expect(words(await page(3, null, ['host-a:agent-b', 'host-a:agent-a']))).toEqual([
    'agent-b 25',
    'agent-a 27',
    'agent-b 28',
  ]);
  expect(words(await page(2, null, ['host-a:agent-c']))).toEqual([
    'agent-c 26',
    'agent-c 29',
  ]);
  expect(await page(2, null, ['host-a:agent'])).toEqual([]);
});

test('a page too large for one answer leaves its oldest letters for the next, and says so', async () => {
  const body = 'x'.repeat(1_000);
  for (let minute = 0; minute < 10; minute++)
    appendMessage(m, letter('agent-a', 'agent-b', minute, `${minute} ${body}`));
  const read = (options: { limit: number; until?: string; maxBytes?: number }) =>
    chatLogAnswer(m, { fleet: false, ...options });
  const numbers = (rows: { body: string }[]) =>
    rows.map((row) => Number.parseInt(row.body, 10));

  const whole = await read({ limit: 20 });
  expect([whole.rows.length, whole.more]).toEqual([10, false]);
  expect((await read({ limit: 10 })).more).toBe(true);

  const maxBytes = Buffer.byteLength(JSON.stringify(whole.rows.slice(0, 4))) + 200;
  const seen = new Set<number>();
  let page = await read({ limit: 20, maxBytes });
  expect([numbers(page.rows), page.more]).toEqual([[6, 7, 8, 9], true]);
  while (page.more) {
    for (const number of numbers(page.rows)) seen.add(number);
    page = await read({ limit: 20, maxBytes, until: page.rows[0]?.ts ?? '' });
    expect(Buffer.byteLength(JSON.stringify(page.rows))).toBeLessThanOrEqual(maxBytes);
  }
  for (const number of numbers(page.rows)) seen.add(number);
  expect(seen.size).toBe(10);
  // One letter larger than the page is still told, or the reader would stop before it for ever.
  expect(numbers((await read({ limit: 20, maxBytes: 100 })).rows)).toEqual([9]);
});

test('a reader goes on from the cursor of a page and is told only what came after it', async () => {
  appendMessage(m, letter('agent-a', 'agent-b', 0));
  const { cursor = '' } = await chatLogAnswer(m, { limit: 1, fleet: false });
  expect(cursor).toBe(formatCursor(rowsAfter(m, ZERO_CURSOR).cursor));
  appendMessage(m, letter('agent-b', 'agent-a', 1, 'after the page'));
  const parsed = parseCursor(cursor);
  if ('error' in parsed) throw new Error(parsed.error);
  expect(rowsAfter(m, parsed.cursor).frames.map((frame) => bodyOf(frame))).toEqual([
    'after the page',
  ]);
});

test('a log longer than any queue is followed from its beginning by a slow reader', async () => {
  const line = `${JSON.stringify(letter('agent-a', 'agent-b', 0, 'old'))}\n`;
  mkdirSync(dirname(chatLedgerPath(m)), { recursive: true });
  appendFileSync(chatLedgerPath(m), line.repeat(5_000));
  const abort = new AbortController();
  const frames = readingOperations(
    standIn<Parameters<typeof readingOperations>[0]>({
      m,
      reads: undefined,
      external: undefined,
    }),
  )
    .followChatLog({ since: null }, abort.signal)
    [Symbol.asyncIterator]();
  const first = await frames.next();
  expect(first.value?.kind).toBe('machine');
  // The reader is elsewhere while the log grows.
  await Bun.sleep(50);
  appendMessage(m, letter('agent-b', 'agent-a', 1, 'new'));
  let rows = 0;
  let last: LogFrame | undefined;
  while (bodyOf(last) !== 'new') {
    const next = await frames.next();
    if (next.done) break;
    rows++;
    last = next.value;
  }
  expect([rows, bodyOf(last)]).toEqual([5_001, 'new']);
  const waiting = frames.next();
  appendMessage(m, letter('agent-b', 'agent-a', 2, 'newer'));
  expect(bodyOf((await waiting).value)).toBe('newer');
  const end = frames.next();
  abort.abort();
  expect((await end).done).toBe(true);
  const stopped = readLog(m, ZERO_CURSOR, abort.signal);
  await stopped.next();
  expect((await stopped.next()).done).toBe(true);
});

test('two readers of one file decode it once each', () => {
  const path = join(root, 'shared.jsonl');
  let decoded = 0;
  const reader = (label: string) =>
    jsonlReader({
      label,
      badLine: 'throw',
      decode: (raw) => {
        decoded++;
        return raw;
      },
    });
  const [one, other] = [reader('one'), reader('other')];
  appendFileSync(path, '{"n":1}\n{"n":2}\n');
  for (let round = 0; round < 3; round++) {
    expect(one(path)).toHaveLength(2);
    expect(other(path)).toHaveLength(2);
  }
  expect(decoded).toBe(4);
});

const bodyOf = (frame: LogFrame | undefined): string | undefined =>
  frame?.kind === 'row' ? frame.row.body : undefined;
