import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  installMacosAppBundle,
  installVerifiedBundle,
  type MacosBundleVerification,
  registerBundle,
  resolveMacosStagingRoot,
  unregisterBundle,
} from '../src/boot/macos/bundle.ts';
import {
  MACOS_APP_DISPLAY_NAME,
  MACOS_DEFAULT_BUNDLE_ID,
} from '../src/boot/macos/launcherSource.ts';

const work = mkdtempSync(join(tmpdir(), 'stitchmux-macos-swap-test-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function swapDirs(left: string, right: string, pivotBase: string): void {
  const pivot = `${pivotBase}-${Math.random().toString(36).slice(2)}.tmp`;
  renameSync(left, pivot);
  renameSync(right, left);
  renameSync(pivot, right);
}

function okVerification(bundleId = MACOS_DEFAULT_BUNDLE_ID): MacosBundleVerification {
  return {
    ok: true,
    bundleId,
    displayName: MACOS_APP_DISPLAY_NAME,
    authority: 'Developer ID Application: Example',
    teamId: 'EXAMPLE123',
    error: null,
  };
}

describe('resolveMacosStagingRoot escapes LaunchServices-watched Applications directories', () => {
  test('uses ~/Library/Caches/<bundle-id>/install.noindex on matching st_dev without side-effect mkdir', () => {
    const fakeHome = join(work, 'staging-home');
    const watchedApps = join(fakeHome, 'Applications');
    const customApps = join(fakeHome, 'CustomApps');
    const cachesDir = join(fakeHome, 'Library', 'Caches');
    mkdirSync(watchedApps, { recursive: true });
    mkdirSync(customApps, { recursive: true });

    const installed = join(watchedApps, 'stitchmux.app');
    const preferred = join(cachesDir, MACOS_DEFAULT_BUNDLE_ID, 'install.noindex');
    expect(resolveMacosStagingRoot(installed, MACOS_DEFAULT_BUNDLE_ID, { home: fakeHome })).toBe(
      preferred,
    );
    expect(existsSync(cachesDir)).toBe(false);
    expect(existsSync(preferred)).toBe(false);

    // Matching via symlinked watched directory resolves canonically.
    const symlinkApps = join(fakeHome, 'ApplicationsLink');
    symlinkSync(watchedApps, symlinkApps);
    expect(
      resolveMacosStagingRoot(join(symlinkApps, 'stitchmux.app'), MACOS_DEFAULT_BUNDLE_ID, {
        home: fakeHome,
      }),
    ).toBe(preferred);

    // Cross-device st_dev mismatch falls back beside `installed` without creating cachesDir.
    const fallback = `${installed}.install.noindex`;
    expect(
      resolveMacosStagingRoot(installed, MACOS_DEFAULT_BUNDLE_ID, {
        home: fakeHome,
        deviceId: (p) => (p === watchedApps ? 111 : 222),
      }),
    ).toBe(fallback);
    expect(existsSync(preferred)).toBe(false);

    // Stat failure during device probe falls back cleanly.
    expect(
      resolveMacosStagingRoot(installed, MACOS_DEFAULT_BUNDLE_ID, {
        home: fakeHome,
        deviceId: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBe(fallback);

    // Non-watched directory keeps staging beside `installed`.
    const customInstalled = join(customApps, 'stitchmux.app');
    expect(
      resolveMacosStagingRoot(customInstalled, MACOS_DEFAULT_BUNDLE_ID, { home: fakeHome }),
    ).toBe(`${customInstalled}.install.noindex`);

    // Malformed bundle ID falls back rather than escaping the caches directory.
    expect(resolveMacosStagingRoot(installed, '../escape', { home: fakeHome })).toBe(fallback);
  });
});

describe('installVerifiedBundle LaunchServices ordering and failure recovery', () => {
  test('unregisters installed before swap, unregisters staged before deletion, and registers installed last', () => {
    const dir = join(work, 'verified-swap');
    const installed = join(dir, 'Installed.app');
    const staged = join(dir, 'Staged.app');
    mkdirSync(installed, { recursive: true });
    mkdirSync(staged, { recursive: true });
    writeFileSync(join(installed, 'version.txt'), 'old');
    writeFileSync(join(staged, 'version.txt'), 'new');

    const events: Array<{ op: string; name: string; version?: string; stagedExists?: boolean }> =
      [];

    installVerifiedBundle(
      staged,
      installed,
      (p) => {
        events.push({ op: 'verify', name: basename(p) });
      },
      (left, right) => {
        events.push({ op: 'exchange', name: basename(right) });
        swapDirs(left, right, join(dir, 'pivot'));
      },
      (p) => {
        expect(existsSync(p)).toBe(true);
        events.push({
          op: 'unregister',
          name: basename(p),
          version: readFileSync(join(p, 'version.txt'), 'utf8'),
        });
      },
      (p) => {
        events.push({ op: 'register', name: basename(p), stagedExists: existsSync(staged) });
      },
      (p) => {
        events.push({ op: 'removeTree', name: basename(p) });
        rmSync(p, { recursive: true, force: true });
      },
    );

    expect(existsSync(staged)).toBe(false);
    expect(readFileSync(join(installed, 'version.txt'), 'utf8')).toBe('new');
    expect(events).toEqual([
      { op: 'verify', name: 'Staged.app' },
      { op: 'unregister', name: 'Installed.app', version: 'old' },
      { op: 'exchange', name: 'Installed.app' },
      { op: 'verify', name: 'Installed.app' },
      { op: 'unregister', name: 'Staged.app', version: 'old' },
      { op: 'removeTree', name: 'Staged.app' },
      { op: 'register', name: 'Installed.app', stagedExists: false },
    ]);
  });

  test('preserves primary error when exchange or rollback fails even if best-effort register throws', () => {
    const dir = join(work, 'verified-negative');
    const installed = join(dir, 'Installed.app');
    const staged = join(dir, 'Staged.app');
    mkdirSync(installed, { recursive: true });
    mkdirSync(staged, { recursive: true });
    writeFileSync(join(installed, 'version.txt'), 'v1');
    writeFileSync(join(staged, 'version.txt'), 'v2');

    const events: string[] = [];
    const failingRegister = (p: string) => {
      events.push(`register-fail ${basename(p)}`);
      throw new Error('lsregister exec failed');
    };
    const recordUnregister = (p: string) => {
      events.push(`unregister ${basename(p)}`);
    };

    // 1. Exchange throws and recovery register also throws -> primary EXDEV error preserved.
    expect(() =>
      installVerifiedBundle(
        staged,
        installed,
        () => {},
        () => {
          events.push('exchange-fail');
          throw new Error('EXDEV');
        },
        recordUnregister,
        failingRegister,
      ),
    ).toThrow(/EXDEV/);
    expect(events).toEqual([
      'unregister Installed.app',
      'exchange-fail',
      'register-fail Installed.app',
    ]);

    // 2. Post-swap verify fails, FS rollback succeeds, and best-effort register throws -> must NOT escalate to AggregateError.
    events.length = 0;
    let verifyAttempt = 0;
    let caught: unknown = null;
    try {
      installVerifiedBundle(
        staged,
        installed,
        () => {
          verifyAttempt += 1;
          if (verifyAttempt === 2) throw new Error('corrupted post-swap');
        },
        (left, right) => {
          events.push('exchange');
          swapDirs(left, right, join(dir, 'pivot'));
        },
        recordUnregister,
        failingRegister,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(AggregateError);
    expect((caught as Error).message).toContain('corrupted post-swap');
    expect(readFileSync(join(installed, 'version.txt'), 'utf8')).toBe('v1');
    expect(readFileSync(join(staged, 'version.txt'), 'utf8')).toBe('v2');
    expect(events).toEqual([
      'unregister Installed.app',
      'exchange',
      'exchange',
      'register-fail Installed.app',
    ]);

    // 3. Post-swap verify fails AND FS rollback fails -> AggregateError, no register attempted.
    events.length = 0;
    verifyAttempt = 0;
    let exchangeAttempt = 0;
    let doubleFault: unknown = null;
    try {
      installVerifiedBundle(
        staged,
        installed,
        () => {
          verifyAttempt += 1;
          if (verifyAttempt === 2) throw new Error('post-swap bad');
        },
        (left, right) => {
          exchangeAttempt += 1;
          if (exchangeAttempt === 2) throw new Error('rollback failed');
          swapDirs(left, right, join(dir, 'pivot'));
        },
        recordUnregister,
        failingRegister,
      );
    } catch (error) {
      doubleFault = error;
    }
    expect(doubleFault).toBeInstanceOf(AggregateError);
    expect(events).toEqual(['unregister Installed.app']);
  });
});

describe('installMacosAppBundle staging, LaunchServices cleanup, and recovery', () => {
  test('stages in ~/Library/Caches, preserves sibling dirs via rmdir, and orders unregister/register on first and repeat installs', () => {
    const fakeHome = join(work, 'install-home');
    const appsDir = join(fakeHome, 'Applications');
    const expectedStagingRoot = join(
      fakeHome,
      'Library',
      'Caches',
      MACOS_DEFAULT_BUNDLE_ID,
      'install.noindex',
    );
    const siblingDir = join(expectedStagingRoot, 'sibling-work');
    mkdirSync(siblingDir, { recursive: true });

    let buildSeq = 0;
    const events: Array<{ op: string; name: string; exists: boolean; underCaches: boolean }> = [];
    const build = (destinationApp: string) => {
      buildSeq += 1;
      mkdirSync(destinationApp, { recursive: true });
      writeFileSync(join(destinationApp, 'tag'), `v${buildSeq}`);
    };
    const deps = {
      build,
      verify: () => okVerification(),
      exchange: (left: string, right: string) => swapDirs(left, right, join(fakeHome, 'swap')),
      unregister: (p: string) => {
        events.push({
          op: 'unregister',
          name: basename(p),
          exists: existsSync(p),
          underCaches: p.startsWith(expectedStagingRoot),
        });
      },
      register: (p: string) => {
        events.push({
          op: 'register',
          name: basename(p),
          exists: existsSync(p),
          underCaches: p.startsWith(expectedStagingRoot),
        });
      },
      removeTree: (p: string) => {
        events.push({
          op: 'removeTree',
          name: basename(p),
          exists: existsSync(p),
          underCaches: p.startsWith(expectedStagingRoot),
        });
        rmSync(p, { recursive: true, force: true });
      },
    };

    // First install (rename): stages under Caches, preserves sibling via rmdir.
    const first = installMacosAppBundle({ home: fakeHome, identity: 'DEV-ID', deps });
    expect(first.state).toBe('installed');
    expect(readFileSync(join(appsDir, 'stitchmux.app', 'tag'), 'utf8')).toBe('v1');
    expect(existsSync(join(appsDir, 'stitchmux.app.install.noindex'))).toBe(false);
    expect(existsSync(siblingDir)).toBe(true);
    expect(events.map((e) => [e.op, e.name, e.exists])).toEqual([
      ['unregister', 'Candidate.app', false],
      ['register', 'stitchmux.app', true],
      ['removeTree', expect.stringMatching(/^candidate-/), true],
    ]);
    expect(events[0]?.underCaches).toBe(true);

    // Remove sibling so the repeat install removes the empty stagingRoot via rmdir.
    rmSync(siblingDir, { recursive: true, force: true });
    events.length = 0;

    // Repeat install (swap): unregister installed -> unregister Candidate.app -> removeTree(Candidate.app) -> register installed -> removeTree(work) -> rmdir(stagingRoot).
    const second = installMacosAppBundle({ home: fakeHome, identity: 'DEV-ID', deps });
    expect(second.state).toBe('installed');
    expect(readFileSync(join(appsDir, 'stitchmux.app', 'tag'), 'utf8')).toBe('v2');
    expect(existsSync(join(appsDir, 'stitchmux.app.install.noindex'))).toBe(false);
    expect(existsSync(expectedStagingRoot)).toBe(false);
    expect(events.map((e) => [e.op, e.name, e.exists])).toEqual([
      ['unregister', 'stitchmux.app', true],
      ['unregister', 'Candidate.app', true],
      ['removeTree', 'Candidate.app', true],
      ['register', 'stitchmux.app', true],
      ['removeTree', expect.stringMatching(/^candidate-/), true],
    ]);
    expect(events[1]?.underCaches).toBe(true);
  });

  test('unregisters staged bundle on partial build failure or rollback, and preserves staging on AggregateError', () => {
    const fakeHome = join(work, 'failure-home');
    const appsDir = join(fakeHome, 'Applications');
    const expectedStagingRoot = join(
      fakeHome,
      'Library',
      'Caches',
      MACOS_DEFAULT_BUNDLE_ID,
      'install.noindex',
    );
    const events: Array<{ op: string; name: string; exists: boolean }> = [];
    const baseDeps = {
      unregister: (p: string) => {
        events.push({ op: 'unregister', name: basename(p), exists: existsSync(p) });
      },
      register: (p: string) => {
        events.push({ op: 'register', name: basename(p), exists: existsSync(p) });
      },
      removeTree: (p: string) => {
        events.push({ op: 'removeTree', name: basename(p), exists: existsSync(p) });
        rmSync(p, { recursive: true, force: true });
      },
    };

    // 1. Partial build failure: staged exists -> unregister before removeTree(work), no register, empty stagingRoot removed.
    expect(() =>
      installMacosAppBundle({
        home: fakeHome,
        identity: 'DEV-ID',
        deps: {
          ...baseDeps,
          build: (destinationApp) => {
            mkdirSync(destinationApp, { recursive: true });
            throw new Error('codesign failed');
          },
        },
      }),
    ).toThrow(/codesign failed/);
    expect(events).toEqual([
      { op: 'unregister', name: 'Candidate.app', exists: true },
      { op: 'removeTree', name: expect.stringMatching(/^candidate-/), exists: true },
    ]);
    expect(existsSync(expectedStagingRoot)).toBe(false);

    // 2. Post-swap verify failure with rollback: re-register installed, unregister Candidate.app before removeTree(work).
    events.length = 0;
    const installed = join(appsDir, 'stitchmux.app');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'tag'), 'stable');
    let verifyCalls = 0;
    expect(() =>
      installMacosAppBundle({
        home: fakeHome,
        identity: 'DEV-ID',
        deps: {
          ...baseDeps,
          build: (destinationApp) => {
            mkdirSync(destinationApp, { recursive: true });
            writeFileSync(join(destinationApp, 'tag'), 'broken');
          },
          verify: () => {
            verifyCalls += 1;
            if (verifyCalls === 2) {
              return {
                ok: false,
                bundleId: null,
                displayName: null,
                authority: null,
                teamId: null,
                error: 'post-swap signature invalid',
              };
            }
            return okVerification();
          },
          exchange: (left, right) => swapDirs(left, right, join(fakeHome, 'rollback-swap')),
        },
      }),
    ).toThrow(/post-swap signature invalid/);
    expect(readFileSync(join(installed, 'tag'), 'utf8')).toBe('stable');
    expect(events).toEqual([
      { op: 'unregister', name: 'stitchmux.app', exists: true },
      { op: 'register', name: 'stitchmux.app', exists: true },
      { op: 'unregister', name: 'Candidate.app', exists: true },
      { op: 'removeTree', name: expect.stringMatching(/^candidate-/), exists: true },
    ]);
    expect(existsSync(expectedStagingRoot)).toBe(false);

    // 3. Double failure (AggregateError): keepForRecovery preserves staging without unregister/removeTree.
    events.length = 0;
    let swapCalls = 0;
    verifyCalls = 0;
    let doubleError: unknown = null;
    try {
      installMacosAppBundle({
        home: fakeHome,
        identity: 'DEV-ID',
        deps: {
          ...baseDeps,
          build: (destinationApp) => {
            mkdirSync(destinationApp, { recursive: true });
            writeFileSync(join(destinationApp, 'tag'), 'candidate');
          },
          verify: () => {
            verifyCalls += 1;
            if (verifyCalls === 2) {
              return {
                ok: false,
                bundleId: null,
                displayName: null,
                authority: null,
                teamId: null,
                error: 'verify broke',
              };
            }
            return okVerification();
          },
          exchange: (left, right) => {
            swapCalls += 1;
            if (swapCalls === 2) throw new Error('rollback exchange failed');
            swapDirs(left, right, join(fakeHome, 'double-swap'));
          },
        },
      });
    } catch (error) {
      doubleError = error;
    }
    expect(doubleError).toBeInstanceOf(AggregateError);
    expect(events).toEqual([{ op: 'unregister', name: 'stitchmux.app', exists: true }]);
    expect(existsSync(expectedStagingRoot)).toBe(true);
  });
});

describe('registerBundle and unregisterBundle test isolation and invocation', () => {
  test('never invokes host lsregister under bun test and spawns explicit binary with realpath', () => {
    const dir = join(work, 'lsregister-shim');
    const appDir = join(dir, 'Probe.app');
    const linkDir = join(dir, 'Link');
    mkdirSync(appDir, { recursive: true });
    symlinkSync(dir, linkDir);

    // Default call under test/preload.ts must be a no-op (never touch host lsregister).
    expect(registerBundle(appDir)).toBe(false);
    expect(unregisterBundle(appDir)).toBe(false);

    // Missing explicit binary is a clean no-op (e.g. Linux hosts).
    const missingBin = join(dir, 'no-such-lsregister');
    expect(registerBundle(appDir, { lsregisterPath: missingBin })).toBe(false);
    expect(unregisterBundle(appDir, { lsregisterPath: missingBin })).toBe(false);

    // Explicit executable shim records exact flags and canonical realpath.
    const logPath = join(dir, 'lsregister.log');
    const fakeBin = join(dir, 'fake-lsregister.sh');
    writeFileSync(fakeBin, `#!/bin/sh\nprintf '%s|%s\\n' "$1" "$2" >> "${logPath}"\n`);
    chmodSync(fakeBin, 0o755);

    const viaLink = join(linkDir, 'Probe.app');
    expect(unregisterBundle(viaLink, { lsregisterPath: fakeBin })).toBe(true);
    expect(registerBundle(viaLink, { lsregisterPath: fakeBin })).toBe(true);

    const canonical = realpathSync(appDir);
    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    expect(lines).toEqual([`-u|${canonical}`, `-f|${canonical}`]);
  });
});
