import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  antigravityFileAccount,
  antigravityFileAccountDigest,
  antigravityHasTokenFile,
} from '../src/agent/antigravity/account.ts';
import {
  antigravityModelsFromConfigOptions,
  probeAntigravityHostModels,
  writeAntigravityCatalog,
} from '../src/agent/antigravity/catalog.ts';
import {
  antigravityManagedExtraEnv,
  buildAntigravityProcessEnv,
  isAntigravityStrippedEnvKey,
  resolveAntigravityLinuxCaBundle,
} from '../src/agent/antigravity/envHygiene.ts';
import {
  antigravityManagedPath,
  canonicalAntigravityRoot,
  readManagedFileUtf8,
} from '../src/agent/antigravity/managedPath.ts';
import {
  antigravityLaunchOptions,
  selectAntigravityProfile,
} from '../src/agent/antigravity/namedProfiles.ts';
import {
  probeAntigravityAcpHelp,
  readAntigravityVersion,
  resetAntigravityVersionMemoryCache,
} from '../src/agent/antigravity/preflight.ts';
import {
  classifyAntigravityRuntimeCause,
  formatAntigravityRuntimeFailure,
} from '../src/agent/antigravity/process.ts';
import {
  cleanupAntigravityProbeSessions,
  snapshotAntigravityConversationDbs,
} from '../src/agent/antigravity/sessionFiles.ts';
import { parseAntigravityTranscript } from '../src/agent/antigravity/transcript.ts';
import { createFullTranscriptLookup } from '../src/agent/antigravity/userInput.ts';
import { CACHE_DIR } from '../src/config/paths.ts';
import { probeAntigravity } from '../src/quota/probeAntigravity.ts';
import { probeClaude } from '../src/quota/probeClaude.ts';
import { buildSessionProcessSandboxSpec } from '../src/runtime/processSandbox.ts';
import { makeMachine, makeSession } from './helpers.ts';

function withPatchedEnv<T>(
  patch: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function encodeVarint(value: number): Uint8Array {
  const out: number[] = [];
  let n = value;
  do {
    let byte = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Uint8Array.from(out);
}

function encodeLengthField(field: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint(field * 8 + 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function encodeStringField(field: number, value: string): Uint8Array {
  return encodeLengthField(field, new TextEncoder().encode(value));
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function encodeTrajectoryMetadata(opts: {
  sessionId?: string;
  nestedWorkspaces?: readonly string[];
  workspaceUris?: readonly string[];
}): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const uri of opts.nestedWorkspaces ?? []) {
    parts.push(encodeLengthField(1, encodeStringField(1, uri)));
  }
  if (opts.sessionId !== undefined) {
    parts.push(encodeStringField(6, opts.sessionId));
  }
  for (const uri of opts.workspaceUris ?? []) {
    parts.push(encodeStringField(7, uri));
  }
  return concatBytes(parts);
}

function writeConversationDb(dbPath: string, blobs: readonly Uint8Array[]): void {
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
    const insert = db.query('INSERT INTO trajectory_metadata_blob (data) VALUES (?1)');
    for (const blob of blobs) {
      insert.run(blob);
    }
  } finally {
    db.close();
  }
}

test('env hygiene: launch options, sandbox allowlist, Linux CA fallback, and process env builder', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-agy-env-hygiene-')));
  const defaultDir = join(root, '.gemini', 'antigravity-cli');
  const namedDir = join(root, '.gemini', 'antigravity-cli-2');
  const workspace = join(root, 'workspace');
  const stateDir = join(root, 'state');
  mkdirSync(defaultDir, { recursive: true });
  mkdirSync(namedDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const m = makeMachine({
    stateDir,
    antigravityDataDir: defaultDir,
    antigravityProfiles: { two: { dataDir: namedDir } },
  });
  const session = makeSession({
    name: 'agy-sandbox',
    dir: workspace,
    agent: 'antigravity',
  });

  try {
    const defaultLaunch = antigravityLaunchOptions(m, undefined, root);
    expect(defaultLaunch.extraEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(defaultLaunch.extraEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();

    const binding = selectAntigravityProfile(m, 'two', { home: root });
    const namedLaunch = antigravityLaunchOptions(m, binding, root);
    expect(namedLaunch.extraEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(namedLaunch.extraEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');

    // Sandbox base allowlist preserves AGY_CLI_DISABLE_AUTO_UPDATE without needing extraEnvKeys.
    const spec = buildSessionProcessSandboxSpec(m, session, {
      profile: 'workspace-strict',
      executable: process.execPath,
    });
    expect(spec.envAllowlist).toContain('AGY_CLI_DISABLE_AUTO_UPDATE');
    expect(spec.envAllowlist).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE');

    // Linux CA fallback sets SSL_CERT_FILE only on Linux when neither SSL_CERT_FILE nor SSL_CERT_DIR is set.
    expect(
      resolveAntigravityLinuxCaBundle(
        {},
        'linux',
        (p) => p === '/etc/ssl/certs/ca-certificates.crt',
      ),
    ).toBe('/etc/ssl/certs/ca-certificates.crt');
    expect(
      resolveAntigravityLinuxCaBundle(
        { SSL_CERT_FILE: '/custom/ca.pem' },
        'linux',
        () => true,
      ),
    ).toBeNull();
    expect(
      resolveAntigravityLinuxCaBundle(
        { SSL_CERT_DIR: '/custom/certs' },
        'linux',
        () => true,
      ),
    ).toBeNull();
    expect(resolveAntigravityLinuxCaBundle({}, 'darwin', () => true)).toBeNull();

    expect(
      antigravityManagedExtraEnv({
        forceFileStorage: true,
        ambient: {},
        platform: 'linux',
        fileExists: (p) => p === '/etc/pki/tls/certs/ca-bundle.crt',
      }),
    ).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      SSL_CERT_FILE: '/etc/pki/tls/certs/ca-bundle.crt',
    });

    // Linux host SSL_CERT_FILE / SSL_CERT_DIR are forwarded explicitly (not dropped by StitchKit).
    expect(
      antigravityManagedExtraEnv({
        ambient: { SSL_CERT_FILE: '/custom/host-ca.pem' },
        platform: 'linux',
        fileExists: () => true,
      }),
    ).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      SSL_CERT_FILE: '/custom/host-ca.pem',
    });
    expect(
      antigravityManagedExtraEnv({
        ambient: { SSL_CERT_DIR: '/custom/host-certs' },
        platform: 'linux',
        fileExists: () => true,
      }),
    ).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      SSL_CERT_DIR: '/custom/host-certs',
    });
    expect(
      antigravityManagedExtraEnv({
        ambient: {
          SSL_CERT_FILE: '/custom/host-ca.pem',
          SSL_CERT_DIR: '/custom/host-certs',
        },
        platform: 'linux',
        fileExists: () => true,
      }),
    ).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      SSL_CERT_FILE: '/custom/host-ca.pem',
      SSL_CERT_DIR: '/custom/host-certs',
    });
    // Negative control: non-Linux does not inject SSL_CERT_FILE / SSL_CERT_DIR into extra env.
    expect(
      antigravityManagedExtraEnv({
        ambient: {
          SSL_CERT_FILE: '/custom/host-ca.pem',
          SSL_CERT_DIR: '/custom/host-certs',
        },
        platform: 'darwin',
        fileExists: () => true,
      }),
    ).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    });

    // Canonical isAntigravityStrippedEnvKey matches explicit keys and prefix families.
    expect(isAntigravityStrippedEnvKey('GEMINI_CUSTOM_FLAG')).toBe(true);
    expect(isAntigravityStrippedEnvKey('google_custom_var')).toBe(true);
    expect(isAntigravityStrippedEnvKey('GCLOUD_CUSTOM_OPT')).toBe(true);
    expect(isAntigravityStrippedEnvKey('CHROME_CRASHPAD_PIPE_NAME')).toBe(true);
    expect(isAntigravityStrippedEnvKey('SAFE_VAR')).toBe(false);

    // buildAntigravityProcessEnv strips ambient Google/Gemini/Gcloud/Chrome vars and applies overlay last.
    const built = buildAntigravityProcessEnv({
      baseEnv: {
        PATH: '/usr/bin',
        GEMINI_API_KEY: 'ambient-gemini',
        GEMINI_CUSTOM_FLAG: 'ambient-gemini-custom',
        GOOGLE_CLOUD_PROJECT: 'ambient-project',
        GOOGLE_CUSTOM_VAR: 'ambient-google-custom',
        GCLOUD_PROJECT: 'ambient-gcloud',
        GCLOUD_CUSTOM_OPT: 'ambient-gcloud-custom',
        CHROME_CRASHPAD_PIPE_NAME: '/tmp/crashpad',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
        SAFE_VAR: 'keep-me',
      },
      forceFileStorage: true,
      overlay: { GOOGLE_CLOUD_PROJECT: 'explicit-overlay' },
      platform: 'darwin',
    });
    expect(built.GEMINI_API_KEY).toBeUndefined();
    expect(built.GEMINI_CUSTOM_FLAG).toBeUndefined();
    expect(built.GOOGLE_CUSTOM_VAR).toBeUndefined();
    expect(built.GCLOUD_PROJECT).toBeUndefined();
    expect(built.GCLOUD_CUSTOM_OPT).toBeUndefined();
    expect(built.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
    expect(built.SAFE_VAR).toBe('keep-me');
    expect(built.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(built.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(built.GOOGLE_CLOUD_PROJECT).toBe('explicit-overlay');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('quota/probe.ts sanitizes Antigravity env before envFile while preserving Claude Vertex AI env', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-quota-env-')));
  const agDir = join(root, 'ag-profile');
  const agEnvDump = join(root, 'ag-env.json');
  const agEnvOverlayDump = join(root, 'ag-env-overlay.json');
  const claudeEnvDump = join(root, 'claude-env.json');
  const envFile = join(root, 'session.env');
  mkdirSync(agDir, { recursive: true });
  writeFileSync(
    join(agDir, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'stub' },
      auth_method: 'consumer',
      id_token_email: 'agent-a@example.test',
    }),
  );
  writeFileSync(
    envFile,
    'GOOGLE_CLOUD_PROJECT=overlay-project\nAGY_CLI_DISABLE_AUTO_UPDATE=false\n',
  );

  const makeFakeAgy = (name: string, dumpPath: string) => {
    const bin = join(root, name);
    writeFileSync(
      bin,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify(process.env));
console.log(JSON.stringify({
  status: 'SUCCESS',
  num_turns: 0,
  conversation_id: '',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
}));
`,
      { mode: 0o755 },
    );
    return bin;
  };

  const fakeAgy = makeFakeAgy('agy-plain', agEnvDump);
  const fakeAgyOverlay = makeFakeAgy('agy-overlay', agEnvOverlayDump);
  const fakeClaude = join(root, 'claude-fake');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(claudeEnvDump)}, JSON.stringify(process.env));
console.log(JSON.stringify({
  loggedIn: true,
  authMethod: 'vertex',
  apiProvider: 'vertex',
  email: 'vertex-user@example.test',
}));
`,
    { mode: 0o755 },
  );

  try {
    await withPatchedEnv(
      {
        GEMINI_API_KEY: 'ambient-gemini-key',
        GEMINI_CUSTOM_FLAG: 'ambient-gemini-custom',
        GOOGLE_CLOUD_PROJECT: 'ambient-vertex-project',
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/vertex-creds.json',
        GCLOUD_PROJECT: 'ambient-gcloud',
        GCLOUD_CUSTOM_OPT: 'ambient-gcloud-custom',
        CHROME_CRASHPAD_PIPE_NAME: '/tmp/crashpad-pipe',
        AGY_CLI_DISABLE_AUTO_UPDATE: undefined,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: undefined,
      },
      async () => {
        const mAgy = makeMachine({ antigravityBin: fakeAgy, antigravityDataDir: agDir });
        const agRes = await probeAntigravity(mAgy, {
          provider: 'antigravity',
          key: `antigravity:${agDir}`,
          home: agDir,
          envFile: null,
        });
        expect(agRes.ok).toBe(true);
        const capturedAg = z
          .record(z.string(), z.string())
          .parse(JSON.parse(readFileSync(agEnvDump, 'utf8')));
        expect(capturedAg.GEMINI_API_KEY).toBeUndefined();
        expect(capturedAg.GEMINI_CUSTOM_FLAG).toBeUndefined();
        expect(capturedAg.GOOGLE_CLOUD_PROJECT).toBeUndefined();
        expect(capturedAg.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
        expect(capturedAg.GCLOUD_PROJECT).toBeUndefined();
        expect(capturedAg.GCLOUD_CUSTOM_OPT).toBeUndefined();
        expect(capturedAg.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
        expect(capturedAg.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
        expect(capturedAg.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');

        // Explicit target.envFile overlays apply AFTER Antigravity stripping and managed extra env.
        const mAgyOverlay = makeMachine({
          antigravityBin: fakeAgyOverlay,
          antigravityDataDir: agDir,
        });
        const agOverlayRes = await probeAntigravity(mAgyOverlay, {
          provider: 'antigravity',
          key: `antigravity:${agDir}`,
          home: agDir,
          envFile,
        });
        expect(agOverlayRes.ok).toBe(true);
        const capturedOverlay = z
          .record(z.string(), z.string())
          .parse(JSON.parse(readFileSync(agEnvOverlayDump, 'utf8')));
        expect(capturedOverlay.GOOGLE_CLOUD_PROJECT).toBe('overlay-project');
        expect(capturedOverlay.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('false');
        expect(capturedOverlay.GEMINI_API_KEY).toBeUndefined();

        // Negative control: Claude Vertex AI keeps ambient GOOGLE_*/GCLOUD_* and does not get AGY env.
        const mClaude = makeMachine({ claudeBin: fakeClaude });
        const claudeRes = await probeClaude(mClaude, {
          provider: 'claude',
          key: 'claude:default',
          home: null,
          envFile: null,
        });
        expect(claudeRes.ok).toBe(true);
        const capturedClaude = z
          .record(z.string(), z.string())
          .parse(JSON.parse(readFileSync(claudeEnvDump, 'utf8')));
        expect(capturedClaude.GOOGLE_CLOUD_PROJECT).toBe('ambient-vertex-project');
        expect(capturedClaude.GOOGLE_APPLICATION_CREDENTIALS).toBe(
          '/tmp/vertex-creds.json',
        );
        expect(capturedClaude.GCLOUD_PROJECT).toBe('ambient-gcloud');
        expect(capturedClaude.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('managedPath and account.ts allow ancestor symlinks (/var -> /private/var) while rejecting symlinks inside dataDir', () => {
  // Keep raw tmpdir() path so macOS exercises `/var` -> `/private/var` above `dataDir`.
  const rawRoot = mkdtempSync(join(tmpdir(), 'stitchmux-agy-managed-'));
  const realRoot = realpathSync(rawRoot);
  const dataDir = join(rawRoot, 'profile');
  const aliasRoot = join(rawRoot, 'alias-profile');
  const outsideDir = join(rawRoot, 'outside');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(dataDir, aliasRoot);

  const tokenPayload = JSON.stringify({
    token: { access_token: 'secret-never-logged' },
    auth_method: 'consumer',
    id_token_email: 'agent-safe@example.test',
  });
  const tokenPath = join(dataDir, 'antigravity-oauth-token');
  const outsideTokenPath = join(outsideDir, 'stolen-token');
  writeFileSync(tokenPath, tokenPayload);
  writeFileSync(outsideTokenPath, tokenPayload);

  try {
    // Positive controls: raw macOS `/var/...` path and symlinked ancestor root both resolve cleanly.
    expect(canonicalAntigravityRoot(dataDir)).toBe(join(realRoot, 'profile'));
    expect(antigravityManagedPath(dataDir, ['antigravity-oauth-token'], 'file')).toBe(
      join(realRoot, 'profile', 'antigravity-oauth-token'),
    );
    expect(antigravityManagedPath(aliasRoot, ['antigravity-oauth-token'], 'file')).toBe(
      join(realRoot, 'profile', 'antigravity-oauth-token'),
    );
    expect(antigravityFileAccount(dataDir)?.label).toBe('agent-safe@example.test');
    expect(antigravityFileAccount(aliasRoot)?.label).toBe('agent-safe@example.test');
    expect(antigravityHasTokenFile(dataDir)).toBe(true);
    expect(antigravityFileAccountDigest(dataDir)).toMatch(/^[a-f0-9]{64}$/);

    // Negative controls: traversal and malformed segments fail closed.
    expect(
      antigravityManagedPath(dataDir, ['..', 'outside', 'stolen-token'], 'file'),
    ).toBeNull();
    expect(antigravityManagedPath(dataDir, ['nested/token'], 'file')).toBeNull();
    expect(antigravityManagedPath(dataDir, [''], 'file')).toBeNull();

    // Negative control: replacing the token file with a symlink inside dataDir fails closed
    // immediately (even after the regular file was cached).
    unlinkSync(tokenPath);
    symlinkSync(outsideTokenPath, tokenPath);
    expect(
      antigravityManagedPath(dataDir, ['antigravity-oauth-token'], 'file'),
    ).toBeNull();
    expect(antigravityFileAccount(dataDir)).toBeNull();
    expect(antigravityHasTokenFile(dataDir)).toBe(false);
    expect(antigravityFileAccountDigest(dataDir)).toBeUndefined();
  } finally {
    rmSync(realRoot, { recursive: true, force: true });
  }
});

test('preflight readAntigravityVersion invalidates on symlink retarget, rebuilds legacy disk cache, sanitizes env, and probeAntigravityAcpHelp works', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-agy-preflight-')));
  const dirV1 = join(root, 'v1');
  const dirV2 = join(root, 'v2');
  const binDir = join(root, 'bin');
  const envDump = join(root, 'version-env.json');
  const helpEnvDump = join(root, 'help-env.json');
  mkdirSync(dirV1, { recursive: true });
  mkdirSync(dirV2, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const makeAgy = (targetPath: string, version: string) => {
    // Keep both scripts identical in byte length so only realPath/inode distinguishes them when mtimes match.
    writeFileSync(
      targetPath,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  writeFileSync(${JSON.stringify(envDump)}, JSON.stringify(process.env));
  console.log(${JSON.stringify(version)});
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--help') {
  writeFileSync(${JSON.stringify(helpEnvDump)}, JSON.stringify(process.env));
  console.log('Usage: agy acp --stdio');
  process.exit(0);
}
process.exit(2);
`,
      { mode: 0o755 },
    );
  };

  const binV1 = join(dirV1, 'agy');
  const binV2 = join(dirV2, 'agy');
  const linkBin = join(binDir, 'agy');
  makeAgy(binV1, '1.5.18');
  makeAgy(binV2, '1.5.19');
  const fixedTime = new Date('2026-12-01T00:00:00.000Z');
  utimesSync(binV1, fixedTime, fixedTime);
  utimesSync(binV2, fixedTime, fixedTime);
  expect(statSync(binV1).size).toBe(statSync(binV2).size);
  symlinkSync(binV1, linkBin);

  const failingHelpBin = join(root, 'agy-bad-help');
  writeFileSync(failingHelpBin, '#!/bin/sh\necho "acp unsupported" >&2\nexit 1\n', {
    mode: 0o755,
  });

  const timeoutHelpBin = join(root, 'agy-slow-help');
  writeFileSync(timeoutHelpBin, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });

  try {
    await withPatchedEnv(
      {
        GEMINI_API_KEY: 'ambient-leak',
        GOOGLE_CLOUD_PROJECT: 'ambient-proj',
      },
      async () => {
        resetAntigravityVersionMemoryCache();
        expect(await readAntigravityVersion(linkBin)).toEqual({
          ok: true,
          version: '1.5.18',
        });

        // probeVersionOnce runs in sanitized Antigravity env.
        const verEnv = z
          .record(z.string(), z.string())
          .parse(JSON.parse(readFileSync(envDump, 'utf8')));
        expect(verEnv.GEMINI_API_KEY).toBeUndefined();
        expect(verEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined();
        expect(verEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');

        // Retarget symlink to v2 (same size + same mtime): cache invalidates immediately without clearing memory.
        unlinkSync(linkBin);
        symlinkSync(binV2, linkBin);
        expect(await readAntigravityVersion(linkBin)).toEqual({
          ok: true,
          version: '1.5.19',
        });

        // Legacy disk cache format (`mtimeMs:size`) misses cleanly and is rebuilt without throwing.
        const cacheFile = join(CACHE_DIR, 'antigravity-version-cache.json');
        const v2Stat = statSync(binV2);
        writeFileSync(
          cacheFile,
          JSON.stringify({
            [linkBin]: { stamp: `${v2Stat.mtimeMs}:${v2Stat.size}`, version: '1.5.14' },
          }),
          { mode: 0o600 },
        );
        resetAntigravityVersionMemoryCache();
        expect(await readAntigravityVersion(linkBin)).toEqual({
          ok: true,
          version: '1.5.19',
        });
        const rebuilt = z
          .record(z.string(), z.looseObject({ stamp: z.string(), version: z.string() }))
          .parse(JSON.parse(readFileSync(cacheFile, 'utf8')));
        expect(rebuilt[linkBin]?.version).toBe('1.5.19');
        expect(rebuilt[linkBin]?.stamp).toContain(binV2);

        // Diagnostic probeAntigravityAcpHelp positive & negative controls.
        const helpOk = await probeAntigravityAcpHelp(linkBin);
        expect(helpOk).toEqual({ ok: true, stdout: 'Usage: agy acp --stdio\n' });
        const helpEnv = z
          .record(z.string(), z.string())
          .parse(JSON.parse(readFileSync(helpEnvDump, 'utf8')));
        expect(helpEnv.GEMINI_API_KEY).toBeUndefined();
        expect(helpEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');

        expect(await probeAntigravityAcpHelp(failingHelpBin)).toEqual({
          ok: false,
          reason: 'exec-failed',
          detail: 'acp unsupported',
        });
        expect(await probeAntigravityAcpHelp(timeoutHelpBin, 150)).toMatchObject({
          ok: false,
          reason: 'timeout',
        });
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('classifyAntigravityRuntimeCause and formatAntigravityRuntimeFailure classify fatal causes without leaking secrets', () => {
  const cases: readonly [Error, RegExp][] = [
    [new Error('socket(AF_INET6) failed: address family not supported'), /IPv6/i],
    [
      new Error('startup failed', {
        cause: new Error('enforce_kernel_ipv6_support returned non-zero'),
      }),
      /IPv6/i,
    ],
    [new Error('FATAL\npage-size.cc:142 unsupported 16KiB host pages'), /4KiB/i],
    [
      new Error('ImportError: python-socks is required for socks5 proxy'),
      /python-socks/i,
    ],
    [
      new Error(
        'RPC error: SUBSCRIPTION_REQUIRED Bearer secret-token-99999 at /Users/user/x.json',
      ),
      /subscription is required/i,
    ],
    [new Error('OAuth failed: No browser is available here'), /browser/i],
  ];

  for (const [err, pattern] of cases) {
    const cause = classifyAntigravityRuntimeCause(err);
    expect(cause).not.toBeNull();
    expect(cause ?? '').toMatch(pattern);
    const formatted = formatAntigravityRuntimeFailure('agent-a', err);
    expect(formatted).toMatch(pattern);
    expect(formatted).toContain('stitchmux logs agent-a');
    expect(formatted).not.toContain('secret-token-99999');
    expect(formatted).not.toContain('/Users/user/x.json');
  }

  // Negative control: unknown error is not misclassified and keeps standard scrubbed formatting.
  expect(classifyAntigravityRuntimeCause(new Error('ordinary timeout'))).toBeNull();
  expect(formatAntigravityRuntimeFailure('agent-a', new Error('ordinary timeout'))).toBe(
    'Antigravity runtime failed: ordinary timeout (run `stitchmux logs agent-a` for details)',
  );
});

test('sessionFiles cleanup removes only new probe sessions matching canonicalCwd and never touches neighbor or symlinked data', () => {
  const rawRoot = mkdtempSync(join(tmpdir(), 'stitchmux-agy-sessions-'));
  const realRoot = realpathSync(rawRoot);
  const dataDir = join(rawRoot, 'data');
  const probeCwdRaw = join(rawRoot, 'probe-cwd');
  const probeCwdAlias = join(rawRoot, 'probe-cwd-link');
  const neighborCwd = join(rawRoot, 'neighbor-workspace');
  const externalDir = join(rawRoot, 'external-untouched');

  const convDir = join(dataDir, 'conversations');
  const brainDir = join(dataDir, 'brain');
  const annDir = join(dataDir, 'annotations');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(annDir, { recursive: true });
  mkdirSync(probeCwdRaw, { recursive: true });
  mkdirSync(neighborCwd, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  symlinkSync(probeCwdRaw, probeCwdAlias);
  writeFileSync(join(externalDir, 'keep.txt'), 'do-not-delete');

  const canonicalCwd = realpathSync(probeCwdRaw);
  const probeUriRaw = pathToFileURL(probeCwdRaw).href;
  const probeUriAlias = pathToFileURL(probeCwdAlias).href;
  const neighborUri = pathToFileURL(neighborCwd).href;

  const preExistingId = '11111111-1111-4111-8111-111111111111';
  const probeField1Id = '22222222-2222-4222-8222-222222222222';
  const probeField7Id = '33333333-3333-4333-8333-333333333333';
  const neighborId = '44444444-4444-4444-8444-444444444444';
  const mixedWorkspacesId = '55555555-5555-4555-8555-555555555555';
  const emptyUriId = '66666666-6666-4666-8666-666666666666';
  const mismatchedSessionId = '77777777-7777-4777-8777-777777777777';
  const symlinkedBrainId = '88888888-8888-4888-8888-888888888888';

  const seedArtifacts = (id: string, blob: Uint8Array, symlinkBrain = false) => {
    writeConversationDb(join(convDir, `${id}.db`), [blob]);
    writeFileSync(join(convDir, `${id}.db-wal`), '');
    writeFileSync(join(convDir, `${id}.db-shm`), '');
    writeFileSync(join(convDir, `${id}.db-journal`), '');
    writeFileSync(join(convDir, `${id}.meta`), JSON.stringify({ cwd: canonicalCwd }));
    if (symlinkBrain) {
      symlinkSync(externalDir, join(brainDir, id));
    } else {
      mkdirSync(join(brainDir, id), { recursive: true });
      writeFileSync(join(brainDir, id, 'note.txt'), 'artifact');
    }
    writeFileSync(join(annDir, `${id}.pbtxt`), 'annotation\n');
  };

  try {
    // Pre-existing DB created BEFORE snapshot — must NOT be removed even with matching cwd.
    seedArtifacts(
      preExistingId,
      encodeTrajectoryMetadata({
        sessionId: preExistingId,
        workspaceUris: [probeUriRaw],
      }),
    );
    const preExistingDbs = snapshotAntigravityConversationDbs(dataDir);
    expect(preExistingDbs.has(`${preExistingId}.db`)).toBe(true);

    // Positive control A: new DB with field 1 nested workspace matching raw /var-style URI.
    seedArtifacts(
      probeField1Id,
      encodeTrajectoryMetadata({
        sessionId: probeField1Id,
        nestedWorkspaces: [probeUriRaw],
      }),
    );
    // Positive control B: new DB with field 7 workspace_uris matching symlink alias to probeCwd.
    seedArtifacts(
      probeField7Id,
      encodeTrajectoryMetadata({ workspaceUris: [probeUriAlias] }),
    );
    // Negative control 1: neighbor session with a different workspace.
    seedArtifacts(
      neighborId,
      encodeTrajectoryMetadata({ sessionId: neighborId, workspaceUris: [neighborUri] }),
    );
    // Negative control 2: DB with BOTH probeCwd AND neighborCwd (not every URI matches).
    seedArtifacts(
      mixedWorkspacesId,
      encodeTrajectoryMetadata({ workspaceUris: [probeUriRaw, neighborUri] }),
    );
    // Negative control 3: DB with empty workspace_uris.
    seedArtifacts(emptyUriId, encodeTrajectoryMetadata({ sessionId: emptyUriId }));
    // Negative control 4: DB whose embedded sessionId disagrees with filename.
    seedArtifacts(
      mismatchedSessionId,
      encodeTrajectoryMetadata({
        sessionId: '99999999-9999-4999-8999-999999999999',
        workspaceUris: [probeUriRaw],
      }),
    );
    // Negative control 5: probe DB with symlinked brain/<id> removes DB but NEVER follows brain symlink.
    seedArtifacts(
      symlinkedBrainId,
      encodeTrajectoryMetadata({
        sessionId: symlinkedBrainId,
        workspaceUris: [probeUriRaw],
      }),
      true,
    );

    const removed = cleanupAntigravityProbeSessions({
      dataDir,
      canonicalCwd,
      preExistingDbs,
    });
    expect(new Set(removed)).toEqual(
      new Set([probeField1Id, probeField7Id, symlinkedBrainId]),
    );

    // Verified probe sessions are fully removed (DB, sidecars, brain, annotations).
    for (const id of [probeField1Id, probeField7Id]) {
      for (const suffix of ['.db', '.db-wal', '.db-shm', '.db-journal', '.meta']) {
        expect(existsSync(join(convDir, `${id}${suffix}`))).toBe(false);
      }
      expect(existsSync(join(brainDir, id))).toBe(false);
      expect(existsSync(join(annDir, `${id}.pbtxt`))).toBe(false);
    }

    // Symlinked brain target outside dataDir survived untouched.
    expect(existsSync(join(externalDir, 'keep.txt'))).toBe(true);

    // All negative controls remain untouched.
    for (const id of [
      preExistingId,
      neighborId,
      mixedWorkspacesId,
      emptyUriId,
      mismatchedSessionId,
    ]) {
      expect(existsSync(join(convDir, `${id}.db`))).toBe(true);
      expect(existsSync(join(brainDir, id, 'note.txt'))).toBe(true);
      expect(existsSync(join(annDir, `${id}.pbtxt`))).toBe(true);
    }
  } finally {
    rmSync(realRoot, { recursive: true, force: true });
  }
});

test('catalog deduplicates identical displayNames across distinct IDs and cleans up probe sessions in probeAntigravityHostModels', async () => {
  // Unit check for antigravityModelsFromConfigOptions displayName deduplication.
  const deduped = antigravityModelsFromConfigOptions(
    [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-3-pro-high',
        options: [
          { value: 'gemini-3-pro-high', name: 'Gemini 3 Pro' },
          { value: 'gemini-3-pro-low', name: 'Gemini 3 Pro' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
    ],
    true,
  );
  expect(deduped.map((m) => [m.id, m.displayName])).toEqual([
    ['gemini-3-pro-high', 'Gemini 3 Pro (gemini-3-pro-high)'],
    ['gemini-3-pro-low', 'Gemini 3 Pro (gemini-3-pro-low)'],
    ['claude-opus-5-5', 'Claude Opus 5.5'],
  ]);

  // End-to-end probeAntigravityHostModels cleanup & env hygiene test.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-agy-cat-clean-')));
  const dataDir = join(root, 'data');
  const stateDir = join(root, 'state');
  const convDir = join(dataDir, 'conversations');
  const brainDir = join(dataDir, 'brain');
  const annDir = join(dataDir, 'annotations');
  const envLog = join(root, 'acp-env.json');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(annDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(dataDir, 'installation_id'), 'test-id\n');

  const existingNeighborId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const probeSessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const neighborCwd = join(root, 'neighbor');
  mkdirSync(neighborCwd, { recursive: true });
  writeConversationDb(join(convDir, `${existingNeighborId}.db`), [
    encodeTrajectoryMetadata({
      sessionId: existingNeighborId,
      workspaceUris: [pathToFileURL(neighborCwd).href],
    }),
  ]);
  mkdirSync(join(brainDir, existingNeighborId), { recursive: true });

  const agy = join(root, 'agy');
  writeFileSync(
    agy,
    `#!/usr/bin/env bun
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.5.18');
  process.exit(0);
}
writeFileSync(${JSON.stringify(envLog)}, JSON.stringify(process.env));

const encodeVarint = (v) => {
  const out = [];
  let n = v;
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Uint8Array.from(out);
};
const encodeStr = (field, s) => {
  const payload = new TextEncoder().encode(s);
  const tag = encodeVarint(field * 8 + 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
};
const writeProbeSession = (cwd) => {
  const id = ${JSON.stringify(probeSessionId)};
  const dataDir = ${JSON.stringify(dataDir)};
  const p1 = encodeStr(6, id);
  const p2 = encodeStr(7, pathToFileURL(cwd).href);
  const blob = new Uint8Array(p1.length + p2.length);
  blob.set(p1, 0);
  blob.set(p2, p1.length);
  const db = new Database(join(dataDir, 'conversations', id + '.db'));
  db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
  db.query('INSERT INTO trajectory_metadata_blob (data) VALUES (?1)').run(blob);
  db.close();
  mkdirSync(join(dataDir, 'brain', id), { recursive: true });
  writeFileSync(join(dataDir, 'annotations', id + '.pbtxt'), 'probe\\n');
};

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
// Emit safe non-JSON diagnostic banners before JSON-RPC frames to prove stdoutLineFilter is wired.
process.stdout.write('[agy] starting ACP probe server\\n');
process.stdout.write('I1210 09:40:00.123456 1234 main.go:42] acp stdio ready\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf('\\n');
    if (nl < 0) break;
    const raw = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'antigravity-cli', version: '1.5.18' },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { load: {}, resume: {}, close: {} },
          },
        },
      });
    } else if (msg.method === 'session/new') {
      writeProbeSession(msg.params.cwd);
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: ${JSON.stringify(probeSessionId)},
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gemini-3-pro-high',
              options: [
                { value: 'gemini-3-pro-high', name: 'Gemini 3 Pro' },
                { value: 'gemini-3-pro-low', name: 'Gemini 3 Pro' },
              ],
            },
            {
              id: 'thought_level',
              name: 'Thought Level',
              category: 'thought_level',
              type: 'select',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
    } else if (msg.method === 'session/set_config_option') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: msg.params.value,
              options: [
                { value: 'gemini-3-pro-high', name: 'Gemini 3 Pro' },
                { value: 'gemini-3-pro-low', name: 'Gemini 3 Pro' },
              ],
            },
            {
              id: 'thought_level',
              name: 'Thought Level',
              category: 'thought_level',
              type: 'select',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
    } else if (msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  chmodSync(agy, 0o755);

  const m = makeMachine({
    antigravityBin: agy,
    antigravityDataDir: dataDir,
    stateDir,
    rcPrefix: 'host-a',
  });

  try {
    await withPatchedEnv(
      {
        GEMINI_API_KEY: 'ambient-gemini-leak',
        GOOGLE_CLOUD_PROJECT: 'ambient-gcp-leak',
        GCLOUD_CUSTOM_OPT: 'ambient-gcloud-leak',
        CHROME_CRASHPAD_PIPE_NAME: '/tmp/crashpad-leak',
      },
      async () => {
        const probed = await probeAntigravityHostModels(m, AbortSignal.timeout(15_000));
        expect(probed.models.map((row) => [row.id, row.displayName])).toEqual([
          ['gemini-3-pro-high', 'Gemini 3 Pro (gemini-3-pro-high)'],
          ['gemini-3-pro-low', 'Gemini 3 Pro (gemini-3-pro-low)'],
        ]);
        // Probe conversation files were cleaned up, while pre-existing neighbor conversation stayed intact.
        expect(existsSync(join(convDir, `${probeSessionId}.db`))).toBe(false);
        expect(existsSync(join(brainDir, probeSessionId))).toBe(false);
        expect(existsSync(join(annDir, `${probeSessionId}.pbtxt`))).toBe(false);
        expect(existsSync(join(convDir, `${existingNeighborId}.db`))).toBe(true);
        expect(existsSync(join(brainDir, existingNeighborId))).toBe(true);

        // Negative control: ambient Google/Gemini/Gcloud/Chrome env never reaches `agy acp`.
        const acpEnv = z
          .record(z.string(), z.string())
          .parse(JSON.parse(readFileSync(envLog, 'utf8')));
        expect(acpEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
        expect(acpEnv.GEMINI_API_KEY).toBeUndefined();
        expect(acpEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined();
        expect(acpEnv.GCLOUD_CUSTOM_OPT).toBeUndefined();
        expect(acpEnv.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();

        // writeAntigravityCatalog preserves fresh host defaultReasoningEffort (`medium`) even when
        // the live session is actively running on `high`, while preserving `isDefault` on the active model.
        const liveSession = makeSession({
          name: 'agent-a',
          agent: 'antigravity',
          runtime: 'native',
          registrationGeneration: crypto.randomUUID(),
        });
        const written = await writeAntigravityCatalog(
          m,
          liveSession,
          [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gemini-3-pro-low',
              options: [
                { value: 'gemini-3-pro-high', name: 'Gemini 3 Pro' },
                { value: 'gemini-3-pro-low', name: 'Gemini 3 Pro' },
              ],
            },
            {
              id: 'thought_level',
              name: 'Thought Level',
              category: 'thought_level',
              type: 'select',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
          true,
        );
        const lowRow = written.find((row) => row.id === 'gemini-3-pro-low');
        const highRow = written.find((row) => row.id === 'gemini-3-pro-high');
        expect(lowRow?.isDefault).toBe(true);
        expect(lowRow?.defaultReasoningEffort).toBe('medium');
        expect(highRow?.isDefault).toBe(false);
        expect(highRow?.defaultReasoningEffort).toBe('medium');
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('probeAntigravityAcpHelp caches ok results by binary stamp, invalidates on symlink retarget, and never caches failures', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-agy-help-cache-')));
  const dirA = join(root, 'a');
  const dirB = join(root, 'b');
  const binDir = join(root, 'bin');
  const countFile = join(root, 'count.txt');
  const failFlag = join(root, 'fail.flag');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const makeHelpBin = (targetPath: string, label: string) => {
    writeFileSync(
      targetPath,
      `#!/usr/bin/env bun
import { appendFileSync, existsSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, ${JSON.stringify(`${label}\n`)});
if (existsSync(${JSON.stringify(failFlag)})) {
  console.error('transient help error');
  process.exit(1);
}
console.log(${JSON.stringify(`Usage: agy acp --stdio (${label})`)});
`,
      { mode: 0o755 },
    );
  };

  const binA = join(dirA, 'agy');
  const binB = join(dirB, 'agy');
  const linkBin = join(binDir, 'agy');
  makeHelpBin(binA, 'vA');
  makeHelpBin(binB, 'vB');
  const fixedTime = new Date('2026-12-01T00:00:00.000Z');
  utimesSync(binA, fixedTime, fixedTime);
  utimesSync(binB, fixedTime, fixedTime);
  symlinkSync(binA, linkBin);

  const readRuns = () =>
    existsSync(countFile)
      ? readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)
      : [];

  try {
    resetAntigravityVersionMemoryCache();

    // 1. Failure is never cached: removing the transient fail flag lets the next call succeed.
    writeFileSync(failFlag, '1');
    const failed = await probeAntigravityAcpHelp(linkBin);
    expect(failed).toEqual({
      ok: false,
      reason: 'exec-failed',
      detail: 'transient help error',
    });
    expect(readRuns()).toEqual(['vA']);

    unlinkSync(failFlag);
    const firstOk = await probeAntigravityAcpHelp(linkBin);
    expect(firstOk).toEqual({ ok: true, stdout: 'Usage: agy acp --stdio (vA)\n' });
    expect(readRuns()).toEqual(['vA', 'vA']);

    // 2. Second call with unchanged binary stamp hits in-memory cache without re-spawning.
    const secondOk = await probeAntigravityAcpHelp(linkBin);
    expect(secondOk).toEqual({ ok: true, stdout: 'Usage: agy acp --stdio (vA)\n' });
    expect(readRuns()).toEqual(['vA', 'vA']);

    // 3. Symlink retarget to binB (same size + same mtime) invalidates cache immediately.
    unlinkSync(linkBin);
    symlinkSync(binB, linkBin);
    const retargeted = await probeAntigravityAcpHelp(linkBin);
    expect(retargeted).toEqual({ ok: true, stdout: 'Usage: agy acp --stdio (vB)\n' });
    expect(readRuns()).toEqual(['vA', 'vA', 'vB']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('userInput.ts and readManagedFileUtf8 refuse symlinked transcript_full.jsonl and oversized files', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-agy-full-sym-')));
  const dataDir = join(root, 'data');
  const outsideDir = join(root, 'outside');
  const convId = '11111111-2222-4333-8444-555555555555';
  const logsDir = join(dataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const compactLine = JSON.stringify({
    step_index: 1,
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-10T00:00:00Z',
    content: '<USER_REQUEST>\nCompact truncated <truncated 999 bytes>',
    truncated_fields: ['content'],
  });
  const fullLine = JSON.stringify({
    step_index: 1,
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-10T00:00:00Z',
    content: '<USER_REQUEST>\nRecovered full secret message\n</USER_REQUEST>',
  });

  const externalFull = join(outsideDir, 'stolen_full.jsonl');
  writeFileSync(externalFull, `${fullLine}\n`);

  try {
    // Direct readManagedFileUtf8 checks: regular file succeeds, oversized returns null, symlink returns null.
    expect(readManagedFileUtf8(externalFull, 1024 * 1024)).toBe(`${fullLine}\n`);
    expect(readManagedFileUtf8(externalFull, 8)).toBeNull();
    const directSym = join(root, 'direct-link.jsonl');
    symlinkSync(externalFull, directSym);
    expect(readManagedFileUtf8(directSym, 1024 * 1024)).toBeNull();

    // 1. Managed brain/<id>/.system_generated/logs/ path: symlinked transcript_full.jsonl is refused.
    const managedTranscript = join(logsDir, 'transcript.jsonl');
    const managedFull = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(managedTranscript, `${compactLine}\n`);
    symlinkSync(externalFull, managedFull);

    const parsedManagedSym = parseAntigravityTranscript(
      [compactLine],
      1,
      undefined,
      undefined,
      1,
      {
        path: managedTranscript,
      },
    );
    expect(parsedManagedSym).toHaveLength(1);
    expect(parsedManagedSym[0]?.text).toContain('<truncated 999 bytes>');
    expect(parsedManagedSym[0]?.text).not.toContain('Recovered full secret message');
    expect(
      createFullTranscriptLookup(managedTranscript).content(1, 1, 'USER_INPUT'),
    ).toBeNull();

    // 2. Positive control: replacing symlink with a regular file recovers full content cleanly.
    unlinkSync(managedFull);
    writeFileSync(managedFull, `${fullLine}\n`);
    const parsedManagedReal = parseAntigravityTranscript(
      [compactLine],
      1,
      undefined,
      undefined,
      1,
      { path: managedTranscript },
    );
    expect(parsedManagedReal[0]?.text).toBe('Recovered full secret message');

    // 3. Arbitrary non-brain/ path: symlinked sibling transcript_full.jsonl is also refused.
    const looseDir = join(root, 'loose');
    mkdirSync(looseDir, { recursive: true });
    const looseTranscript = join(looseDir, 'transcript.jsonl');
    const looseFull = join(looseDir, 'transcript_full.jsonl');
    writeFileSync(looseTranscript, `${compactLine}\n`);
    symlinkSync(externalFull, looseFull);
    expect(
      createFullTranscriptLookup(looseTranscript).content(1, 1, 'USER_INPUT'),
    ).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
