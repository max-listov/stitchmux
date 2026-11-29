import type { CliTrustRoot } from 'stitchkit/cli';
import type { MachineConfig } from '../types.ts';

/**
 * The key stitchmux releases are signed with, compiled into the bundle.
 *
 * A trust root fetched at runtime from the same place as the release would prove nothing: whoever
 * can replace `release.json` could replace it too. The private half lives only in the CI secret
 * `STITCHMUX_RELEASE_SIGNING_KEY`; rotating it means publishing a release, signed with the old key,
 * whose bundle names the new one.
 */
/** Active release signing key identifier (`STITCHMUX_RELEASE_SIGNING_KEY`). */
export const RELEASE_KEY_ID = 'stitchmux-2026-11';

/**
 * Stable Ed25519 SPKI PEM public key for pinning signed StitchMux releases in external installers
 * and orchestrators (such as StitchMonit).
 *
 * Rotation policy: publish an overlap release signed by the active key whose `RELEASE_KEYS` map
 * carries both the retiring key and the new key (`stitchmux-YYYY-MM`), then switch the CI signing
 * secret in a subsequent release and remove the retired key after the fleet settles.
 */
export const RELEASE_PUBLIC_KEY_SPKI_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA+gAgiNI/IuwkchEFCcyvQQf8RnNUWccBUyIebaJEu9E=',
  '-----END PUBLIC KEY-----',
].join('\n');

export const RELEASE_KEYS: Readonly<Record<string, string>> = {
  // Compiled Ed25519 trust root for signed StitchMux releases (`STITCHMUX_RELEASE_SIGNING_KEY`).
  [RELEASE_KEY_ID]: '+gAgiNI/IuwkchEFCcyvQQf8RnNUWccBUyIebaJEu9E=',
};

/** The keys this machine accepts: the compiled ones, plus any its own `machine.json` adds for a
 *  release feed it signs itself (a self-hosted mirror, a test). Editing that file already takes the
 *  access that replacing the bundle does, so it grants nothing new. */
export function releaseTrust(m: Pick<MachineConfig, 'releaseTrustKeys'>): CliTrustRoot {
  return { keys: { ...RELEASE_KEYS, ...(m.releaseTrustKeys ?? {}) } };
}
