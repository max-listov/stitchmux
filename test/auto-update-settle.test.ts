import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { APP_BUNDLE } from '../src/config/paths.ts';
import { readReleaseCheck, writeReleaseCheck } from '../src/release/check.ts';
import { autoUpdateOnce, releaseSettled } from '../src/release/update.ts';
import { makeMachine, shortTempDir } from './helpers.ts';
import { fakeBundle, releaseKey, sealedRelease, serveRelease } from './releaseFixture.ts';

const MINUTE = 60_000;
const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

test('an unattended update waits until this machine has known the release for the settle time', () => {
  expect(releaseSettled(ago(3 * MINUTE), 600, NOW)).toBe(false);
  expect(releaseSettled(ago(10 * MINUTE - 1), 600, NOW)).toBe(false);
  expect(releaseSettled(ago(10 * MINUTE), 600, NOW)).toBe(true);
  expect(releaseSettled(ago(3 * MINUTE), 0, NOW)).toBe(true);
});

test('a release nobody knows the age of is held', () => {
  expect(releaseSettled(null, 600, NOW)).toBe(false);
  expect(releaseSettled('not a time', 600, NOW)).toBe(false);
});

const key = releaseKey();
let feed: ReturnType<typeof serveRelease> | undefined;
afterEach(() => {
  feed?.stop();
  rmSync(APP_BUNDLE, { force: true });
});

/** An installed bundle: without one the daemon is restoring, not updating. */
function installed(): void {
  mkdirSync(dirname(APP_BUNDLE), { recursive: true });
  writeFileSync(APP_BUNDLE, fakeBundle('0.0.1'));
}

/** A machine that follows a feed with one newer release, built an hour ago. */
async function follower() {
  const folder = await sealedRelease({
    version: '999.0.0',
    bundle: fakeBundle('999.0.0'),
    key,
    builtAt: new Date(Date.now() - 60 * MINUTE).toISOString(),
  });
  feed = serveRelease(() => folder);
  return makeMachine({
    stateDir: shortTempDir('stitchmux-settle-'),
    releaseUrl: feed.url,
    releaseAllowPrivateHosts: true,
    releaseTrustKeys: { 'test-key': key.publicKey },
    autoUpdate: true,
  });
}

const live = () => readFileSync(APP_BUNDLE, 'utf8');

test('the daemon holds a release it has just seen, however long ago it was built', async () => {
  installed();
  const machine = await follower();
  expect(await autoUpdateOnce(machine)).toBe(false);
  const first = readReleaseCheck(machine);
  expect(first).toMatchObject({ version: '999.0.0', ok: true });
  // The next look does not start the wait again.
  expect(await autoUpdateOnce(machine)).toBe(false);
  expect(readReleaseCheck(machine)?.seenAt).toBe(first?.seenAt ?? '');
  expect(feed?.requests).not.toContain('stitchmux.js');
  expect(live()).toBe(fakeBundle('0.0.1'));
});

test('the daemon takes a release it has known for the settle time', async () => {
  installed();
  const machine = await follower();
  await writeReleaseCheck(machine, {
    version: '999.0.0',
    builtAt: null,
    seenAt: new Date(Date.now() - 11 * MINUTE).toISOString(),
    checkedAt: new Date(Date.now() - MINUTE).toISOString(),
    ok: true,
  });
  expect(await autoUpdateOnce(machine)).toBe(true);
  expect(live()).toBe(fakeBundle('999.0.0'));
});

test('a version seen for the first time starts its own wait', async () => {
  installed();
  const machine = await follower();
  await writeReleaseCheck(machine, {
    version: '998.0.0',
    builtAt: null,
    seenAt: new Date(Date.now() - 60 * MINUTE).toISOString(),
    checkedAt: new Date(Date.now() - MINUTE).toISOString(),
    ok: true,
  });
  expect(await autoUpdateOnce(machine)).toBe(false);
  expect(live()).toBe(fakeBundle('0.0.1'));
});

test('a failed look keeps when the release was first seen', async () => {
  const machine = await follower();
  await autoUpdateOnce(machine);
  const { seenAt, builtAt } = readReleaseCheck(machine) ?? {};
  expect(seenAt).toBeString();
  feed?.stop();
  expect(await autoUpdateOnce(machine)).toBe(false);
  expect(readReleaseCheck(machine)).toMatchObject({ ok: false, seenAt, builtAt });
});

test('a bundle missing from disk is restored without waiting for the release to settle', async () => {
  const machine = await follower();
  expect(await autoUpdateOnce(machine)).toBe(true);
  expect(live()).toBe(fakeBundle('999.0.0'));
});
