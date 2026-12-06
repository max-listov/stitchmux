import { afterEach, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliBuildManifestSchema, cliSignatureAccepted, verifyCliManifest } from 'stitchkit/cli';
import { MachineConfigSchema, ReleaseSchema } from '../src/config/machineSchema.ts';
import { APP_BUNDLE } from '../src/config/paths.ts';
import { releaseDocument, stampReleaseDocument } from '../src/release/document.ts';
import { autoUpdateOnce, releaseSettled } from '../src/release/update.ts';
import { LOG_FILE } from '../src/util/log.ts';

const MINUTE = 60_000;
const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

test('an unattended update waits until the release is as old as the settle time', () => {
  expect(releaseSettled(ago(3 * MINUTE), 600, NOW)).toBe(false);
  expect(releaseSettled(ago(10 * MINUTE - 1), 600, NOW)).toBe(false);
  expect(releaseSettled(ago(10 * MINUTE), 600, NOW)).toBe(true);
  expect(releaseSettled(ago(3 * MINUTE), 0, NOW)).toBe(true);
});

test('a release that does not say when it was cut is not held', () => {
  expect(releaseSettled(undefined, 600, NOW)).toBe(true);
  expect(releaseSettled('not a time', 600, NOW)).toBe(true);
});

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  rmSync(APP_BUNDLE, { force: true });
});

/** An installed bundle: without one the daemon is restoring, not updating. */
function installed(): void {
  mkdirSync(dirname(APP_BUNDLE), { recursive: true });
  writeFileSync(APP_BUNDLE, '// installed\n');
}

/** A feed with one newer release cut `ageMs` ago; counts how often its bundle is asked for. */
function feed(ageMs: number) {
  const seen = { bundle: 0 };
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname, origin } = new URL(request.url);
      if (pathname === '/stitchmux.js') {
        seen.bundle += 1;
        return new Response('not a bundle');
      }
      return Response.json({
        version: '999.0.0',
        sha256: 'a'.repeat(64),
        url: `${origin}/stitchmux.js`,
        releasedAt: new Date(Date.now() - ageMs).toISOString(),
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/release.json`, seen };
}

const machine = (releaseUrl: string) =>
  MachineConfigSchema.parse({
    claudeBin: '/bin/true',
    tmuxBin: '/bin/true',
    projectsDir: '/tmp',
    rcPrefix: 'host-a',
    stateDir: process.env.STITCHMUX_STATE_DIR,
    bootLabel: 'stitchmux-test.service',
    releaseUrl,
    autoUpdate: true,
  });

const logged = (from: number) => readFileSync(LOG_FILE, 'utf8').slice(from);
const logSize = () => {
  try {
    return readFileSync(LOG_FILE, 'utf8').length;
  } catch {
    return 0;
  }
};

test('the daemon leaves a release cut a minute ago alone and says it is waiting', async () => {
  installed();
  const { url } = feed(MINUTE);
  const from = logSize();
  expect(await autoUpdateOnce(machine(url))).toBe(false);
  const lines = logged(from);
  expect(lines).toContain('auto-update waits for the release to settle');
  expect(lines).not.toContain('auto-update seen');
});

test('the daemon goes on to take a release older than the settle time', async () => {
  installed();
  const { url } = feed(11 * MINUTE);
  const from = logSize();
  // The feed's release is unsigned, so the take is refused at the signature — after the decision
  // this test is about: the release was seen and acted on, not held.
  expect(await autoUpdateOnce(machine(url))).toBe(false);
  const lines = logged(from);
  expect(lines).toContain('auto-update seen');
  expect(lines).not.toContain('auto-update waits for the release to settle');
});

test('a bundle missing from disk is restored without waiting for the release to settle', async () => {
  installed();
  rmSync(APP_BUNDLE, { force: true });
  const { url } = feed(MINUTE);
  const from = logSize();
  expect(await autoUpdateOnce(machine(url))).toBe(false);
  const lines = logged(from);
  expect(lines).toContain('bundle missing from disk');
  expect(lines).not.toContain('auto-update waits for the release to settle');
});

function makeEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return {
    publicKeyBase64: spki.subarray(spki.length - 32).toString('base64'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

test('stamping releasedAt at activation preserves Ed25519 signature and holds the full settle window after draft build delays', async () => {
  const { publicKeyBase64, privateKeyPem } = makeEd25519Keypair();
  const trust = { keys: { 'test-key': publicKeyBase64 } };
  const commit = '142ceae96239326aeb218198f9643bfa17d49b52';
  const builtAtMs = Date.now() - 8 * MINUTE;
  const builtAt = new Date(builtAtMs).toISOString();
  const publishedAtMs = Date.now();
  const publishedAt = new Date(publishedAtMs).toISOString();

  // Draft manifest cut 8 minutes before publication (e.g. during slow npm SDK visibility wait).
  const draftDoc = releaseDocument({
    version: '999.0.0',
    notes: 'canary settle test',
    url: 'https://example.test/releases/download/v999.0.0/stitchmux.js',
    bundle: new TextEncoder().encode('// bundle\n'),
    commit,
    builtAt,
    signing: { keyId: 'test-key', privateKey: privateKeyPem },
  });
  const draftRaw = `${JSON.stringify(draftDoc, null, 2)}\n`;

  // Negative control: without stamping at activation, 2 minutes into the 5-minute canary window
  // the 10-minute settle timer has already expired (8m + 2m = 10m).
  expect(
    releaseSettled(ReleaseSchema.parse(draftDoc).releasedAt, 600, publishedAtMs + 2 * MINUTE),
  ).toBe(true);

  // Stamping at activation keeps builtAt + Ed25519 signature intact while moving releasedAt to publish time.
  const stampedRaw = stampReleaseDocument(draftRaw, {
    version: '999.0.0',
    commit,
    releasedAt: publishedAt,
    trust,
  });
  const stampedParsed: unknown = JSON.parse(stampedRaw);
  const stampedRelease = ReleaseSchema.parse(stampedParsed);
  const stampedManifest = CliBuildManifestSchema.parse(stampedParsed);

  expect(stampedManifest.builtAt).toBe(builtAt);
  expect(stampedRelease.releasedAt).toBe(publishedAt);
  expect(
    cliSignatureAccepted(verifyCliManifest(stampedManifest, stampedManifest.signature, trust)),
  ).toBe(true);
  // Full 10-minute settle window now holds across the entire 5-minute canary window.
  expect(releaseSettled(stampedRelease.releasedAt, 600, publishedAtMs + 2 * MINUTE)).toBe(false);
  expect(releaseSettled(stampedRelease.releasedAt, 600, publishedAtMs + 5 * MINUTE)).toBe(false);
  expect(releaseSettled(stampedRelease.releasedAt, 600, publishedAtMs + 10 * MINUTE)).toBe(true);

  // Live autoUpdateOnce against the stamped manifest holds the update instead of fetching the bundle.
  installed();
  let bundleRequests = 0;
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/stitchmux.js') {
        bundleRequests += 1;
        return new Response('bundle');
      }
      return new Response(stampedRaw, { headers: { 'content-type': 'application/json' } });
    },
  });
  const from = logSize();
  expect(await autoUpdateOnce(machine(`http://127.0.0.1:${server.port}/release.json`))).toBe(false);
  expect(bundleRequests).toBe(0);
  expect(logged(from)).toContain('auto-update waits for the release to settle');
});

test('stampReleaseDocument refuses mismatched version/commit, untrusted signature, or releasedAt earlier than builtAt', async () => {
  const { publicKeyBase64, privateKeyPem } = makeEd25519Keypair();
  const otherKey = makeEd25519Keypair();
  const trust = { keys: { 'test-key': publicKeyBase64 } };
  const commit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const builtAt = '2026-12-02T12:00:00.000Z';
  const raw = JSON.stringify(
    releaseDocument({
      version: '1.2.3',
      notes: 'test',
      url: 'https://example.test/stitchmux.js',
      bundle: new TextEncoder().encode('// bundle\n'),
      commit,
      builtAt,
      signing: { keyId: 'test-key', privateKey: privateKeyPem },
    }),
  );

  expect(() =>
    stampReleaseDocument(raw, {
      version: '1.2.4',
      commit,
      releasedAt: '2026-12-02T12:08:00.000Z',
      trust,
    }),
  ).toThrow(/version/);

  expect(() =>
    stampReleaseDocument(raw, {
      version: '1.2.3',
      commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      releasedAt: '2026-12-02T12:08:00.000Z',
      trust,
    }),
  ).toThrow(/commit/);

  expect(() =>
    stampReleaseDocument(raw, {
      version: '1.2.3',
      commit,
      releasedAt: '2026-12-02T11:59:59.000Z',
      trust,
    }),
  ).toThrow(/cannot precede manifest builtAt/);

  expect(() =>
    stampReleaseDocument(raw, {
      version: '1.2.3',
      commit,
      releasedAt: 'not-a-timestamp',
      trust,
    }),
  ).toThrow();

  expect(() =>
    stampReleaseDocument(raw, {
      version: '1.2.3',
      commit,
      releasedAt: '2026-12-02T12:08:00.000Z',
      trust: { keys: { 'test-key': otherKey.publicKeyBase64 } },
    }),
  ).toThrow(/signature rejected/);

  // CLI entrypoint refuses manifests not signed by compiled RELEASE_KEYS without mutating disk.
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-stamp-cli-'));
  try {
    const manifestPath = join(dir, 'release.json');
    writeFileSync(manifestPath, raw);
    const proc = Bun.spawn(
      [
        process.execPath,
        'run',
        join(import.meta.dir, '..', 'scripts', 'release.ts'),
        '--stamp-released-at',
        manifestPath,
        '1.2.3',
        commit,
        '2026-12-02T12:08:00.000Z',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(1);
    expect(stderr).toContain('signature rejected');
    expect(readFileSync(manifestPath, 'utf8')).toBe(raw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CI activate job stamps releasedAt and uploads release.json before leaving draft', () => {
  const workflow = readFileSync(
    join(import.meta.dir, '..', '.github', 'workflows', 'ci.yml'),
    'utf8',
  );
  const activateSection = workflow.slice(workflow.indexOf('\n  activate:'));
  const downloadIdx = activateSection.indexOf('gh release download');
  const stampIdx = activateSection.indexOf('--stamp-released-at');
  const uploadIdx = activateSection.indexOf('gh release upload');
  const publishIdx = activateSection.indexOf('--draft=false');
  expect(downloadIdx).toBeGreaterThan(-1);
  expect(stampIdx).toBeGreaterThan(downloadIdx);
  expect(uploadIdx).toBeGreaterThan(stampIdx);
  expect(publishIdx).toBeGreaterThan(uploadIdx);
  expect(activateSection).toContain('--clobber');
});
