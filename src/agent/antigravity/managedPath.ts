import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join, sep } from 'node:path';

export type ManagedPathKind = 'file' | 'directory';

/**
 * Canonicalize an Antigravity profile root directory (`dataDir`).
 * Canonicalizing the root first ensures legitimate OS symlinks above the profile (for example
 * `/var` -> `/private/var` on macOS) remain valid while every segment INSIDE the profile is
 * checked strictly against symlinks.
 */
export function canonicalAntigravityRoot(dataDir: string): string | null {
  try {
    const resolved = realpathSync(dataDir);
    const stat = lstatSync(resolved);
    return stat.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Resolve one relative path strictly inside an Antigravity profile directory without following any
 * symlink at any segment below the canonical `dataDir`.
 *
 * Fail-closed: returns `null` if the root is missing, any segment is empty/`..`/contains a path
 * separator, any segment is a symlink, the final entry does not match `kind`, or the final
 * `realpathSync` escapes the expected path.
 */
export function antigravityManagedPath(
  dataDir: string,
  segments: readonly string[],
  kind: ManagedPathKind,
): string | null {
  const root = canonicalAntigravityRoot(dataDir);
  if (root === null) return null;
  if (segments.length === 0) return kind === 'directory' ? root : null;

  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\') ||
      segment.includes('\0')
    ) {
      return null;
    }
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    const isLast = i === segments.length - 1;
    if (isLast) {
      if (kind === 'file' && !stat.isFile()) return null;
      if (kind === 'directory' && !stat.isDirectory()) return null;
    } else if (!stat.isDirectory()) {
      return null;
    }
  }

  try {
    const resolved = realpathSync(current);
    if (resolved !== current) return null;
    if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * Read a bounded UTF-8 file using `O_RDONLY | O_NOFOLLOW` + `fstatSync` so symlinks, non-regular
 * files (FIFOs, directories, devices), and files larger than `maxBytes` fail closed (`null`).
 */
export function readManagedFileUtf8(path: string, maxBytes: number): string | null {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    if (stat.size === 0) return '';
    const buf = Buffer.allocUnsafe(stat.size);
    let bytesRead = 0;
    while (bytesRead < stat.size) {
      const n = readSync(fd, buf, bytesRead, stat.size - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on read-only fd
      }
    }
  }
}
