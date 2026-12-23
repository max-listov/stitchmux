import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readings, serveReadings } from '../scripts/desktop/reading.ts';
import { controlContract } from '../src/control/schema/contract.ts';

const folder = mkdtempSync(join(tmpdir(), 'readings-'));
const heard: string[] = [];
const daemon = Bun.serve({
  unix: join(folder, 'daemon.sock'),
  fetch(request) {
    heard.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({ ok: true });
  },
});
const door = serveReadings(join(folder, 'door.sock'), join(folder, 'daemon.sock'));

afterAll(() => {
  door.stop();
  daemon.stop(true);
  rmSync(folder, { recursive: true, force: true });
});

const ask = (path: string) =>
  fetch(`http://localhost${path}`, {
    unix: join(folder, 'door.sock'),
    method: 'POST',
    body: '{}',
  });

test('a reading reaches the daemon', async () => {
  const [method, path = ''] =
    [...readings()].find((call) => call.startsWith('POST '))?.split(' ') ?? [];
  expect(method).toBe('POST');
  expect((await ask(path)).status).toBe(200);
  expect(heard).toEqual([`POST ${path}`]);
  expect([...door.refused]).toEqual([]);
});

test('no call that changes a session reaches the daemon', async () => {
  const before = heard.length;
  const writes = Object.values(controlContract.endpoints).filter(
    (one) => one.effect !== 'read',
  );
  expect(writes.length).toBeGreaterThan(0);
  for (const { method, path } of writes) {
    const place = `/${controlContract.meta.prefix}${path}`;
    const response = await fetch(`http://localhost${place}`, {
      unix: join(folder, 'door.sock'),
      method,
    });
    expect([place, response.status]).toEqual([place, 403]);
  }
  expect(heard.length).toBe(before);
  expect(door.refused.size).toBe(
    new Set(writes.map((one) => `${one.method} ${one.path}`)).size,
  );
});
