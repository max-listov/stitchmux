/** The files of a release of this tree, signed with a key of this run: TO is their folder, KEY gets the public half. */
import { generateKeyPairSync } from 'node:crypto';
const here = process.cwd();
const { buildBundle } = await import(`${here}/scripts/bundle.ts`);
const { buildInstaller } = await import(`${here}/scripts/installer/build.ts`);
const { sealReleaseSet } = await import(`${here}/scripts/installer/releaseSet.ts`);
const { VERSION } = await import(`${here}/src/util/version.ts`);
const { TO: folder, KEY: file } = process.env;
if (!folder || !file) throw new Error('TO and KEY');
const pair = generateKeyPairSync('ed25519');
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
if (!(await buildBundle(`${folder}/stitchmux.js`))) throw new Error('the bundle did not build');
await buildInstaller(`${folder}/install.sh`);
await sealReleaseSet({
  folder,
  version: VERSION,
  signingKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  trust: { keyId: 'lab', publicKeys: { lab: publicKey } },
});
await Bun.write(file, publicKey);
console.log(`the release of ${VERSION} is in ${folder}`);
