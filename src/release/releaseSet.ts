import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto';
import {
  PRODUCT_RELEASE_FILES,
  type ProductReleaseManifest,
  ProductReleaseManifestSchema,
  parseProductReleaseSums,
  splitProductReleaseSignatures,
} from 'stitchkit/products';
import { product } from '../product.ts';
import type { ReleaseFiles } from './releaseFiles.ts';

/** The one file of a release a machine runs; the others are the installer and what npm serves. */
export const BUNDLE_ASSET = 'stitchmux.js';

/** The release did not arrive, or its signature, checksums or manifest do not hold. */
class ReleaseSetError extends Error {
  override readonly name = 'ReleaseSetError';
}

/** A release whose signature, checksums, product and version all matched. */
export interface ReleaseSet {
  readonly manifest: ProductReleaseManifest;
  /** Read the bundle and hold it to the signed list. */
  readBundle(): Promise<Uint8Array>;
}

export interface ReadReleaseSetOptions {
  readonly files: ReleaseFiles;
  /** SPKI PEM or 32 raw bytes in base64. One of them has to have signed the release. */
  readonly publicKeys: readonly string[];
  /** The version that was asked for; without it, whatever the source holds. */
  readonly version?: string;
}

const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

function publicKey(material: string): KeyObject {
  const text = material.trim();
  const key = text.includes('BEGIN PUBLIC KEY')
    ? createPublicKey(text)
    : createPublicKey({
        key: {
          kty: 'OKP',
          crv: 'Ed25519',
          x: Buffer.from(text, 'base64').toString('base64url'),
        },
        format: 'jwk',
      });
  if (key.asymmetricKeyType !== 'ed25519')
    throw new Error('the release key is not Ed25519');
  return key;
}

/**
 * Read one release of the family's contract and prove it: the signature over `SHA256SUMS`, then the
 * manifest against that list, then the product and the version. The installer, `stitchmux update` and
 * the daemon read a release through this and nothing else.
 */
export async function readReleaseSet(
  options: ReadReleaseSetOptions,
): Promise<ReleaseSet> {
  const { files, version } = options;
  try {
    const [sumsBytes, signature, manifestBytes] = [
      await files.read(PRODUCT_RELEASE_FILES.sums),
      await files.read(PRODUCT_RELEASE_FILES.signature),
      await files.read(PRODUCT_RELEASE_FILES.manifest),
    ];
    const keys = options.publicKeys.map(publicKey);
    const signatures = splitProductReleaseSignatures(signature);
    if (!keys.some((key) => signatures.some((one) => verify(null, sumsBytes, key, one))))
      throw new Error('its signature is not by a key StitchMux trusts');

    const sums = parseProductReleaseSums(new TextDecoder().decode(sumsBytes));
    const hold = (name: string, bytes: Uint8Array): Uint8Array => {
      const wanted = sums.get(name);
      if (wanted === undefined) throw new Error(`${name} is not in the signed list`);
      const got = sha256(bytes);
      if (got !== wanted)
        throw new Error(`${name} has the checksum ${got}, not ${wanted}`);
      return bytes;
    };
    hold(PRODUCT_RELEASE_FILES.manifest, manifestBytes);
    const manifest = ProductReleaseManifestSchema.parse(
      JSON.parse(new TextDecoder().decode(manifestBytes)),
    );
    // A signature also fits another release; these two bind the set to what was asked for.
    if (manifest.tool !== product.id)
      throw new Error(`it is a release of ${manifest.tool}`);
    if (version !== undefined && manifest.version !== version)
      throw new Error(`it is version ${manifest.version}, not ${version}`);
    // A folder has every file at hand, and a damaged one says it is not the release that was signed.
    if (files.isWhole)
      for (const name of sums.keys())
        hold(
          name,
          name === PRODUCT_RELEASE_FILES.manifest
            ? manifestBytes
            : await files.read(name),
        );

    return {
      manifest,
      readBundle: async () => {
        try {
          return hold(BUNDLE_ASSET, await files.read(BUNDLE_ASSET));
        } catch (cause) {
          throw refused(files.origin, cause);
        }
      },
    };
  } catch (cause) {
    throw refused(files.origin, cause);
  }
}

function refused(origin: string, cause: unknown): ReleaseSetError {
  if (cause instanceof ReleaseSetError) return cause;
  const reason = cause instanceof Error ? cause.message.split('\n')[0] : String(cause);
  return new ReleaseSetError(`the release in ${origin} is refused: ${reason}`, { cause });
}
