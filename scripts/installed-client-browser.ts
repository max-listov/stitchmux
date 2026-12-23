import { join, resolve } from 'node:path';
import { buildClientPackage } from 'stitchkit/files/packaging';
import manifest from '../package.json' with { type: 'json' };
import { VERSION } from '../src/util/version.ts';
import { CLIENT_NAME } from './control-client-archive.ts';
import { CLIENT_FORBIDDEN_MODULES } from './package-client.ts';

/**
 * An archive supplied by CI or installed from npm has no in-process build proof.
 * Keep that installation external until StitchKit bundles the browser consumer.
 */
export async function proveInstalledClientRoot(consumer: string) {
  const entry = join(consumer, 'browser-root.ts');
  const tsconfig = join(consumer, 'tsconfig.json');
  await Bun.write(entry, `export * from '${CLIENT_NAME}';\n`);
  await Bun.write(
    tsconfig,
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'Preserve', strict: true, types: [] },
      files: ['browser-root.ts'],
    }),
  );
  const result = await buildClientPackage({
    name: 'stitchmux-browser-consumer',
    version: '0.0.0',
    entries: { '.': entry },
    tsconfig,
    outDir: join(consumer, 'browser-proof'),
    executables: { tsc: resolve(import.meta.dir, '../node_modules/.bin/tsc') },
    peerDependencies: {
      [CLIENT_NAME]: VERSION,
      stitchkit: manifest.peerDependencies.stitchkit,
      zod: manifest.dependencies.zod,
    },
    forbiddenModules: CLIENT_FORBIDDEN_MODULES,
    proof: {
      browserEntries: ['.'],
      exports: { '.': ['controlContract', 'createInjectedControlClient', 'refusals'] },
    },
  });
  const browser = result.proof.browser;
  if (browser?.entries[0] !== '.')
    throw new Error('Missing installed client browser proof');
  return browser;
}
