import { existsSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { HOME } from '../../util/home.ts';

export const LSREGISTER_PATH =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

function resolveTargetPath(appPath: string): string {
  if (existsSync(appPath)) {
    try {
      return realpathSync(appPath);
    } catch {
      return appPath;
    }
  }
  const parent = dirname(appPath);
  if (existsSync(parent)) {
    try {
      return join(realpathSync(parent), basename(appPath));
    } catch {
      return appPath;
    }
  }
  return appPath;
}

function runLsregister(
  flag: '-f' | '-u',
  appPath: string,
  options: { lsregisterPath?: string } = {},
): boolean {
  if (options.lsregisterPath === undefined && process.env.STITCHMUX_DISABLE_LSREGISTER === '1') {
    return false;
  }
  const bin = options.lsregisterPath ?? LSREGISTER_PATH;
  if (!bin || !existsSync(bin)) return false;
  try {
    Bun.spawnSync([bin, flag, resolveTargetPath(appPath)], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/** Best-effort force-register a bundle path with macOS LaunchServices. */
export function registerBundle(
  appPath: string,
  options: { lsregisterPath?: string } = {},
): boolean {
  return runLsregister('-f', appPath, options);
}

/** Best-effort unregister a bundle path from macOS LaunchServices. */
export function unregisterBundle(
  appPath: string,
  options: { lsregisterPath?: string } = {},
): boolean {
  return runLsregister('-u', appPath, options);
}

/** Invoke best-effort LaunchServices registration without masking an install or rollback error. */
export function safeRegisterBundle(register: (path: string) => void, appPath: string): void {
  try {
    register(appPath);
  } catch {
    // Best-effort LaunchServices registration must never mask a primary install or rollback failure.
  }
}

function canonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  return abs;
}

function existingAncestor(targetPath: string): string {
  let current = resolve(targetPath);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/**
 * Pick a same-volume staging directory outside LaunchServices-watched Applications folders
 * (`~/Applications`, `/Applications`) without creating directories before `st_dev` matches.
 */
export function resolveMacosStagingRoot(
  installed: string,
  bundleId: string,
  options: {
    home?: string;
    watchedDirs?: readonly string[];
    cachesDir?: string;
    deviceId?: (path: string) => number;
  } = {},
): string {
  const fallback = `${installed}.install.noindex`;
  if (!/^[A-Za-z0-9._-]+$/.test(bundleId) || bundleId === '.' || bundleId === '..') {
    return fallback;
  }
  const home = options.home ?? HOME;
  const appsDir = dirname(installed);
  const watched = new Set(
    (options.watchedDirs ?? [join(home, 'Applications'), '/Applications']).map((dir) =>
      canonicalPath(dir),
    ),
  );
  if (!watched.has(canonicalPath(appsDir))) return fallback;
  const preferred = join(
    options.cachesDir ?? join(home, 'Library', 'Caches'),
    bundleId,
    'install.noindex',
  );
  const deviceId = options.deviceId ?? ((path: string) => statSync(path).dev);
  try {
    if (deviceId(existingAncestor(preferred)) === deviceId(appsDir)) return preferred;
  } catch {
    return fallback;
  }
  return fallback;
}

/** Remove `directory` only when empty so concurrent sibling staging directories stay intact. */
export function removeDirIfEmpty(directory: string): void {
  try {
    rmdirSync(directory);
  } catch {
    // Keep non-empty sibling staging directories intact.
  }
}
