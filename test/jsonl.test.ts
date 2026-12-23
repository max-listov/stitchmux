import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { appendJsonl, jsonlReader, UNREADABLE } from '../src/util/jsonl.ts';
import { present } from './helpers/present.ts';

/**
 * The one reader of append-only files. It must answer exactly what a fresh read of the whole file
 * would — through every way a file changes between two reads — while decoding only what was added.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const file = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-jsonl-'));
  dirs.push(dir);
  return join(dir, 'log.jsonl');
};

let decodes = 0;
const decode = (raw: unknown): number | undefined => {
  decodes++;
  return typeof raw === 'object' && raw !== null && 'n' in raw
    ? Number(raw.n)
    : undefined;
};
const strict = jsonlReader({ label: 'test log', badLine: 'throw', decode });
const lenient = jsonlReader({ label: 'test log', badLine: 'skip', decode });

test('a grown file decodes only what was added', () => {
  const path = file();
  for (const n of [1, 2, 3]) appendJsonl(path, { n });
  expect(strict(path)).toEqual([1, 2, 3]);
  decodes = 0;
  expect(strict(path)).toEqual([1, 2, 3]);
  expect(decodes).toBe(0); // nothing new, nothing decoded
  appendJsonl(path, { n: 4 });
  expect(strict(path)).toEqual([1, 2, 3, 4]);
  expect(decodes).toBe(1);
});

test('a line still being written is not a record yet, and is read once it is whole', () => {
  const path = file();
  appendJsonl(path, { n: 1 });
  appendFileSync(path, '{"n":');
  expect(strict(path)).toEqual([1]);
  appendFileSync(path, '2}\n');
  expect(strict(path)).toEqual([1, 2]);
});

test('a file rewritten in place, or replaced, is decoded again from the start', () => {
  const path = file();
  for (const n of [1, 2]) appendJsonl(path, { n });
  expect(strict(path)).toEqual([1, 2]);
  // Same inode, longer: only the content says it is not the file that was decoded.
  writeFileSync(path, '{"n":7}\n{"n":8}\n{"n":9}\n');
  expect(strict(path)).toEqual([7, 8, 9]);
  const other = `${path}.new`;
  writeFileSync(other, '{"n":5}\n');
  renameSync(other, path);
  expect(strict(path)).toEqual([5]);
  rmSync(path);
  expect(strict(path)).toEqual([]);
});

test('a damaged line is refused or skipped as the store says, and a refusal is not remembered', () => {
  const path = file();
  writeFileSync(path, '{"n":1}\nnot json\n{"n":3}\n');
  expect(() => strict(path)).toThrow('test log:2 — invalid JSON');
  expect(() => strict(path)).toThrow('test log:2 — invalid JSON');
  expect(lenient(path)).toEqual([1, 3]);
  // A hole keeps its place, and its line number, for a reader whose positions are line numbers.
  const holes = jsonlReader({
    label: 'test log',
    badLine: 'hole',
    decode: (raw, line) => (raw === UNREADABLE ? `hole@${line}` : `n@${line}`),
  })(path);
  expect(holes).toEqual(['n@1', 'hole@2', 'n@3']);
});

test('records handed out cannot be changed in place', () => {
  const path = file();
  appendJsonl(path, { n: 1 });
  const read = jsonlReader({
    label: 'x',
    badLine: 'throw',
    decode: (raw) => z.object({ n: z.number() }).parse(raw),
  });
  const [row] = read(path);
  expect(() => {
    present(row, 'the only row').n = 2;
  }).toThrow();
});
