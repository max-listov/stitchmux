import { expect, test } from 'bun:test';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CliBuildManifestSchema, cliSignatureAccepted, verifyCliManifest } from 'stitchkit/cli';
import { buildBriefStatus } from '../src/commands/status.ts';
import { releaseDocument } from '../src/release/document.ts';
import { RELEASE_KEY_ID, RELEASE_KEYS, RELEASE_PUBLIC_KEY_SPKI_PEM } from '../src/release/trust.ts';
import { VERSION } from '../src/util/version.ts';

const ROOT = join(import.meta.dir, '..');
const INSTALL_SH = join(ROOT, 'scripts', 'install.sh');

test('scripts/install.sh embedded Ed25519 key matches src/release/trust.ts exactly', () => {
  const script = readFileSync(INSTALL_SH, 'utf8');
  const keyIdMatch = script.match(/^DEFAULT_RELEASE_KEY_ID="([^"]+)"$/m);
  const pemMatch = script.match(
    /^DEFAULT_RELEASE_PUBKEY_PEM='(-----BEGIN PUBLIC KEY-----\n[\s\S]*?\n-----END PUBLIC KEY-----)'$/m,
  );
  expect(keyIdMatch?.[1]).toBe(RELEASE_KEY_ID);
  expect(pemMatch?.[1]).toBe(RELEASE_PUBLIC_KEY_SPKI_PEM);

  // Verify the SPKI PEM decodes to the exact same 32-byte raw Ed25519 key in RELEASE_KEYS.
  const raw = Buffer.from(RELEASE_KEYS[RELEASE_KEY_ID] ?? '', 'base64');
  expect(raw.length).toBe(32);
  const derivedPem = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]),
    format: 'der',
    type: 'spki',
  })
    .export({ type: 'spki', format: 'pem' })
    .toString()
    .trim();
  expect(derivedPem).toBe(RELEASE_PUBLIC_KEY_SPKI_PEM);
});

test('releaseDocument signs install.sh inside manifest assets and passes verifyCliManifest', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const installBytes = readFileSync(INSTALL_SH);
  const bundleBytes = new TextEncoder().encode('console.log("ok");\n');

  const doc = releaseDocument({
    version: '1.2.3',
    notes: 'test',
    url: 'https://example.invalid/releases/download/v1.2.3/stitchmux.js',
    bundle: bundleBytes,
    commit: '0123456789abcdef',
    builtAt: '2026-11-29T10:00:00.000Z',
    installScript: {
      url: 'https://example.invalid/releases/download/v1.2.3/install.sh',
      bytes: installBytes,
    },
    signing: { keyId: 'test-key', privateKey: privPem },
  });
  const manifest = CliBuildManifestSchema.parse(doc);
  expect(
    cliSignatureAccepted(
      verifyCliManifest(manifest, manifest.signature, { keys: { 'test-key': pubPem } }),
    ),
  ).toBe(true);
  const installerAsset = manifest.assets.find(
    (a) => a.platform === 'installer' && a.arch === 'any',
  );
  expect(installerAsset?.sha256).toBe(
    new Bun.CryptoHasher('sha256').update(installBytes).digest('hex'),
  );
});

test('scripts/install.sh verifies Ed25519 signature, supports orchestrator flags, refuses tampering and rolls back on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-install-test-'));
  try {
    const releaseDir = join(dir, 'release');
    const homeDir = join(dir, 'home');
    const pubFile = join(dir, 'pubkey.pem');
    mkdirSync(releaseDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    writeFileSync(pubFile, pubPem, 'utf8');

    const fakeBundle = `#!/usr/bin/env bun
if (process.argv[2] === 'version') { console.log('stitchmux 1.2.3'); process.exit(0); }
if (process.argv[2] === 'install' && process.argv[3] === '--artifacts-only') { console.log('written'); process.exit(0); }
process.exit(0);
`;
    const bundleBytes = new TextEncoder().encode(fakeBundle);
    writeFileSync(join(releaseDir, 'stitchmux.js'), bundleBytes);

    const signedDoc = releaseDocument({
      version: '1.2.3',
      notes: 'signed test release',
      url: pathToFileURL(join(releaseDir, 'stitchmux.js')).href,
      bundle: bundleBytes,
      commit: 'deadbeef',
      builtAt: '2026-11-29T10:00:00.000Z',
      signing: { keyId: 'test-2026', privateKey: privPem },
    });
    writeFileSync(join(releaseDir, 'release.json'), JSON.stringify(signedDoc, null, 2));

    const runInstall = async (args: string[], extraEnv: Record<string, string> = {}) => {
      const proc = Bun.spawn(['bash', INSTALL_SH, ...args], {
        env: {
          ...process.env,
          HOME: homeDir,
          XDG_DATA_HOME: join(homeDir, '.local', 'share'),
          STITCHMUX_CONFIG: join(homeDir, '.config', 'stitchmux', 'machine.json'),
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          STITCHMUX_RELEASE_BASE_URL: pathToFileURL(releaseDir).href,
          STITCHMUX_ALLOW_LOCAL_URL: '1',
          STITCHMUX_SKIP_BOOT_UNIT: '1',
          ...extraEnv,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    };

    // 1. Non-interactive mode without --rc-prefix refuses with exit 2 (no silent 'local' fallback)
    const missingPrefix = await runInstall(['--pubkey', pubFile, '--no-install-bun', '--json']);
    expect(missingPrefix.code).toBe(2);

    // 2. --no-install-bun refuses with exit 2 when bun is absent
    const noBun = await runInstall(
      ['--pubkey', pubFile, '--no-install-bun', '--rc-prefix', 'host-a', '--json'],
      { PATH: '/usr/bin:/bin' },
    );
    expect(noBun.code).toBe(2);

    // 3. Version pin mismatch refuses with exit 3
    const wrongVer = await runInstall([
      '--version',
      '9.9.9',
      '--pubkey',
      pubFile,
      '--no-install-bun',
      '--rc-prefix',
      'host-a',
      '--json',
    ]);
    expect(wrongVer.code).toBe(3);

    // 4. Valid signed install succeeds with exit 0 and JSON output
    const ok = await runInstall([
      '--version',
      '1.2.3',
      '--pubkey',
      pubFile,
      '--no-install-bun',
      '--rc-prefix',
      'host-a',
      '--json',
    ]);
    expect(ok.code).toBe(0);
    const jsonLine = ok.stdout.trim().split('\n').at(-1) ?? '';
    expect(JSON.parse(jsonLine)).toMatchObject({
      tool: 'stitchmux',
      previousVersion: null,
      installedVersion: '1.2.3',
      changed: true,
      path: join(homeDir, '.local', 'bin', 'stitchmux'),
    });

    // 5. Conflicting --rc-prefix against existing machine.json refuses with exit 2
    mkdirSync(join(homeDir, '.config', 'stitchmux'), { recursive: true });
    writeFileSync(
      join(homeDir, '.config', 'stitchmux', 'machine.json'),
      JSON.stringify({ rcPrefix: 'host-a' }),
    );
    const conflict = await runInstall([
      '--version',
      '1.2.3',
      '--pubkey',
      pubFile,
      '--no-install-bun',
      '--rc-prefix',
      'host-b',
      '--json',
    ]);
    expect(conflict.code).toBe(2);

    // 6. Tampered signature refuses with exit 3 and preserves installed bundle
    const tampered = { ...signedDoc, version: '1.2.4' };
    writeFileSync(join(releaseDir, 'release.json'), JSON.stringify(tampered, null, 2));
    const badSig = await runInstall([
      '--pubkey',
      pubFile,
      '--no-install-bun',
      '--rc-prefix',
      'host-a',
      '--json',
    ]);
    expect(badSig.code).toBe(3);
    expect(
      readFileSync(join(homeDir, '.local', 'share', 'stitchmux', 'app', 'stitchmux.js'), 'utf8'),
    ).toBe(fakeBundle);

    // 7. Atomic rollback restores previous bundle when a new signed bundle fails artifact installation
    const failingBundle = `#!/usr/bin/env bun
if (process.argv[2] === 'install' && process.argv[3] === '--artifacts-only') { process.exit(1); }
`;
    const failingBytes = new TextEncoder().encode(failingBundle);
    writeFileSync(join(releaseDir, 'stitchmux.js'), failingBytes);
    const failingDoc = releaseDocument({
      version: '1.2.5',
      notes: 'failing artifacts',
      url: pathToFileURL(join(releaseDir, 'stitchmux.js')).href,
      bundle: failingBytes,
      commit: 'cafebabe',
      builtAt: '2026-11-29T10:05:00.000Z',
      signing: { keyId: 'test-2026', privateKey: privPem },
    });
    writeFileSync(join(releaseDir, 'release.json'), JSON.stringify(failingDoc, null, 2));
    const rolledBack = await runInstall([
      '--version',
      '1.2.5',
      '--pubkey',
      pubFile,
      '--no-install-bun',
      '--rc-prefix',
      'host-a',
      '--json',
    ]);
    expect(rolledBack.code).not.toBe(0);
    expect(
      readFileSync(join(homeDir, '.local', 'share', 'stitchmux', 'app', 'stitchmux.js'), 'utf8'),
    ).toBe(fakeBundle);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stitchmux status --brief --json returns deterministic lightweight host probe without session dump', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-brief-status-'));
  try {
    const cli = join(ROOT, 'src', 'cli.ts');
    const missingCfg = join(dir, 'absent-machine.json');
    const unconfigured = Bun.spawn([process.execPath, 'run', cli, 'status', '--brief', '--json'], {
      env: {
        ...process.env,
        STITCHMUX_CONFIG: missingCfg,
        STITCHMUX_STATE_DIR: join(dir, 'state'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out1, code1] = await Promise.all([
      new Response(unconfigured.stdout).text(),
      unconfigured.exited,
    ]);
    expect(code1).toBe(0);
    const parsed1 = JSON.parse(out1.trim()) as Record<string, unknown>;
    expect(parsed1).toMatchObject({
      version: VERSION,
      configured: false,
      rcPrefix: null,
    });
    expect(typeof parsed1.daemonState).toBe('string');
    expect(typeof parsed1.tmuxFound).toBe('boolean');
    expect(typeof parsed1.claudeFound).toBe('boolean');
    expect('sessions' in parsed1).toBe(false);

    // Configured machine.json returns rcPrefix and binary presence flags
    const fakeBin = join(dir, 'fake-claude');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeBin, 0o755);
    const cfg = join(dir, 'machine.json');
    writeFileSync(
      cfg,
      JSON.stringify({ rcPrefix: 'host-z', claudeBin: fakeBin, tmuxBin: join(dir, 'no-tmux') }),
    );
    const configured = Bun.spawn([process.execPath, 'run', cli, 'status', '--brief', '--json'], {
      env: { ...process.env, STITCHMUX_CONFIG: cfg, STITCHMUX_STATE_DIR: join(dir, 'state') },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out2, code2] = await Promise.all([
      new Response(configured.stdout).text(),
      configured.exited,
    ]);
    expect(code2).toBe(0);
    expect(JSON.parse(out2.trim())).toMatchObject({
      version: VERSION,
      configured: true,
      rcPrefix: 'host-z',
      tmuxFound: false,
      claudeFound: true,
    });

    // Direct helper check
    expect((await buildBriefStatus()).version).toBe(VERSION);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
