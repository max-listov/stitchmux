import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSafeFetch } from 'stitchkit/server';
import { restartBoot } from '../boot/install.ts';
import { APP_BUNDLE, STAGED_BUNDLE } from '../config/paths.ts';
import { product } from '../product.ts';
import type { MachineConfig } from '../types.ts';
import { log } from '../util/log.ts';
import { compareSemver, VERSION } from '../util/version.ts';
import { readReleaseCheck, recordReleaseCheck } from './check.ts';
import { bundleVersion, installBundle, restoreBackup } from './installBundle.ts';
import { MAX_RELEASE_FILE_BYTES, publishedFiles } from './releaseFiles.ts';
import { type ReleaseSet, readReleaseSet } from './releaseSet.ts';
import { restartDaemon } from './restartDaemon.ts';
import { releaseKeys } from './trust.ts';

export async function rollback(m: MachineConfig): Promise<number> {
  if (!(await restoreBackup())) {
    console.log('update: no backup (.bak) to roll back to');
    return 1;
  }
  await restartBoot(m);
  log.info({ msg: 'update: rolled back to .bak bundle' });
  console.log('rolled back to previous bundle; daemon bounced (sessions keep running).');
  return 0;
}

export async function applyLocal(m: MachineConfig): Promise<number> {
  const ver = await bundleVersion(STAGED_BUNDLE);
  console.log(`updating ${VERSION} → ${ver} (local staged build)…`);
  log.info({ msg: 'update: applying local staged build', from: VERSION, to: ver });
  // `decideUpdate` has already refused an older build nobody forced.
  await installBundle({ candidate: STAGED_BUNDLE, version: ver, allowOlder: true });
  rmSync(STAGED_BUNDLE, { force: true }); // the staged build is consumed
  await restartDaemon(m, ver);
  console.log(
    `updated to ${ver}. daemon bounced; sessions pick up new code on next restart (all at once: stitchmux restart --all). rollback: stitchmux update --rollback`,
  );
  return 0;
}

/** Longer than a bundle takes on a slow line; an idle connection is given up much earlier. */
const DOWNLOAD_TIMEOUT_MS = 600_000;
const IDLE_TIMEOUT_MS = 30_000;

/** The release beside this machine's `releaseUrl`, proven. Its bundle is not downloaded yet. */
export async function fetchRelease(
  m: MachineConfig,
  url: string,
): Promise<ReleaseSet | string> {
  const fetch = createSafeFetch({
    // A feed on this machine's own network is stated in machine.json; it may also be plain http.
    requireHttps: !m.releaseAllowPrivateHosts,
    allowPrivateHosts: m.releaseAllowPrivateHosts,
    bodyTimeoutMs: DOWNLOAD_TIMEOUT_MS,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    maxResponseBytes: MAX_RELEASE_FILE_BYTES,
  });
  try {
    return await readReleaseSet({
      files: publishedFiles(url, fetch),
      publicKeys: releaseKeys(m),
    });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The outcome of an update decision. Pure `decideUpdate` returns one of these; `cmdUpdate` only
 *  EXECUTES it — so `--check` is guaranteed read-only (it can only ever produce a `print`). */
export type UpdateDecision =
  | { kind: 'apply-staged' }
  | { kind: 'apply-remote' }
  | { kind: 'print'; code: number; text: string };

/**
 * Decide what `stitchmux update` should do — PURE (no fs, no network, no side effects), so it's fully
 * testable and `--check` can never mutate by construction. Inputs are already-resolved versions:
 * `staged` = the local staged bundle's version ("?" if present-but-unreadable, null if absent),
 * `release` = the fetched release version (null if no releaseUrl / not fetched).
 *
 * Two rules this encodes (the 0.1.17 landmine):
 *  1. `--check` ALWAYS returns a `print` — it never applies anything, staged or remote.
 *  2. A staged bundle only wins if it is NEWER than (or equal to) the running version. A stale/older
 *     or unreadable staged build ("forgotten `bun run stage`") is REFUSED as a downgrade unless
 *     `--force` — it no longer silently downgrades the machine.
 */
export function decideUpdate(i: {
  check: boolean;
  force: boolean;
  current: string;
  staged: string | null;
  release: string | null;
  hasReleaseUrl: boolean;
  /** Whether the bundle this machine launches from is actually on disk. A version match is not
   *  evidence of a working install: the running process holds its code in memory and keeps
   *  answering long after the file is gone, which is exactly how a wiped cache stayed invisible
   *  until someone typed a command. Absent means repair, whatever the versions say. */
  bundlePresent: boolean;
}): UpdateDecision {
  if (i.staged !== null) {
    // Unreadable ("?") counts as "not newer" — never apply a bundle whose version we can't confirm.
    const notNewer = i.staged === '?' || compareSemver(i.staged, i.current) < 0;
    if (i.check) {
      return {
        kind: 'print',
        code: 0,
        text: notNewer
          ? `staged local build ${i.staged} present but NOT newer than current ${i.current} — 'stitchmux update' would refuse it as a downgrade (a forgotten 'bun run stage'?). remove: rm ${STAGED_BUNDLE}  ·  or force: stitchmux update --force`
          : `staged local build ${i.staged} present — 'stitchmux update' would apply it (local test build), NOT the release. remove to track releases again: rm ${STAGED_BUNDLE}`,
      };
    }
    if (notNewer && !i.force) {
      return {
        kind: 'print',
        code: 1,
        text: `update: staged local build ${i.staged} is not newer than current ${i.current} — refusing to downgrade (usually a forgotten 'bun run stage'). remove it: rm ${STAGED_BUNDLE}  ·  or force: stitchmux update --force`,
      };
    }
    return { kind: 'apply-staged' };
  }

  // No staged bundle → the release path.
  if (!i.hasReleaseUrl || i.release === null) {
    return {
      kind: 'print',
      code: i.check ? 0 : 1,
      text: 'update: nothing staged (no staged/stitchmux.js in the cache) and no releaseUrl. Stage one (dev checkout): bun run stage',
    };
  }
  const cmp = compareSemver(i.current, i.release);
  if (!i.bundlePresent && !i.check) return { kind: 'apply-remote' };
  if (!i.bundlePresent && i.check) {
    return {
      kind: 'print',
      code: 0,
      text: `bundle missing from ${APP_BUNDLE} — 'stitchmux update' would restore ${i.release} (the running process is serving from memory)`,
    };
  }
  if (!i.force && cmp >= 0) {
    return {
      kind: 'print',
      code: 0,
      text:
        cmp === 0
          ? `already on latest (${i.current})`
          : `local ${i.current} ahead of release ${i.release}${i.check ? '' : ' (--force to override)'}`,
    };
  }
  if (i.check) {
    return {
      kind: 'print',
      code: 0,
      text: `update available: ${i.current} → ${i.release}\nwhat changed: https://github.com/${product.repository}/releases/tag/v${i.release}\nrun: stitchmux update`,
    };
  }
  return { kind: 'apply-remote' };
}

/** Download the bundle of a proven release and install it. An error is answered, not thrown. */
export async function applyRelease(
  release: ReleaseSet,
  allowOlder = false,
): Promise<string | null> {
  const work = mkdtempSync(join(tmpdir(), 'stitchmux-update-'));
  try {
    const candidate = join(work, 'stitchmux.js');
    writeFileSync(candidate, await release.readBundle());
    await installBundle({ candidate, version: release.manifest.version, allowOlder });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Whether the daemon may take this release on its own yet.
 *
 * A release reaches one machine first and is watched there before the others get it; a daemon that
 * takes whatever is newest the moment it is published ends that window from the outside. So an
 * unattended update waits until this machine has known the release for `settleSeconds`, and a person
 * who runs `stitchmux update` is not asked to wait.
 */
export function releaseSettled(
  seenAt: string | null,
  settleSeconds: number,
  nowMs: number,
): boolean {
  if (settleSeconds === 0) return true;
  const seen = seenAt === null ? Number.NaN : Date.parse(seenAt);
  return !Number.isNaN(seen) && nowMs - seen >= settleSeconds * 1000;
}

/** Daemon auto-update tick: verify/install and return whether a restart is needed.
 *  Never await a service-manager restart from inside the daemon being stopped: its managed
 *  schedule must settle before shutdown can drain. The caller requests normal process shutdown.
 *
 *  The missing-file arm is not a nicety. A running daemon serves from memory, so a deleted bundle
 *  changes nothing it can observe about itself while making it unable to ever start again; version
 *  equality then reads as "healthy" for as long as the process happens to live. */
export async function autoUpdateOnce(m: MachineConfig): Promise<boolean> {
  if (m.pluginMode) return false;
  if (!m.releaseUrl) return false;
  const release = await fetchRelease(m, m.releaseUrl);
  // Written down whether or not it succeeded, and BEFORE acting on it. This is the only place in the
  // system that looks at "what should be running" from the machine itself, and a fleet view needs
  // the failed attempt as much as the successful one: a machine that cannot reach the release feed
  // has not fallen behind, it has stopped being able to say.
  await recordReleaseCheck(
    m,
    typeof release === 'string' ? null : release.manifest,
    new Date().toISOString(),
  );
  if (typeof release === 'string') {
    log.warn({ msg: 'auto-update check failed', err: release });
    return false;
  }
  const { version } = release.manifest;
  const missing = !existsSync(APP_BUNDLE);
  if (!missing && compareSemver(VERSION, version) >= 0) {
    log.debug({
      msg: 'auto-update check: no newer release',
      local: VERSION,
      remote: version,
    });
    return false;
  }
  // A bundle gone from disk is restored at once: that is this machine unable to start, not a
  // new release being tried.
  const seenAt = readReleaseCheck(m)?.seenAt ?? null;
  if (!missing && !releaseSettled(seenAt, m.autoUpdateSettleSeconds, Date.now())) {
    log.info({
      msg: 'auto-update waits for the release to settle',
      to: version,
      seenAt,
      settleSeconds: m.autoUpdateSettleSeconds,
    });
    return false;
  }
  if (missing)
    log.warn({
      msg: 'bundle missing from disk — restoring it',
      path: APP_BUNDLE,
      version,
    });
  else log.info({ msg: 'auto-update seen', from: VERSION, to: version });
  const err = await applyRelease(release);
  if (err) log.error({ msg: 'auto-update failed', to: version, err });
  else log.info({ msg: 'auto-update applied — daemon restart requested', to: version });
  return err === null;
}
