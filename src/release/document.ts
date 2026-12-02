import {
  type CliBuildManifest,
  CliBuildManifestSchema,
  type CliTrustRoot,
  cliSignatureAccepted,
  signCliManifest,
  verifyCliManifest,
} from 'stitchkit/cli';
import { z } from 'zod';
import { ReleaseSchema } from '../config/machineSchema.ts';
import { RELEASE_KEYS } from './trust.ts';

/** The targets one bundle is published for. It is JavaScript run by Bun, so every target names the
 *  same file; a machine on a target not listed here is told so rather than handed a guess. */
export const RELEASE_TARGETS: readonly { platform: string; arch: string }[] = [
  { platform: 'darwin', arch: 'arm64' },
  { platform: 'darwin', arch: 'x64' },
  { platform: 'linux', arch: 'x64' },
  { platform: 'linux', arch: 'arm64' },
];

export interface ReleaseDocumentInput {
  version: string;
  notes: string;
  url: string;
  bundle: Uint8Array;
  commit: string;
  builtAt: string;
  releasedAt?: string;
  signing?: { keyId: string; privateKey: string | Uint8Array };
  installScript?: { url: string; bytes: Uint8Array };
}

/**
 * `release.json`: a stitchkit `CliBuildManifest`, signed, which is what a current stitchmux installs
 * from, and beside it the flat fields (`version`, `notes`, `sha256`, `url`, `releasedAt`) that the
 * install script and every earlier stitchmux read — so a fleet still on an unsigned version updates to
 * the first signed one without knowing what a signature is. The signature covers the manifest's
 * identity and every asset's digest, never the flat fields; they name the same bundle.
 */
export function releaseDocument(input: ReleaseDocumentInput): Record<string, unknown> {
  const sha256 = new Bun.CryptoHasher('sha256').update(input.bundle).digest('hex');
  const assets = RELEASE_TARGETS.map((target) => ({
    ...target,
    url: input.url,
    compression: 'none' as const,
    size: input.bundle.length,
    sha256,
  }));
  if (input.installScript !== undefined) {
    const installSha = new Bun.CryptoHasher('sha256')
      .update(input.installScript.bytes)
      .digest('hex');
    assets.push({
      platform: 'installer',
      arch: 'any',
      url: input.installScript.url,
      compression: 'none' as const,
      size: input.installScript.bytes.length,
      sha256: installSha,
    });
  }
  const manifest: CliBuildManifest = {
    name: 'stitchmux',
    version: input.version,
    commit: input.commit,
    builtAt: input.builtAt,
    assets,
  };
  return {
    ...manifest,
    ...(input.signing === undefined ? {} : { signature: signCliManifest(manifest, input.signing) }),
    notes: input.notes,
    sha256,
    url: input.url,
    releasedAt: input.releasedAt ?? input.builtAt,
  };
}

export interface StampReleaseDocumentOptions {
  readonly version: string;
  readonly commit: string;
  readonly releasedAt: string;
  readonly trust?: CliTrustRoot;
}

const IsoTimestampSchema = z.iso.datetime();
const JsonObjectSchema = z.record(z.string(), z.unknown());

/**
 * Update `releasedAt` on an already signed `release.json` right before a GitHub draft release is
 * published to the fleet. Preserves `builtAt`, `assets`, and the Ed25519 signature (which covers
 * `{ name, version, commit, builtAt, assets }`, not the flat `releasedAt` field), and verifies
 * identity, monotonicity (`releasedAt >= builtAt`), and signature integrity before and after.
 */
export function stampReleaseDocument(raw: string, options: StampReleaseDocumentOptions): string {
  const releasedAt = IsoTimestampSchema.parse(options.releasedAt);
  const doc = JsonObjectSchema.parse(JSON.parse(raw));
  const release = ReleaseSchema.parse(doc);
  const manifest = CliBuildManifestSchema.parse(doc);
  if (manifest.version !== options.version || release.version !== options.version) {
    throw new Error(`release.json version is ${manifest.version}, expected ${options.version}`);
  }
  if (manifest.commit !== options.commit) {
    throw new Error(`release.json commit is ${manifest.commit}, expected ${options.commit}`);
  }
  if (Date.parse(releasedAt) < Date.parse(manifest.builtAt)) {
    throw new Error(
      `releasedAt (${releasedAt}) cannot precede manifest builtAt (${manifest.builtAt})`,
    );
  }
  const trust = options.trust ?? { keys: RELEASE_KEYS };
  const beforeVerdict = verifyCliManifest(manifest, manifest.signature, trust);
  if (!cliSignatureAccepted(beforeVerdict)) {
    throw new Error(`release.json signature rejected before stamping: ${beforeVerdict}`);
  }

  const stamped = `${JSON.stringify({ ...doc, releasedAt }, null, 2)}\n`;
  const reparsed: unknown = JSON.parse(stamped);
  const reparsedRelease = ReleaseSchema.parse(reparsed);
  const reparsedManifest = CliBuildManifestSchema.parse(reparsed);
  const afterVerdict = verifyCliManifest(reparsedManifest, reparsedManifest.signature, trust);
  if (!cliSignatureAccepted(afterVerdict)) {
    throw new Error(`release.json signature rejected after stamping: ${afterVerdict}`);
  }
  if (reparsedRelease.releasedAt !== releasedAt || reparsedManifest.builtAt !== manifest.builtAt) {
    throw new Error('release.json round-trip timestamp invariant failed');
  }
  return stamped;
}
