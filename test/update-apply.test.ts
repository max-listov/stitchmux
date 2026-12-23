import { afterAll, beforeEach, expect, test } from 'bun:test';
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
import { dirname, join } from 'node:path';
import { sealReleaseSet } from '../scripts/installer/releaseSet.ts';
import { APP_BUNDLE } from '../src/config/paths.ts';
import { product } from '../src/product.ts';
import { restoreBackup } from '../src/release/installBundle.ts';
import { folderFiles } from '../src/release/releaseFiles.ts';
import { type ReleaseSet, readReleaseSet } from '../src/release/releaseSet.ts';
import { RELEASE_KEY_ID, releaseKeys } from '../src/release/trust.ts';
import { applyRelease, fetchRelease } from '../src/release/update.ts';
import { makeMachine } from './helpers.ts';
import { fakeBundle, releaseKey, sealedRelease, serveRelease } from './releaseFixture.ts';

// The real update path against a signed release served over HTTP. Loopback is a private host, so the
// machine allows it and trusts its own key, the way a self-hosted feed does.
const ours = releaseKey();
const theirs = releaseKey();
let folder = '';
const feed = serveRelease(() => folder);
afterAll(() => feed.stop());

const machine = makeMachine({
  releaseUrl: feed.url,
  releaseAllowPrivateHosts: true,
  releaseTrustKeys: { 'test-key': ours.publicKey },
});
const live = () => readFileSync(APP_BUNDLE, 'utf8');
const sha256 = (text: string) =>
  new Bun.CryptoHasher('sha256').update(text).digest('hex');

async function published(version: string, bundle = fakeBundle(version), key = ours) {
  folder = await sealedRelease({ version, bundle, key });
  return await fetchRelease(machine, feed.url);
}

function proven(release: ReleaseSet | string): ReleaseSet {
  if (typeof release === 'string') throw new Error(release);
  return release;
}

beforeEach(() => {
  rmSync(dirname(APP_BUNDLE), { recursive: true, force: true });
  mkdirSync(dirname(APP_BUNDLE), { recursive: true });
  writeFileSync(APP_BUNDLE, fakeBundle('1.0.0'));
  feed.requests.length = 0;
});

test('an update installs the release, keeps the predecessor and rolls back to it', async () => {
  const next = proven(await published('1.1.0'));
  expect(await applyRelease(next)).toBeNull();
  expect(live()).toBe(fakeBundle('1.1.0'));
  expect(readFileSync(`${APP_BUNDLE}.bak`, 'utf8')).toBe(fakeBundle('1.0.0'));
  expect(readFileSync(`${APP_BUNDLE}.bak.sha256`, 'utf8')).toBe(
    sha256(fakeBundle('1.0.0')),
  );

  // Installing the same release again must not overwrite the backup with the live bundle.
  expect(await applyRelease(next)).toBeNull();
  expect(readFileSync(`${APP_BUNDLE}.bak`, 'utf8')).toBe(fakeBundle('1.0.0'));

  expect(await restoreBackup(APP_BUNDLE)).toBe(true);
  expect(live()).toBe(fakeBundle('1.0.0'));
});

test('a machine follows a release by any address beside its files', async () => {
  await published('1.1.0');
  const release = await fetchRelease(machine, new URL('any-name.json', feed.url).href);
  expect(proven(release).manifest.version).toBe('1.1.0');
});

test('a release not signed by a trusted key is refused before its bundle is asked for', async () => {
  expect(await published('1.1.0', fakeBundle('1.1.0'), theirs)).toContain(
    'its signature is not by a key StitchMux trusts',
  );
  rmSync(join(folder, 'SHA256SUMS.sig'));
  expect(await fetchRelease(machine, feed.url)).toContain(
    'SHA256SUMS.sig answers HTTP 404',
  );
  expect(feed.requests).not.toContain('stitchmux.js');
});

test('a manifest changed after signing is refused', async () => {
  await published('1.1.0');
  const path = join(folder, 'manifest.json');
  writeFileSync(path, readFileSync(path, 'utf8').replace('1.1.0', '6.6.6'));
  expect(await fetchRelease(machine, feed.url)).toContain(
    'manifest.json has the checksum',
  );
});

test('a bundle that is not the published one is refused before anything is replaced', async () => {
  const release = proven(await published('1.1.0'));
  writeFileSync(join(folder, 'stitchmux.js'), fakeBundle('1.1.1'));
  expect(await applyRelease(release)).toContain('stitchmux.js has the checksum');
  expect(live()).toBe(fakeBundle('1.0.0'));
});

test('a release in a folder is refused for any damaged file in it', async () => {
  await published('1.1.0');
  const read = () =>
    readReleaseSet({ files: folderFiles(folder), publicKeys: [ours.publicKey] });
  expect((await read()).manifest.version).toBe('1.1.0');
  writeFileSync(join(folder, 'install.sh'), '#!/bin/sh\necho other\n');
  await expect(read()).rejects.toThrow('install.sh has the checksum');
});

test('a bundle that does not report its version never replaces the live one', async () => {
  const lying = proven(await published('1.1.0', fakeBundle('6.6.6')));
  expect(await applyRelease(lying)).toContain('preflight failed');
  expect(live()).toBe(fakeBundle('1.0.0'));
  expect(existsSync(`${APP_BUNDLE}.bak`)).toBe(false);
  // Nothing of the candidate is left beside the live bundle.
  expect(
    readdirSync(dirname(APP_BUNDLE)).filter((f) => !f.endsWith('.update-lock')),
  ).toEqual(['stitchmux.js']);
});

test('an older release is installed only when a person asks for it', async () => {
  const older = proven(await published('0.9.0'));
  expect(await applyRelease(older)).toBe('1.0.0 is installed; 0.9.0 is older');
  expect(live()).toBe(fakeBundle('1.0.0'));
  expect(await applyRelease(older, true)).toBeNull();
  expect(live()).toBe(fakeBundle('0.9.0'));
});

test('a rollback refuses a backup that is not the one it recorded', async () => {
  expect(await applyRelease(proven(await published('1.1.0')))).toBeNull();
  writeFileSync(`${APP_BUNDLE}.bak`, fakeBundle('0.0.1'));
  await expect(restoreBackup(APP_BUNDLE)).rejects.toThrow(
    'is not the bundle that was replaced',
  );
  expect(live()).toBe(fakeBundle('1.1.0'));
});

test('a machine trusts the compiled keys and only its own beside them', () => {
  const compiled = Object.values(product.publicKeys);
  // The one that signs and a spare: with a single key, losing it would end every update.
  expect(product.publicKeys[RELEASE_KEY_ID]).toBeDefined();
  expect(new Set(compiled).size).toBe(2);
  expect(releaseKeys(makeMachine())).toEqual(compiled);
  expect(releaseKeys(machine)).toEqual([...compiled, ours.publicKey]);
});

test('a release signed with either trusted key is accepted, one signed with a third is not', async () => {
  const spare = releaseKey();
  const publicKeys = [ours.publicKey, spare.publicKey];
  const signedWith = async (key: typeof ours) => {
    folder = await sealedRelease({ version: '1.1.0', bundle: fakeBundle('1.1.0'), key });
    return await readReleaseSet({ files: folderFiles(folder), publicKeys });
  };
  expect((await signedWith(ours)).manifest.version).toBe('1.1.0');
  expect((await signedWith(spare)).manifest.version).toBe('1.1.0');
  await expect(signedWith(theirs)).rejects.toThrow('not by a key StitchMux trusts');
});

test('a release is sealed with the signing key while the private half of the spare is elsewhere', async () => {
  const publicKeys = { signing: ours.publicKey, spare: theirs.publicKey };
  const seal = async (signingKey: string) => {
    folder = mkdtempSync(join(tmpdir(), 'stitchmux-release-'));
    writeFileSync(join(folder, 'stitchmux.js'), fakeBundle('1.2.0'));
    writeFileSync(join(folder, 'install.sh'), '#!/bin/sh\n');
    const trust = { keyId: 'signing', publicKeys };
    await sealReleaseSet({ folder, version: '1.2.0', signingKey, trust });
  };
  await seal(ours.privateKey);
  const read = (keys: string[]) =>
    readReleaseSet({ files: folderFiles(folder), publicKeys: keys, version: '1.2.0' });
  expect((await read(Object.values(publicKeys))).manifest.version).toBe('1.2.0');
  await expect(read([theirs.publicKey])).rejects.toThrow('not by a key StitchMux trusts');
  await expect(seal(theirs.privateKey)).rejects.toThrow(
    'the private key of signing was not given',
  );
});
