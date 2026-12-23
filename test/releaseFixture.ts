import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealInstallableRelease } from 'stitchdevkit/release/installable';
import { product } from '../src/product.ts';

export interface ReleaseKey {
  readonly publicKey: string;
  readonly privateKey: string;
}

export function releaseKey(): ReleaseKey {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** The least a bundle does for an installation: it says its version and writes its programs. */
export const fakeBundle = (
  version: string,
  programs = "console.log('current')",
): string =>
  `if (process.argv[2] === 'version') console.log('stitchmux ${version}');\nelse { ${programs} }\n`;

/** A folder with a release sealed by DevKit, as CI seals one. */
export async function sealedRelease(input: {
  readonly version: string;
  readonly bundle: string | Uint8Array;
  readonly key: ReleaseKey;
  readonly builtAt?: string;
}): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), 'stitchmux-release-'));
  writeFileSync(join(folder, 'stitchmux.js'), input.bundle);
  writeFileSync(join(folder, 'install.sh'), '#!/bin/sh\n');
  await sealInstallableRelease({
    folder,
    product: { ...product, publicKeys: { 'test-key': input.key.publicKey } },
    release: {
      version: input.version,
      requires: [],
      assets: [{ name: 'stitchmux.js', platform: 'any', arch: 'any', kind: 'bundle' }],
      ...(input.builtAt === undefined ? {} : { builtAt: input.builtAt }),
    },
    privateKeys: [input.key.privateKey],
  });
  return folder;
}

/** A feed on this machine that serves such a folder, and what was asked of it. */
export function serveRelease(folder: () => string) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const name = new URL(request.url).pathname.slice(1);
      requests.push(name);
      try {
        return new Response(readFileSync(join(folder(), name)));
      } catch {
        return new Response('missing', { status: 404 });
      }
    },
  });
  return {
    url: new URL('/manifest.json', server.url).href,
    requests,
    stop: () => server.stop(true),
  };
}
