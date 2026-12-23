import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GITHUB_HOSTED_BUILDER_ID,
  IN_TOTO_PAYLOAD_TYPE,
  type NpmCommandRunner,
  type NpmPublicationDependencies,
  NpmPublicationError,
  type NpmRegistryFetch,
  SLSA_PROVENANCE_PREDICATE_TYPE,
} from 'stitchdevkit/release/npm';
import rootManifest from '../package.json' with { type: 'json' };
import {
  CLIENT_NAME,
  type ClientArchive,
  NPM_REGISTRY,
} from '../scripts/control-client-archive.ts';
import { resolveClientPackageVersion } from '../scripts/package-client.ts';
import {
  CLIENT_REPOSITORY,
  CLIENT_WORKFLOW_PATH,
  inspectClientInRegistry,
  publishAndVerifyClient,
} from '../scripts/publish-control-client.ts';
import { ControlClientOptionsSchema } from '../src/control/transport/connection.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createCandidate(version = '1.2.3'): ClientArchive {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-pub-test-'));
  tempDirs.push(dir);
  const bytes = new TextEncoder().encode(`sealed SDK ${version}`);
  const archivePath = join(dir, `stitchmux-client-${version}.tgz`);
  writeFileSync(archivePath, bytes);
  return {
    bytes,
    path: archivePath,
    manifest: {
      name: CLIENT_NAME,
      version,
      type: 'module',
      repository: { url: 'git+https://github.com/max-listov/stitchmux.git' },
      publishConfig: { access: 'public', registry: NPM_REGISTRY },
    },
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

function createFakeRegistry(input: {
  candidate: ClientArchive;
  commit: string;
  initiallyPublished: boolean;
  workflowPath?: string;
  trustedPublisherId?: string | null;
  tarballBytes?: Uint8Array;
  abbreviatedReadyAfter?: number;
}) {
  const { candidate, commit } = input;
  const version = candidate.manifest.version;
  const tarballUrl = `${NPM_REGISTRY}/${CLIENT_NAME}/-/stitchmux-client-${version}.tgz`;
  const attestationUrl = `${NPM_REGISTRY}/-/npm/v1/attestations/@stitchmux%2Fclient@${version}`;
  const versionUrl = `${NPM_REGISTRY}/@stitchmux%2Fclient/${version}`;
  const packumentUrl = `${NPM_REGISTRY}/@stitchmux%2Fclient`;
  const ref = `refs/tags/v${version}`;
  const repositoryUri = `https://github.com/${CLIENT_REPOSITORY}`;
  const workflowPath = input.workflowPath ?? CLIENT_WORKFLOW_PATH;
  const invocationId = `${repositoryUri}/actions/runs/424242/attempts/1`;

  let published = input.initiallyPublished;
  let abbreviatedReads = 0;

  const versionDoc = () => ({
    name: CLIENT_NAME,
    version,
    dist: {
      tarball: tarballUrl,
      integrity: candidate.integrity,
      attestations: {
        url: attestationUrl,
        provenance: { predicateType: SLSA_PROVENANCE_PREDICATE_TYPE },
      },
    },
    ...(input.trustedPublisherId === null
      ? {}
      : {
          _npmUser: {
            name: 'GitHub Actions',
            trustedPublisher: {
              id: input.trustedPublisherId ?? 'github',
              oidcConfigId: 'oidc-1',
            },
          },
        }),
  });

  const statement = () => ({
    _type: 'https://in-toto.io/Statement/v1',
    predicateType: SLSA_PROVENANCE_PREDICATE_TYPE,
    subject: [
      {
        name: `pkg:npm/%40stitchmux/client@${version}`,
        digest: { sha512: createHash('sha512').update(candidate.bytes).digest('hex') },
      },
    ],
    predicate: {
      buildDefinition: {
        buildType:
          'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
        externalParameters: {
          workflow: { repository: repositoryUri, ref, path: workflowPath },
        },
        resolvedDependencies: [
          { uri: `git+${repositoryUri}@${ref}`, digest: { gitCommit: commit } },
        ],
      },
      runDetails: {
        builder: { id: GITHUB_HOSTED_BUILDER_ID },
        metadata: { invocationId },
      },
    },
  });

  const fetchImpl: NpmRegistryFetch = async (rawUrl, init) => {
    const url = String(rawUrl);
    if (!published) return new Response(null, { status: 404 });
    if (url === versionUrl) return Response.json(versionDoc());
    if (url === tarballUrl) return new Response(input.tarballBytes ?? candidate.bytes);
    if (url === packumentUrl) {
      const headers = new Headers(init?.headers);
      if (!headers.get('accept')?.includes('application/vnd.npm.install-v1+json')) {
        return new Response('expected abbreviated packument accept header', {
          status: 400,
        });
      }
      abbreviatedReads += 1;
      if (input.abbreviatedReadyAfter && abbreviatedReads < input.abbreviatedReadyAfter) {
        return Response.json({ name: CLIENT_NAME, versions: {} });
      }
      return Response.json({
        name: CLIENT_NAME,
        versions: { [version]: { version, dist: { integrity: candidate.integrity } } },
      });
    }
    if (url === attestationUrl) {
      return Response.json({
        attestations: [
          {
            predicateType: SLSA_PROVENANCE_PREDICATE_TYPE,
            bundle: {
              dsseEnvelope: {
                payloadType: IN_TOTO_PAYLOAD_TYPE,
                payload: Buffer.from(JSON.stringify(statement())).toString('base64'),
                signatures: [{ keyid: 'test-key', sig: 'c2ln' }],
              },
            },
          },
        ],
      });
    }
    return new Response(`unexpected url ${url}`, { status: 404 });
  };

  return {
    fetchImpl,
    markPublished: () => {
      published = true;
    },
    invocationId,
    abbreviatedReads: () => abbreviatedReads,
  };
}

function validOidcEnv(version: string): Record<string, string> {
  const ref = `refs/tags/v${version}`;
  return {
    GITHUB_ACTIONS: 'true',
    GITHUB_REF: ref,
    GITHUB_WORKFLOW_REF: `${CLIENT_REPOSITORY}/${CLIENT_WORKFLOW_PATH}@${ref}`,
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token',
  };
}

test('inspectClientInRegistry delegates to stitchdevkit/release/npm across missing, verified, mismatch, and HTTP failure', async () => {
  const candidate = createCandidate();
  const commit = 'a'.repeat(40);

  const missing = createFakeRegistry({ candidate, commit, initiallyPublished: false });
  expect((await inspectClientInRegistry(candidate, missing.fetchImpl)).status).toBe(
    'missing',
  );

  const verified = createFakeRegistry({ candidate, commit, initiallyPublished: true });
  expect((await inspectClientInRegistry(candidate, verified.fetchImpl)).status).toBe(
    'verified',
  );

  const mismatch = createFakeRegistry({
    candidate,
    commit,
    initiallyPublished: true,
    tarballBytes: new TextEncoder().encode('tampered'),
  });
  expect((await inspectClientInRegistry(candidate, mismatch.fetchImpl)).status).toBe(
    'tarball-mismatch',
  );

  await expect(
    inspectClientInRegistry(candidate, async () => new Response(null, { status: 503 })),
  ).rejects.toThrow(NpmPublicationError);
});

test('publishAndVerifyClient publishes with OIDC, waits for all 3 npm surfaces, audits signatures, and verifies SLSA provenance', async () => {
  const candidate = createCandidate();
  const commit = 'a'.repeat(40);
  const registry = createFakeRegistry({
    candidate,
    commit,
    initiallyPublished: false,
    abbreviatedReadyAfter: 2,
  });
  const commands: string[][] = [];
  const runCommand: NpmCommandRunner = async ({ argv }) => {
    commands.push([...argv]);
    if (argv[1] === 'publish') {
      registry.markPublished();
      return { exitCode: 0, stdout: '+ @stitchmux/client@1.2.3\n', stderr: '' };
    }
    if (argv[1] === 'install' || argv[1] === 'audit') {
      return { exitCode: 0, stdout: 'verified\n', stderr: '' };
    }
    throw new Error(`unexpected command: ${argv.join(' ')}`);
  };
  const dependencies: NpmPublicationDependencies = {
    fetch: registry.fetchImpl,
    runCommand,
    pause: async () => {},
    env: validOidcEnv(candidate.manifest.version),
  };

  const result = await publishAndVerifyClient(candidate, commit, {
    visibilityTimeoutMs: 500,
    visibilityPollIntervalMs: 1,
    installRetryDelayMs: 0,
    dependencies,
  });

  expect(result.publication?.published).toEqual([`${CLIENT_NAME}@1.2.3`]);
  expect(result.publication?.reused).toEqual([]);
  expect(registry.abbreviatedReads()).toBeGreaterThanOrEqual(2);
  expect(commands.map((argv) => `${argv[0]} ${argv[1]}`)).toEqual([
    'npm publish',
    'npm install',
    'npm audit',
  ]);
  expect(commands[0]).toContain('--provenance');
  expect(commands[2]).toEqual(expect.arrayContaining(['npm', 'audit', 'signatures']));
  expect(result.verified[0]?.invocationId).toBe(registry.invocationId);
});

test('publishAndVerifyClient reuses an already-verified version without republishing and rejects invalid OIDC, audit, or provenance', async () => {
  const candidate = createCandidate();
  const commit = 'a'.repeat(40);

  // Already published and byte-identical: skips npm publish, still verifies signatures and SLSA v1.
  const existing = createFakeRegistry({ candidate, commit, initiallyPublished: true });
  const commands: string[][] = [];
  const reused = await publishAndVerifyClient(candidate, commit, {
    visibilityTimeoutMs: 500,
    installRetryDelayMs: 0,
    dependencies: {
      fetch: existing.fetchImpl,
      runCommand: async ({ argv }) => {
        commands.push([...argv]);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      pause: async () => {},
      env: {},
    },
  });
  expect(reused.publication?.published).toEqual([]);
  expect(reused.publication?.reused).toEqual([`${CLIENT_NAME}@1.2.3`]);
  expect(commands.map((argv) => argv[1])).toEqual(['install', 'audit']);

  // Missing package outside trusted OIDC context refuses publish.
  const missing = createFakeRegistry({ candidate, commit, initiallyPublished: false });
  await expect(
    publishAndVerifyClient(candidate, commit, {
      dependencies: {
        fetch: missing.fetchImpl,
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        pause: async () => {},
        env: { ...validOidcEnv(candidate.manifest.version), NPM_TOKEN: 'npm_leaked' },
      },
    }),
  ).rejects.toMatchObject({ code: 'oidc-context-invalid' });

  // Failed npm audit signatures aborts verification with typed error.
  await expect(
    publishAndVerifyClient(candidate, commit, {
      verifyOnly: true,
      installRetryDelayMs: 0,
      dependencies: {
        fetch: existing.fetchImpl,
        runCommand: async ({ argv }) =>
          argv[1] === 'audit'
            ? { exitCode: 1, stdout: '', stderr: 'invalid registry signature' }
            : { exitCode: 0, stdout: '', stderr: '' },
        pause: async () => {},
      },
    }),
  ).rejects.toMatchObject({ code: 'npm-audit-signatures-failed' });

  // Wrong commit SHA fails SLSA provenance verification.
  await expect(
    publishAndVerifyClient(candidate, 'b'.repeat(40), {
      verifyOnly: true,
      installRetryDelayMs: 0,
      dependencies: {
        fetch: existing.fetchImpl,
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        pause: async () => {},
      },
    }),
  ).rejects.toMatchObject({ code: 'provenance-mismatch' });

  // Wrong workflow path fails SLSA provenance verification.
  const wrongWorkflow = createFakeRegistry({
    candidate,
    commit,
    initiallyPublished: true,
    workflowPath: '.github/workflows/other.yml',
  });
  await expect(
    publishAndVerifyClient(candidate, commit, {
      verifyOnly: true,
      installRetryDelayMs: 0,
      dependencies: {
        fetch: wrongWorkflow.fetchImpl,
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        pause: async () => {},
      },
    }),
  ).rejects.toMatchObject({ code: 'provenance-mismatch' });

  // Missing GitHub trustedPublisher metadata fails verification.
  const untrusted = createFakeRegistry({
    candidate,
    commit,
    initiallyPublished: true,
    trustedPublisherId: null,
  });
  await expect(
    publishAndVerifyClient(candidate, commit, {
      verifyOnly: true,
      visibilityTimeoutMs: 500,
      installRetryDelayMs: 0,
      dependencies: {
        fetch: untrusted.fetchImpl,
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        pause: async () => {},
      },
    }),
  ).rejects.toMatchObject({ code: 'provenance-missing' });
});

test('stitchdevkit stays in devDependencies only and never enters runtime dependencies', () => {
  expect(rootManifest.devDependencies.stitchdevkit).toBeDefined();
  expect('stitchdevkit' in rootManifest.dependencies).toBe(false);
  expect('stitchdevkit' in rootManifest.peerDependencies).toBe(false);
});

test('resolveClientPackageVersion validates strict SemVer 2.0.0 prereleases and ControlClientOptionsSchema allows 120s timeoutMs', () => {
  expect(resolveClientPackageVersion('0.103.2-dev.s0123456789ab')).toBe(
    '0.103.2-dev.s0123456789ab',
  );
  // SemVer 2.0.0 forbids numeric prerelease identifiers with leading zeros.
  expect(() => resolveClientPackageVersion('0.103.2-dev.012345')).toThrow(
    /Invalid client package/,
  );
  expect(() => resolveClientPackageVersion('not-semver')).toThrow(
    /Invalid client package/,
  );

  expect(ControlClientOptionsSchema.parse({ socket: '/x.sock' }).timeoutMs).toBe(65_000);
  expect(
    ControlClientOptionsSchema.parse({ socket: '/x.sock', timeoutMs: 120_000 }).timeoutMs,
  ).toBe(120_000);
  expect(
    ControlClientOptionsSchema.safeParse({ socket: '/x.sock', timeoutMs: 120_001 })
      .success,
  ).toBe(false);
});
