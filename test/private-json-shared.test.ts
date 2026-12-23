import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { readPrivateJsonState, sharedPrivateJson } from '../src/runtime/store.ts';
import { RACY_WINDOW_MS } from '../src/util/fileStamp.ts';

const root = mkdtempSync(join(tmpdir(), 'stitchmux-shared-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const Schema = z.object({
  state: z.string(),
  nested: z.object({ list: z.array(z.number()) }),
});
const Other = z.object({ state: z.string() });
const [readShared, readOther] = [sharedPrivateJson(Schema), sharedPrivateJson(Other)];
const write = (path: string, state: string): void =>
  writeFileSync(path, JSON.stringify({ state, nested: { list: [1, 2] } }), {
    mode: 0o600,
  });
const value = (path: string) => {
  const read = readShared(path);
  return read.status === 'value' ? read.value : null;
};

test('an unchanged file is one object, and a change of any kind is another', async () => {
  const path = join(root, 'status.json');
  write(path, 'idle');
  await Bun.sleep(RACY_WINDOW_MS + 20);
  const first = value(path);
  expect(first?.state).toBe('idle');
  expect(value(path)).toBe(first);
  // The same length and the old mtime put back: only the stamp's other fields tell.
  write(path, 'busy');
  utimesSync(path, new Date(0), new Date(0));
  expect(value(path)?.state).toBe('busy');
  rmSync(path);
  expect(readShared(path).status).toBe('missing');
});

test('nobody can change what the next reader is given, and each schema has its own', async () => {
  const path = join(root, 'frozen.json');
  write(path, 'idle');
  await Bun.sleep(RACY_WINDOW_MS + 20);
  const first = value(path);
  expect(() => first?.nested.list.push(3)).toThrow();
  expect(readOther(path)).toEqual({
    status: 'value',
    value: { state: 'idle' },
  });
  // The other reader still gets a copy of its own to do with as it likes.
  const own = readPrivateJsonState(path, Schema);
  if (own.status === 'value') own.value.nested.list.push(3);
  expect(value(path)?.nested.list).toEqual([1, 2]);
});
