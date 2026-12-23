import { product } from '../product.ts';
import type { MachineConfig } from '../types.ts';

/** The key the CI secret `STITCHMUX_RELEASE_SIGNING_KEY` belongs to. */
export const RELEASE_KEY_ID =
  'stitchmux-2026-11' satisfies keyof typeof product.publicKeys;

/**
 * The keys StitchMux releases are signed with, compiled into the bundle (`src/product.ts`).
 *
 * A trust root fetched at runtime from the same place as the release would prove nothing: whoever
 * can replace the release could replace it too.
 */
export const RELEASE_KEYS: Readonly<Record<string, string>> = product.publicKeys;

/** The keys this machine accepts: the compiled ones, plus any its own `machine.json` adds for a
 *  release feed it signs itself (a self-hosted mirror, a test). Editing that file already takes the
 *  access that replacing the bundle does, so it grants nothing new. */
export function releaseKeys(
  m: Pick<MachineConfig, 'releaseTrustKeys'>,
): readonly string[] {
  return Object.values({ ...RELEASE_KEYS, ...(m.releaseTrustKeys ?? {}) });
}
