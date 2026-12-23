import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { product } from '../product.ts';

/** Where the files of one release come from. Both kinds pass the same check (`releaseSet.ts`). */
export interface ReleaseFiles {
  /** A URL or a folder, for messages. */
  readonly origin: string;
  /** Every listed file is at hand, so every one of them is checked. */
  readonly isWhole: boolean;
  read(name: string): Promise<Uint8Array>;
}

/** The largest file a release may hold; the bundle is a few megabytes. */
export const MAX_RELEASE_FILE_BYTES = 128 * 1024 * 1024;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The address of the newest published release, which a new machine follows. */
export const LATEST_RELEASE_URL = `https://github.com/${product.repository}/releases/latest/download/manifest.json`;

/** The files of exactly this version. */
export const releaseUrl = (version: string): string =>
  `https://github.com/${product.repository}/releases/download/v${version}/manifest.json`;

/** Defeat the CDN edge cache in front of the release.
 *
 *  A `cache-control: no-cache` REQUEST header is not enough — measured, not assumed: minutes after
 *  publishing, the same host fetched 0.9.1 with the header and 0.9.2 with a unique query string, and
 *  every release today first reported "already on latest". The files live behind a redirect from a
 *  `…/latest/download/…` URL, and it is the redirect that the edge holds; a query string makes the
 *  cache key unique and sidesteps it. Without this the whole fleet lags a release behind for as long
 *  as the edge decides to hold, which is precisely what auto-update exists to avoid. */
export function cacheBusted(url: string, nonce: number): string {
  return `${url}${url.includes('?') ? '&' : '?'}stitchmux=${nonce}`;
}

/** A published release: the files beside the one `url` names. */
export function publishedFiles(
  url: string,
  fetch: (url: string, init: RequestInit) => Promise<Response>,
): ReleaseFiles {
  const nonce = Date.now();
  return {
    origin: new URL('.', url).href,
    isWhole: false,
    async read(name) {
      const address = new URL(name, url).href;
      let response: Response;
      try {
        response = await fetch(cacheBusted(address, nonce), {
          headers: { 'cache-control': 'no-cache' },
        });
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`${address} did not answer: ${reason}`, { cause });
      }
      if (!response.ok) throw new Error(`${address} answers HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_RELEASE_FILE_BYTES)
        throw new Error(`${address} is too large`);
      return bytes;
    },
  };
}

/** The same files in a local folder. A link in it could point anywhere: only regular files count. */
export function folderFiles(folder: string): ReleaseFiles {
  const root = resolve(folder);
  return {
    origin: root,
    isWhole: true,
    async read(name) {
      if (!FILE_NAME.test(name)) throw new Error(`${name} is not a plain file name`);
      const file = await open(
        join(root, name),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_RELEASE_FILE_BYTES)
          throw new Error(`${name} is not a file of a release`);
        return new Uint8Array(await file.readFile());
      } finally {
        await file.close();
      }
    },
  };
}
