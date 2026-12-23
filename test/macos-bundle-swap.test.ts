import { afterAll, beforeEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  installMacosAppBundle,
  type MacosBundleInstallDeps,
  type MacosBundleVerification,
} from '../src/boot/macos/bundle.ts';
import {
  MACOS_APP_DISPLAY_NAME,
  MACOS_DEFAULT_BUNDLE_ID,
} from '../src/boot/macos/launcherSource.ts';

/**
 * What StitchMux asks of StitchKit's `replaceAppBundle`: where a candidate is built, that both the
 * candidate and the installed bundle are verified, and that a bad one never stays installed.
 */

const work = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-macos-swap-test-')));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const VALID: MacosBundleVerification = {
  ok: true,
  bundleId: MACOS_DEFAULT_BUNDLE_ID,
  displayName: MACOS_APP_DISPLAY_NAME,
  authority: 'Developer ID Application: Example',
  teamId: 'EXAMPLE123',
  error: null,
};
const INVALID: MacosBundleVerification = {
  ...VALID,
  ok: false,
  error: 'signature invalid',
};

let home: string;
let events: string[];
beforeEach(() => {
  home = mkdtempSync(join(work, 'home-'));
  events = [];
});

const installedApp = () => join(home, 'Applications', 'stitchmux.app');
const stagingRoot = () =>
  join(home, 'Library', 'Caches', MACOS_DEFAULT_BUNDLE_ID, 'install.noindex');
const installedTag = () => readFileSync(join(installedApp(), 'tag'), 'utf8');

async function swapDirectories(left: string, right: string): Promise<void> {
  const pivot = join(home, 'pivot');
  renameSync(left, pivot);
  renameSync(right, left);
  renameSync(pivot, right);
}

function install(
  tag: string,
  deps: MacosBundleInstallDeps = {},
): ReturnType<typeof installMacosAppBundle> {
  return installMacosAppBundle({
    home,
    identity: 'DEV-ID',
    deps: {
      build(staged) {
        expect(staged.startsWith(`${stagingRoot()}/`)).toBe(true);
        mkdirSync(staged, { recursive: true });
        writeFileSync(join(staged, 'tag'), tag);
      },
      verify: () => VALID,
      ...deps,
      adapter: {
        swapDirectories,
        async registerBundle(path) {
          events.push(`register ${basename(path)}`);
        },
        async forgetRegistration(path) {
          events.push(`forget ${basename(path)}`);
        },
        ...deps.adapter,
      },
    },
  });
}

test('a bundle is built outside Applications, installed, replaced, and leaves nothing behind', async () => {
  const first = await install('v1');
  expect(first).toMatchObject({ state: 'installed', appPath: installedApp() });
  expect(installedTag()).toBe('v1');

  events = [];
  await install('v2');
  expect(installedTag()).toBe('v2');
  expect(events[0]).toBe('forget stitchmux.app');
  expect(events).toContain('register stitchmux.app');
  expect(readdirSync(join(home, 'Applications'))).toEqual(['stitchmux.app']);
  expect(existsSync(stagingRoot())).toBe(false);
});

test('a build that fails or does not verify never reaches the installed bundle', async () => {
  await install('stable');
  await expect(
    install('unbuilt', {
      build() {
        throw new Error('codesign refused');
      },
    }),
  ).rejects.toThrow(/codesign refused/);
  await expect(install('unsigned', { verify: () => INVALID })).rejects.toThrow(
    /signature invalid/,
  );
  expect(installedTag()).toBe('stable');
  expect(existsSync(stagingRoot())).toBe(false);
});

test('a bundle that fails its check once installed is rolled back', async () => {
  await install('stable');
  await expect(
    install('broken', {
      verify: (path) => (path === installedApp() ? INVALID : VALID),
    }),
  ).rejects.toThrow(/signature invalid/);
  expect(installedTag()).toBe('stable');
  expect(existsSync(stagingRoot())).toBe(false);
});

test('when the rollback fails too, the previous bundle is kept for recovery', async () => {
  await install('stable');
  let swaps = 0;
  await expect(
    install('broken', {
      verify: (path) => (path === installedApp() ? INVALID : VALID),
      adapter: {
        async swapDirectories(left, right) {
          swaps += 1;
          if (swaps === 2) throw new Error('rollback refused');
          await swapDirectories(left, right);
        },
      },
    }),
  ).rejects.toMatchObject({ rolledBack: false });
  const [candidate = ''] = readdirSync(stagingRoot());
  expect(
    readFileSync(join(stagingRoot(), candidate, 'stitchmux.app', 'tag'), 'utf8'),
  ).toBe('stable');
});
