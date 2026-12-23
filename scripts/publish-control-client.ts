import { resolve } from 'node:path';
import {
  inspectRegistryPackage,
  type NpmPublicationDependencies,
  type NpmRegistryFetch,
  type PublishTrustedNpmResult,
  publishTrustedNpmPackages,
  type RegistryPackageInspection,
  sha512Hex,
  type TrustedNpmPackageSubject,
  type TrustedNpmSource,
  type VerifiedNpmPackageProvenance,
  verifyTrustedNpmPackages,
} from 'stitchdevkit/release/npm';
import { processEnv } from '../src/env.ts';
import { VERSION } from '../src/util/version.ts';
import {
  CLIENT_NAME,
  type ClientArchive,
  inspectClientArchive,
  NPM_REGISTRY,
} from './control-client-archive.ts';

export const CLIENT_REPOSITORY = 'max-listov/stitchmux';
export const CLIENT_WORKFLOW_PATH = '.github/workflows/ci.yml';

function buildClientSubject(archive: ClientArchive): TrustedNpmPackageSubject {
  return {
    name: CLIENT_NAME,
    version: archive.manifest.version,
    archivePath: resolve(archive.path),
    bytes: archive.bytes.byteLength,
    sha256: archive.sha256,
    sha512: sha512Hex(archive.bytes),
    integrity: archive.integrity,
  };
}

function buildClientSource(version: string, commit: string): TrustedNpmSource {
  return {
    repository: CLIENT_REPOSITORY,
    tag: `v${version}`,
    sha: commit,
    workflowPath: CLIENT_WORKFLOW_PATH,
    registry: NPM_REGISTRY,
  };
}

export async function inspectClientInRegistry(
  archive: ClientArchive,
  fetchImpl?: NpmRegistryFetch,
): Promise<RegistryPackageInspection> {
  return inspectRegistryPackage({
    subject: buildClientSubject(archive),
    registry: NPM_REGISTRY,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

export async function publishAndVerifyClient(
  archive: ClientArchive,
  commit: string,
  options?: {
    readonly verifyOnly?: boolean;
    readonly visibilityTimeoutMs?: number;
    readonly visibilityPollIntervalMs?: number;
    readonly installMaxAttempts?: number;
    readonly installRetryDelayMs?: number;
    readonly dependencies?: NpmPublicationDependencies;
  },
): Promise<{
  readonly publication: PublishTrustedNpmResult | null;
  readonly verified: VerifiedNpmPackageProvenance[];
}> {
  const subject = buildClientSubject(archive);
  const source = buildClientSource(archive.manifest.version, commit);
  const publication = options?.verifyOnly
    ? null
    : await publishTrustedNpmPackages({
        packages: [subject],
        source,
        ...(options?.visibilityTimeoutMs !== undefined
          ? { visibilityTimeoutMs: options.visibilityTimeoutMs }
          : {}),
        ...(options?.visibilityPollIntervalMs !== undefined
          ? { visibilityPollIntervalMs: options.visibilityPollIntervalMs }
          : {}),
        ...(options?.dependencies ? { dependencies: options.dependencies } : {}),
      });
  const verified = await verifyTrustedNpmPackages({
    packages: [subject],
    source,
    waitForVisibility: options?.verifyOnly === true,
    ...(options?.visibilityTimeoutMs !== undefined
      ? { visibilityTimeoutMs: options.visibilityTimeoutMs }
      : {}),
    ...(options?.visibilityPollIntervalMs !== undefined
      ? { visibilityPollIntervalMs: options.visibilityPollIntervalMs }
      : {}),
    ...(options?.installMaxAttempts !== undefined
      ? { installMaxAttempts: options.installMaxAttempts }
      : {}),
    ...(options?.installRetryDelayMs !== undefined
      ? { installRetryDelayMs: options.installRetryDelayMs }
      : {}),
    ...(options?.dependencies ? { dependencies: options.dependencies } : {}),
  });
  return { publication, verified };
}

if (import.meta.main) {
  const rawArgs = Bun.argv.slice(2);
  const verifyOnly = rawArgs.includes('--verify-only');
  const [path, expected] = rawArgs.filter((arg) => arg !== '--verify-only');
  const commit = processEnv.GITHUB_SHA;
  if (
    !path ||
    !expected ||
    !/^[0-9a-f]{64}$/.test(expected) ||
    !commit ||
    !/^[0-9a-f]{40}$/.test(commit)
  ) {
    throw new Error(
      'Usage: publish-control-client.ts [--verify-only] <tested archive> <expected sha256>',
    );
  }
  const archive = await inspectClientArchive(resolve(path), VERSION);
  if (archive.sha256 !== expected)
    throw new Error('Downloaded candidate differs from the tested SDK');
  const { verified } = await publishAndVerifyClient(archive, commit, { verifyOnly });
  const proof = verified[0];
  console.log(
    `Verified public npm archive: ${CLIENT_NAME}@${VERSION} sha256=${expected} invocation=${proof?.invocationId ?? 'unknown'}`,
  );
}
