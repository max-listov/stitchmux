import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The one icon of everything StitchMux installs on a Mac: the octopus of
 * `docs/assets/stitchmux-mark-master.jpg` on Apple's rounded plate, 1024 pixels square. The release
 * build replaces this module with one that carries the picture.
 */
export function appIcon(): Uint8Array {
  return readFileSync(
    join(import.meta.dir, '..', '..', '..', 'docs', 'assets', 'stitchmux-app-icon.png'),
  );
}
