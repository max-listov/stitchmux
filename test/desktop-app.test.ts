import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as build from '../src/boot/desktop/build.ts';
import { DESKTOP_APP } from '../src/boot/desktop/identity.ts';
import {
  desktopStatus,
  installDesktop,
  packagedSources,
  uninstallDesktop,
} from '../src/boot/desktop/install.ts';
import { cmdApp } from '../src/commands/app.ts';
import { VERSION } from '../src/util/version.ts';

const mac = process.platform === 'darwin';
/** The smallest program: these tests are about the bundle around it, `bun run app:check` about the app. */
const program = {
  files: { 'Main.swift': '@main enum Main { static func main() {} }\n' },
};
/** One that stays, as an app that is open does, and shows nothing. */
const open = {
  files: {
    'Main.swift':
      'import Darwin\n@main enum Main { static func main() { sleep(120) } }\n',
  },
};
const problem = await build.compilerProblem();
if (problem !== null)
  console.warn(`desktop-app.test.ts does not build the app: ${problem}`);

let folder: string;
let app: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'stitchmux-desktop-test-'));
  app = join(folder, `${DESKTOP_APP.name}.app`);
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function plant(plist: string | null): string {
  mkdirSync(join(app, 'Contents'), { recursive: true });
  const file = join(app, 'Contents', 'Info.plist');
  writeFileSync(file, plist ?? 'not a property list');
  return file;
}
const plist = (bundleId: string, version = '0.0.1') =>
  `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>
`;

test.skipIf(mac)(
  'elsewhere the command says what it needs and that nothing else does',
  async () => {
    await expect(cmdApp(['status'])).rejects.toThrow('The app needs macOS');
  },
);

describe.skipIf(!mac)('the optional app', () => {
  test("another product's bundle is neither replaced, removed nor reported as ours", async () => {
    for (const [content, owner] of [
      [plist('com.example.other'), 'com.example.other'],
      [null, 'an unknown app'],
    ] as const) {
      const file = plant(content);
      const before = readFileSync(file, 'utf8');
      await expect(installDesktop(program, { app, open: false })).rejects.toThrow(
        `${app} belongs to ${owner}`,
      );
      await expect(uninstallDesktop(app)).rejects.toThrow(`belongs to ${owner}`);
      expect(await desktopStatus(app)).toEqual({
        installed: false,
        version: null,
        running: false,
        path: app,
      });
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
  });

  test('status reads the installed version, and removing leaves nothing', async () => {
    expect((await desktopStatus(app)).installed).toBe(false);
    plant(plist(DESKTOP_APP.bundleId, '9.8.7'));
    expect(await desktopStatus(app)).toEqual({
      installed: true,
      version: '9.8.7',
      running: false,
      path: app,
    });
    expect((await uninstallDesktop(app)).installed).toBe(false);
    expect(existsSync(app)).toBe(false);
  });

  describe.skipIf(problem !== null)('compiled here', () => {
    // A signature of this Mac's own: no keychain is asked.
    const chosen = process.env.STITCHMUX_SIGNING_IDENTITY;
    beforeEach(() => {
      process.env.STITCHMUX_SIGNING_IDENTITY = '-';
    });
    afterEach(() => {
      if (chosen === undefined) delete process.env.STITCHMUX_SIGNING_IDENTITY;
      else process.env.STITCHMUX_SIGNING_IDENTITY = chosen;
    });

    test('an installed app replaces the older one and carries the version of this StitchMux', async () => {
      plant(plist(DESKTOP_APP.bundleId));
      expect(await installDesktop(program, { app, open: false })).toEqual({
        installed: true,
        version: VERSION,
        running: false,
        path: app,
      });
    }, 120_000);

    test('an open app is open again when the new one does not get into place', async () => {
      await installDesktop(open, { app, open: false });
      const executable = join(app, 'Contents', 'MacOS', DESKTOP_APP.executable);
      const before = readFileSync(executable);
      const running = Bun.spawn([executable]);
      const opened: string[][] = [];
      const { runTool } = build;
      const tool = spyOn(build, 'runTool').mockImplementation(async (command, args) => {
        if (command !== '/usr/bin/open') return runTool(command, args);
        opened.push(args);
        return '';
      });
      // Nothing can be put into this folder, and nothing taken out of it.
      chmodSync(folder, 0o555);
      try {
        await expect(installDesktop(program, { app })).rejects.toThrow(app);
        expect(await running.exited).not.toBe(0);
        expect(opened).toEqual([['-g', app]]);
        expect(readFileSync(executable).equals(before)).toBe(true);
      } finally {
        chmodSync(folder, 0o755);
        tool.mockRestore();
        running.kill();
      }
    }, 240_000);
  });

  test('Swift 6.2 is the oldest compiler that will do, and an older one is named', () => {
    const named = (version: string) =>
      build.swiftProblem(
        `swift-driver version: 1.1 Apple Swift version ${version} (swiftlang)`,
      );
    expect(named('6.2')).toBeNull();
    expect(named('6.4.4')).toBeNull();
    expect(named('7.0')).toBeNull();
    expect(named('6.1.2')).toContain('this Mac has 6.1');
    expect(named('5.10')).toContain('this Mac has 5.10');
    expect(build.swiftProblem('no such thing')).toContain('did not name its version');
  });

  test('a checkout has no packaged sources and names the command that has them', async () => {
    expect(() => packagedSources()).toThrow('bun run app:install');
    await expect(cmdApp(['install', '--json'])).rejects.toThrow('bun run app:install');
  });

  test('status --json is one line of the status; an unknown action is refused', async () => {
    const write = spyOn(process.stdout, 'write').mockImplementation(
      (_text, encoding, done = encoding) => {
        if (typeof done === 'function') done(null);
        return true;
      },
    );
    try {
      expect(await cmdApp(['status', '--json'])).toBe(0);
      const text = write.mock.calls.map(([part]) => String(part)).join('');
      expect(Object.keys(JSON.parse(text)).sort()).toEqual([
        'installed',
        'path',
        'running',
        'version',
      ]);
    } finally {
      write.mockRestore();
    }
    await expect(cmdApp(['open'])).rejects.toThrow("Unknown action 'open'");
  });
});
