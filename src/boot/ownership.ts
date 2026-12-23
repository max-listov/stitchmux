import { DATA_DIR, DEFAULT_DATA_DIR } from '../config/paths.ts';
import { processEnv } from '../env.ts';
import { IS_DEV } from '../util/env.ts';

/**
 * Only the default installation may change what the machine shares with it: the PATH command and
 * the boot unit. Both are written to point at THIS process's program, so a daemon started from an
 * isolated data root or from source would aim them at a bundle the next boot cannot rely on. The
 * boot unit's name alone does not protect it — a test machine carried the production label, and a
 * full test run as root on a systemd host rewrote the live unit at a temporary bundle that was gone
 * by the next restart.
 */
export function ownsInstallation(
  dataDir: string = DATA_DIR,
  isDev: boolean = IS_DEV,
  pluginMode: boolean = processEnv.STITCHMUX_PLUGIN_MODE === '1' ||
    processEnv.STITCHMUX_PLUGIN_MODE === 'true',
): boolean {
  if (pluginMode) return false;
  return !isDev && dataDir === DEFAULT_DATA_DIR;
}
