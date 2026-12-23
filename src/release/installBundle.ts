import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { ExclusiveLockError } from 'stitchkit/files';
import { ensureShim } from '../boot/installedApp.ts';
import { ownsInstallation } from '../boot/ownership.ts';
import { APP_BUNDLE } from '../config/paths.ts';
import { atomicWrite, copyFileAtomic } from '../util/atomic.ts';
import { selfExecEnv } from '../util/env.ts';
import { withLock } from '../util/lock.ts';
import { log } from '../util/log.ts';
import { compareSemver } from '../util/version.ts';

/** A rule said no: an older version, or another installation at the same time. */
export class InstallRefusal extends Error {
  override readonly name = 'InstallRefusal';
}

export interface InstalledBundle {
  readonly action: 'installed' | 'updated' | 'noop';
  readonly fromVersion: string | null;
  readonly toVersion: string;
}

export interface InstallBundleOptions {
  /** The bundle to install, already proven. It is copied, and stays where it is. */
  readonly candidate: string;
  readonly version: string;
  /** A person asked for an older one. */
  readonly allowOlder?: boolean;
  /** Stops before the installed bundle is replaced, or puts it back. */
  readonly signal?: AbortSignal;
  /** Where to install; the default is what this machine launches. */
  readonly target?: string;
}

/** Run a bundle's `version` to read what we're about to install (for nice 0.0.1→0.0.2 logs).
 *  Spawns bun by ABSOLUTE path (`process.execPath`), never bare "bun": the daemon runs under
 *  launchd/systemd with a restricted PATH that does NOT include ~/.bun/bin, so bare "bun" is "not
 *  found" → empty output → preflight reads version "?" → every auto-update aborts. This is the
 *  whole self-update feature; it must not depend on PATH. stderr is surfaced on failure so a future
 *  breakage isn't silently swallowed (the original bug hid here for exactly that reason). */
export async function bundleVersion(path: string): Promise<string> {
  const { code, stdout, stderr } = await runBundle(path, ['version']);
  const version = stdout.trim().replace(/^stitchmux\s+/, '');
  if (version === '')
    log.warn({
      msg: 'bundleVersion: candidate failed to report version',
      path,
      code,
      stderr,
    });
  return version || '?';
}

async function runBundle(
  path: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn([process.execPath, '--no-install', path, ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: selfExecEnv(),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr: stderr.trim().slice(0, 300) };
  } catch (error) {
    return { code: -1, stdout: '', stderr: String(error) };
  }
}

/** Load-test a candidate bundle BEFORE it replaces the live one: `bun candidate version`
 *  must exit cleanly and print the expected version. Catches the deadliest failure class
 *  (bundle that won't even parse/load → daemon dead → auto-updater dead with it). */
export async function preflightBundle(
  path: string,
  expectedVersion: string,
): Promise<string | null> {
  const got = await bundleVersion(path);
  if (got === expectedVersion) return null;
  return `preflight failed — candidate bundle reports version "${got}", expected "${expectedVersion}". ABORTED (live bundle untouched)`;
}

/** The digest of the bytes in `${target}.bak`, recorded whenever a backup is taken, so a rollback
 *  installs exactly what was replaced and refuses a corrupted or swapped backup. */
const backupPath = (target: string): string => `${target}.bak`;
const backupDigestPath = (target: string): string => `${backupPath(target)}.sha256`;

const sha256Of = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

/** One installation at a time, whoever runs it: the second is refused instead of queued. */
async function exclusively<T>(target: string, run: () => Promise<T>): Promise<T> {
  try {
    return await withLock(`${target}.update-lock`, run, 'StitchMux installation', 0);
  } catch (error) {
    if (error instanceof ExclusiveLockError)
      throw new InstallRefusal(`another installation is running: ${error.message}`, {
        cause: error,
      });
    throw error;
  }
}

/**
 * Put a proven bundle in the place this machine launches, with the programs it carries and the PATH
 * command, or leave everything as it was. `install.sh`, `stitchmux update` and the daemon install
 * through this one function and one lock.
 *
 * The bundle is replaced by a rename, so an interruption leaves the old one or the new one, never a
 * part; what a killed run did not reach, the next run completes.
 */
export async function installBundle(
  options: InstallBundleOptions,
): Promise<InstalledBundle> {
  const { candidate, version, signal, target = APP_BUNDLE } = options;
  mkdirSync(dirname(target), { recursive: true });
  return await exclusively(target, async () => {
    const present = existsSync(target);
    const fromVersion = present ? await bundleVersion(target) : null;
    if (
      fromVersion !== null &&
      fromVersion !== '?' &&
      options.allowOlder !== true &&
      compareSemver(version, fromVersion) < 0
    )
      throw new InstallRefusal(`${fromVersion} is installed; ${version} is older`);

    const next = readFileSync(candidate);
    const previous = present ? readFileSync(target) : null;
    const replaces = previous === null || !previous.equals(next);
    if (replaces) {
      const bad = await preflightBundle(candidate, version);
      if (bad !== null) throw new Error(bad);
      signal?.throwIfAborted();
      if (previous !== null) {
        // A failed backup aborts the swap; a claimed rollback must contain the actual predecessor.
        copyFileAtomic(target, backupPath(target));
        await atomicWrite(backupDigestPath(target), sha256Of(previous));
      }
      copyFileAtomic(candidate, target);
    }
    try {
      signal?.throwIfAborted();
      const laid = await layPrograms(target);
      signal?.throwIfAborted();
      const shim = ownsInstallation() ? await ensureShim() : false;
      const action =
        previous === null ? 'installed' : replaces || laid || shim ? 'updated' : 'noop';
      return { action, fromVersion, toVersion: version };
    } catch (error) {
      if (!replaces) throw error;
      if (previous === null) rmSync(target, { force: true });
      else {
        copyFileAtomic(backupPath(target), target);
        await layPrograms(target).catch((cause) =>
          log.error({
            msg: 'install: the previous programs were not put back',
            err: String(cause),
          }),
        );
      }
      throw error;
    }
  });
}

/** The programs a bundle carries are written by that bundle; true when any of them changed. */
async function layPrograms(target: string): Promise<boolean> {
  const { code, stdout, stderr } = await runBundle(target, [
    'install',
    '--artifacts-only',
  ]);
  const answer = stdout.trim();
  if (code !== 0 || (answer !== 'written' && answer !== 'current'))
    throw new Error(
      `the bundle did not write its programs: ${stderr || answer || `exit ${code}`}`,
    );
  return answer === 'written';
}

/** Put the replaced bundle back, whole or not at all, and only if it is the backup that was taken. */
export async function restoreBackup(target = APP_BUNDLE): Promise<boolean> {
  const backup = backupPath(target);
  if (!existsSync(backup)) return false;
  await exclusively(target, async () => {
    const digest = backupDigestPath(target);
    const wanted = existsSync(digest) ? readFileSync(digest, 'utf8').trim() : null;
    const got = sha256Of(readFileSync(backup));
    if (wanted !== got)
      throw new Error(
        `${backup} is not the bundle that was replaced (${got}, not ${wanted})`,
      );
    copyFileAtomic(backup, target);
    await layPrograms(target);
  });
  return true;
}
