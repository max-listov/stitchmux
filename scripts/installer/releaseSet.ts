import { readdir } from 'node:fs/promises';
import { sealInstallableRelease } from 'stitchdevkit/release/installable';
import pkg from '../../package.json' with { type: 'json' };
import { product } from '../../src/product.ts';
import { BUNDLE_ASSET } from '../../src/release/releaseSet.ts';
import { STITCHWIRE_VERSION } from '../../src/release/stitchwire.ts';
import { RELEASE_KEY_ID, RELEASE_KEYS } from '../../src/release/trust.ts';

/** What each file of a release is, for whoever reads its manifest. */
function kindOf(name: string): string {
  if (name === BUNDLE_ASSET) return 'bundle';
  if (name.endsWith('.sha256')) return 'checksum';
  if (name.startsWith('stitchmux-client-')) return 'npm-package';
  if (name.endsWith('.tgz')) return 'source';
  if (name.endsWith('-reader.js')) return 'module';
  throw new Error(`${name} is not a file of a StitchMux release`);
}

/**
 * Seal a folder of built files into a release of the family's contract. Every file runs on every
 * machine: the bundle is JavaScript for Bun. Without a key the release stays unsigned, which proves
 * an installer and publishes nothing.
 *
 * One of the keys signs it: the private half of the spare is not in CI, and a reader needs one
 * signature it trusts.
 */
export async function sealReleaseSet(input: {
  readonly folder: string;
  readonly version: string;
  readonly signingKey?: string;
  /** The keys machines trust and the one that signs; those of `src/product.ts` when it is not said. */
  readonly trust?: {
    readonly keyId: string;
    readonly publicKeys: Readonly<Record<string, string>>;
  };
}): Promise<void> {
  const { keyId, publicKeys } = input.trust ?? {
    keyId: RELEASE_KEY_ID,
    publicKeys: RELEASE_KEYS,
  };
  const names = (await readdir(input.folder)).filter((name) => name !== 'install.sh');
  await sealInstallableRelease({
    folder: input.folder,
    product: { ...product, publicKeys },
    release: {
      version: input.version,
      requires: [
        { tool: 'bun', version: pkg.packageManager.replace(/^bun@/, '') },
        { tool: 'stitchwire', version: STITCHWIRE_VERSION },
      ],
      assets: names.map((name) => ({
        name,
        platform: 'any',
        arch: 'any',
        kind: kindOf(name),
      })),
    },
    ...(input.signingKey === undefined
      ? {}
      : { privateKeys: [input.signingKey], signWith: [keyId] }),
  });
}
