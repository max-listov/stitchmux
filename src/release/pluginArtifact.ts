import { existsSync, readFileSync } from 'node:fs';
import {
  type CliBuildManifest,
  CliBuildManifestSchema,
  type CliTrustRoot,
  cliSignatureAccepted,
  selectCliBuildAsset,
  verifyCliManifest,
} from 'stitchkit/cli';
import { RELEASE_KEYS } from './trust.ts';
import { preflightBundle } from './update.ts';

export type PluginArtifactVerification =
  | {
      ok: true;
      version: string;
      sha256: string;
      keyId: string;
      assetUrl: string;
    }
  | {
      ok: false;
      reason:
        | 'invalid-manifest'
        | 'signature-refused'
        | 'asset-unavailable'
        | 'bundle-missing'
        | 'sha256-mismatch'
        | 'preflight-failed';
      message: string;
    };

function sha256File(path: string): string {
  return new Bun.CryptoHasher('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Verify an on-disk signed `stitchmux.js` plugin bundle against its `release.json` manifest:
 * 1. Parse `CliBuildManifestSchema` (`stitchkit/cli`).
 * 2. Verify Ed25519 signature against the compiled/configured trust root (`stitchmux-2026-11`).
 * 3. Select this host's asset and verify exact SHA-256 digest of `bundlePath`.
 * 4. Run `preflightBundle` (`<runner> <bundlePath> version` with `BUN_BE_BUN=1` propagated) so a
 *    corrupted or unloadable plugin bundle is refused before activation.
 */
export async function verifyPluginArtifact(input: {
  manifest: unknown;
  bundlePath: string;
  trust?: CliTrustRoot;
  skipPreflight?: boolean;
}): Promise<PluginArtifactVerification> {
  const parsed = CliBuildManifestSchema.safeParse(input.manifest);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'invalid-manifest',
      message: 'Release manifest does not match CliBuildManifestSchema',
    };
  }
  const manifest: CliBuildManifest = parsed.data;
  const trust: CliTrustRoot = input.trust ?? { keys: { ...RELEASE_KEYS } };
  const verdict = verifyCliManifest(manifest, manifest.signature, trust);
  if (!cliSignatureAccepted(verdict)) {
    return {
      ok: false,
      reason: 'signature-refused',
      message: `Release signature refused: ${verdict}`,
    };
  }
  const asset = selectCliBuildAsset(manifest);
  if (asset === undefined) {
    return {
      ok: false,
      reason: 'asset-unavailable',
      message: `No release asset for ${process.platform}/${process.arch}`,
    };
  }
  if (!existsSync(input.bundlePath)) {
    return {
      ok: false,
      reason: 'bundle-missing',
      message: `Plugin bundle not found: ${input.bundlePath}`,
    };
  }
  const actualSha = sha256File(input.bundlePath);
  if (actualSha !== asset.sha256) {
    return {
      ok: false,
      reason: 'sha256-mismatch',
      message: `SHA-256 mismatch: expected ${asset.sha256}, got ${actualSha}`,
    };
  }
  if (input.skipPreflight !== true) {
    const preflightError = await preflightBundle(input.bundlePath, manifest.version);
    if (preflightError !== null) {
      return { ok: false, reason: 'preflight-failed', message: preflightError };
    }
  }
  return {
    ok: true,
    version: manifest.version,
    sha256: actualSha,
    keyId: manifest.signature?.keyId ?? 'unknown',
    assetUrl: asset.url,
  };
}
