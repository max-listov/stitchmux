#!/usr/bin/env bun
/**
 * Prove that `install.sh` follows the family's contract: DevKit runs it into clean home folders,
 * again, over a newer version, with every file damaged, stopped half way and twice at once.
 *
 *   bun run installer:prove
 *
 * A clean home has no `machine.json`, so the installer starts and restarts no service here.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proveProductInstaller } from 'stitchdevkit/release/installable';
import { product } from '../../src/product.ts';
import { BUNDLE_ASSET } from '../../src/release/releaseSet.ts';
import { VERSION } from '../../src/util/version.ts';
import { buildBundle } from '../bundle.ts';
import { buildInstaller } from './build.ts';
import { sealReleaseSet } from './releaseSet.ts';

/** Lower than every release, so one tree is both the older release and the newer one. */
const OLDER = '0.0.1';

const work = await mkdtemp(join(tmpdir(), 'stitchmux-prove-'));
try {
  const folder = join(work, 'release');
  const olderFolder = join(work, 'older');
  await Promise.all([mkdir(folder), mkdir(olderFolder)]);
  if (!(await buildBundle(join(folder, BUNDLE_ASSET))))
    throw new Error('the bundle did not build');
  const bundle = await Bun.file(join(folder, BUNDLE_ASSET)).text();
  const older = bundle.replaceAll(`version: "${VERSION}"`, `version: "${OLDER}"`);
  if (older === bundle) throw new Error(`the bundle does not name ${VERSION}`);
  await Bun.write(join(olderFolder, BUNDLE_ASSET), older);
  for (const [target, version] of [
    [folder, VERSION],
    [olderFolder, OLDER],
  ] as const) {
    await buildInstaller(join(target, 'install.sh'));
    await sealReleaseSet({ folder: target, version });
  }
  const proof = await proveProductInstaller({
    product,
    folder,
    olderFolder,
    onCheck: ({ id, outcome, detail, milliseconds }) =>
      console.log(
        `${outcome.padEnd(8)}${id} · ${Math.round(milliseconds)} ms · ${detail}`,
      ),
  });
  console.log(
    proof.ok ? `install.sh of ${VERSION} is proven` : 'install.sh is not proven',
  );
  process.exitCode = proof.ok ? 0 : 1;
} finally {
  await rm(work, { recursive: true, force: true });
}
