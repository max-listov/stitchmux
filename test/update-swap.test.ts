import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InstallRefusal,
  installBundle,
  restoreBackup,
} from '../src/release/installBundle.ts';
import { fakeBundle } from './releaseFixture.ts';

function home(installed: string | null) {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-swap-'));
  const target = join(root, 'stitchmux.js');
  if (installed !== null) writeFileSync(target, installed);
  const candidate = (body: string) => {
    const path = join(
      mkdtempSync(join(tmpdir(), 'stitchmux-candidate-')),
      'stitchmux.js',
    );
    writeFileSync(path, body);
    return path;
  };
  return {
    root,
    target,
    candidate,
    [Symbol.dispose]: () => rmSync(root, { recursive: true }),
  };
}

test('of installations at the same time one runs, and the others are refused', async () => {
  using at = home(fakeBundle('1.0.0'));
  const slow = fakeBundle('1.1.0', "await Bun.sleep(500); console.log('current')");
  const candidate = at.candidate(slow);
  const outcomes = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      installBundle({ candidate, version: '1.1.0', target: at.target }),
    ),
  );
  const refused = outcomes.flatMap((one) =>
    one.status === 'rejected' ? [one.reason] : [],
  );
  expect(refused).toHaveLength(4);
  for (const reason of refused) {
    expect(reason).toBeInstanceOf(InstallRefusal);
    expect(String(reason)).toContain('another installation is running');
  }
  expect(readFileSync(at.target, 'utf8')).toBe(slow);
  expect(readFileSync(`${at.target}.bak`, 'utf8')).toBe(fakeBundle('1.0.0'));
  expect(existsSync(`${at.target}.update-lock`)).toBe(false);
});

test('an installation says what it did', async () => {
  using at = home(null);
  const install = (version: string) =>
    installBundle({
      candidate: at.candidate(fakeBundle(version)),
      version,
      target: at.target,
    });
  expect(await install('1.0.0')).toEqual({
    action: 'installed',
    fromVersion: null,
    toVersion: '1.0.0',
  });
  expect(await install('1.0.0')).toMatchObject({ action: 'noop', fromVersion: '1.0.0' });
  expect(await install('1.1.0')).toMatchObject({
    action: 'updated',
    fromVersion: '1.0.0',
  });
});

test('programs that could not be written put the previous bundle and its programs back', async () => {
  const write = (version: string) =>
    `await Bun.write(import.meta.dir + '/program', '${version}')`;
  const previous = fakeBundle('1.0.0', `${write('1.0.0')}; console.log('written')`);
  using at = home(previous);
  const failing = fakeBundle(
    '1.1.0',
    `${write('1.1.0')}; console.error('disk full'); process.exit(1)`,
  );
  await expect(
    installBundle({
      candidate: at.candidate(failing),
      version: '1.1.0',
      target: at.target,
    }),
  ).rejects.toThrow('disk full');
  expect(readFileSync(at.target, 'utf8')).toBe(previous);
  expect(readFileSync(join(at.root, 'program'), 'utf8')).toBe('1.0.0');
});

test('an interrupted first installation leaves nothing behind', async () => {
  using at = home(null);
  const stop = new AbortController();
  const slow = fakeBundle('1.0.0', "await Bun.sleep(300); console.log('written')");
  const running = installBundle({
    candidate: at.candidate(slow),
    version: '1.0.0',
    target: at.target,
    signal: stop.signal,
  });
  while (!existsSync(at.target)) await Bun.sleep(5);
  stop.abort(new Error('interrupted'));
  await expect(running).rejects.toThrow('interrupted');
  expect(readdirSync(at.root)).toEqual([]);
});

test('a failed rollback backup leaves the live bundle and candidate intact', async () => {
  using at = home(fakeBundle('1.0.0'));
  const candidate = at.candidate(fakeBundle('1.1.0'));
  mkdirSync(`${at.target}.bak`);
  await expect(
    installBundle({ candidate, version: '1.1.0', target: at.target }),
  ).rejects.toThrow();
  expect(readFileSync(at.target, 'utf8')).toBe(fakeBundle('1.0.0'));
  expect(readFileSync(candidate, 'utf8')).toBe(fakeBundle('1.1.0'));
  expect(existsSync(`${at.target}.update-lock`)).toBe(false);
});

test('a rollback reports a missing backup', async () => {
  using at = home(fakeBundle('1.0.0'));
  expect(await restoreBackup(at.target)).toBe(false);
});
