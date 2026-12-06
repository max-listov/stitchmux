import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  PublicChangelogFinding,
  PublicChangelogValidation,
} from 'stitchdevkit/release/artifacts';
import {
  buildLibraryReleaseNotes,
  type SignedAssetsReleaseBlock,
  type SignedReleaseAssetEntry,
  validatePublicChangelogFile,
} from 'stitchdevkit/release/library';
import { RELEASE_KEY_ID } from '../src/release/trust.ts';

function fileSha256Hex(filePath: string): string {
  return new Bun.CryptoHasher('sha256').update(readFileSync(filePath)).digest('hex');
}

export function formatChangelogFindings(findings: readonly PublicChangelogFinding[]): string {
  return findings
    .map((entry) =>
      entry.line === undefined
        ? `- [${entry.code}] ${entry.message}`
        : `- line ${entry.line} [${entry.code}] ${entry.message}`,
    )
    .join('\n');
}

export async function validateStitchmuxChangelog(input: {
  readonly root: string;
  readonly version: string;
  readonly requireDate?: boolean;
}): Promise<PublicChangelogValidation> {
  return validatePublicChangelogFile({
    root: input.root,
    changelogPath: 'CHANGELOG.md',
    version: input.version,
    policy: { requireDate: input.requireDate ?? true },
  });
}

export function collectSignedReleaseAssets(input: {
  readonly root: string;
  readonly version: string;
  readonly assetsDirectory: string;
}): SignedAssetsReleaseBlock {
  const hashedAssets: readonly {
    readonly name: string;
    readonly path: string;
    readonly detail: string;
  }[] = [
    {
      name: 'stitchmux.js',
      path: join(input.assetsDirectory, 'stitchmux.js'),
      detail: 'self-updating CLI and daemon bundle',
    },
    {
      name: 'install.sh',
      path: existsSync(join(input.assetsDirectory, 'install.sh'))
        ? join(input.assetsDirectory, 'install.sh')
        : join(input.root, 'scripts', 'install.sh'),
      detail: 'verified installer script',
    },
    {
      name: `stitchmux-client-${input.version}.tgz`,
      path: join(input.assetsDirectory, `stitchmux-client-${input.version}.tgz`),
      detail: '@stitchmux/client npm SDK archive',
    },
    {
      name: 'monitoring-reader.js',
      path: join(input.assetsDirectory, 'monitoring-reader.js'),
      detail: 'standalone monitoring reader module',
    },
    {
      name: 'codex-runtime-reader.js',
      path: join(input.assetsDirectory, 'codex-runtime-reader.js'),
      detail: 'standalone Codex runtime reader module',
    },
    {
      name: `stitchmux-${input.version}.tgz`,
      path: join(input.assetsDirectory, `stitchmux-${input.version}.tgz`),
      detail: 'reproducible source archive',
    },
  ];

  const manifestPath = join(input.assetsDirectory, 'release.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`release-notes: missing required release asset ${manifestPath}`);
  }

  const assets: SignedReleaseAssetEntry[] = [];
  for (const entry of hashedAssets) {
    if (!existsSync(entry.path)) {
      throw new Error(`release-notes: missing required release asset ${entry.path}`);
    }
    assets.push({
      name: entry.name,
      sha256: fileSha256Hex(entry.path),
      detail: entry.detail,
    });
  }
  assets.push({
    name: 'release.json',
    detail: 'Ed25519-signed release manifest (releasedAt stamped at activation)',
  });

  return {
    keyId: RELEASE_KEY_ID,
    assets,
  };
}

export async function buildStitchmuxReleaseNotes(input: {
  readonly root: string;
  readonly version: string;
  readonly tag: string;
  readonly repository: string;
  readonly assetsDirectory?: string;
  readonly previousVersion?: string | null;
  readonly previousTag?: string | null;
  readonly onWarning?: (warning: PublicChangelogFinding) => void;
}): Promise<string> {
  const signedAssets =
    input.assetsDirectory === undefined
      ? undefined
      : collectSignedReleaseAssets({
          root: input.root,
          version: input.version,
          assetsDirectory: input.assetsDirectory,
        });
  return buildLibraryReleaseNotes({
    root: input.root,
    changelogPath: 'CHANGELOG.md',
    version: input.version,
    tag: input.tag,
    repository: input.repository,
    policy: { requireDate: true },
    ...(input.previousVersion === undefined ? {} : { previousVersion: input.previousVersion }),
    ...(input.previousTag === undefined ? {} : { previousTag: input.previousTag }),
    ...(signedAssets === undefined ? {} : { signedAssets }),
    ...(input.onWarning === undefined ? {} : { onWarning: input.onWarning }),
  });
}
