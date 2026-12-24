import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetRegistration } from 'stitchkit/service-host/macos';
import { HOME } from '../../util/home.ts';
import { log } from '../../util/log.ts';
import { installMacosAppBundle, type MacosBundleVerification } from '../macos/bundle.ts';
import { unpackPackagedFile } from '../packagedFile.ts';
import { DESKTOP_ARTIFACT, type DesktopSources } from './artifact.ts';
import { buildDesktopApp, runTool } from './build.ts';
import { DESKTOP_APP } from './identity.ts';

export interface DesktopStatus {
  installed: boolean;
  version: string | null;
  running: boolean;
  path: string;
}

const installedPath = () => join(HOME, 'Applications', `${DESKTOP_APP.name}.app`);

function requireMac(): void {
  if (process.platform !== 'darwin')
    throw new Error(
      'The app needs macOS; every StitchMux command works here without it.',
    );
}

const plistValue = (app: string, key: string) =>
  runTool('/usr/bin/plutil', [
    '-extract',
    key,
    'raw',
    join(app, 'Contents', 'Info.plist'),
  ]);

/** Something else may own the path, and replacing it would delete another product. */
async function requireOwn(app: string): Promise<void> {
  if (!existsSync(app)) return;
  const owner = await plistValue(app, 'CFBundleIdentifier').catch(() => 'an unknown app');
  if (owner !== DESKTOP_APP.bundleId)
    throw new Error(`${app} belongs to ${owner}. Move it away, then install again.`);
}

/** Processes running exactly this bundle's executable. */
async function appPids(app: string): Promise<number[]> {
  const executable = join(app, 'Contents', 'MacOS', DESKTOP_APP.executable);
  const listed = await runTool('/bin/ps', ['-axo', 'pid=,comm=']);
  return listed.split('\n').flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
    return command === executable ? [Number(pid)] : [];
  });
}

async function quit(app: string): Promise<void> {
  for (const pid of await appPids(app)) process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while ((await appPids(app)).length > 0) {
    if (Date.now() > deadline)
      throw new Error(
        `${DESKTOP_APP.name} did not quit. Quit it from the menu bar and try again.`,
      );
    await Bun.sleep(100);
  }
}

/** The signature covers every file, whoever made it; the identifier says whose app it is. */
function verifyDesktopApp(app: string): MacosBundleVerification {
  const checked = Bun.spawnSync(['/usr/bin/codesign', '--verify', '--strict', app], {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const detail = Bun.spawnSync(['/usr/bin/codesign', '-dvv', app], {
    stdout: 'ignore',
    stderr: 'pipe',
  }).stderr.toString();
  const field = (name: string) =>
    new RegExp(`^${name}=(.+)$`, 'm').exec(detail)?.[1]?.trim();
  const bundleId = field('Identifier') ?? null;
  const valid = checked.exitCode === 0 && bundleId === DESKTOP_APP.bundleId;
  return {
    ok: valid,
    bundleId,
    displayName: DESKTOP_APP.name,
    authority: field('Authority') ?? null,
    teamId: field('TeamIdentifier') ?? null,
    error: valid
      ? null
      : checked.stderr.toString().trim() || `signed as ${bundleId ?? 'nothing'}`,
  };
}

/** The sources this build of StitchMux carries. */
export function packagedSources(): DesktopSources {
  requireMac();
  if (DESKTOP_ARTIFACT === null)
    throw new Error('A source checkout installs its own build: bun run app:install');
  return JSON.parse(
    new TextDecoder().decode(unpackPackagedFile(DESKTOP_ARTIFACT, DESKTOP_APP.name)),
  );
}

export async function desktopStatus(app = installedPath()): Promise<DesktopStatus> {
  requireMac();
  const own =
    existsSync(app) &&
    (await plistValue(app, 'CFBundleIdentifier').catch(() => null)) ===
      DESKTOP_APP.bundleId;
  return {
    installed: own,
    version: own ? await plistValue(app, 'CFBundleShortVersionString') : null,
    running: own && (await appPids(app)).length > 0,
    path: app,
  };
}

/**
 * Compile the app and put it in place, replacing an older one. The running app quits only after the
 * new one is built and its signature checked, so a build that fails changes nothing. When the new one
 * does not get into place, the older one is back there, and it opens again if it was open.
 */
export async function installDesktop(
  sources: DesktopSources,
  options: { app?: string; open?: boolean } = {},
): Promise<DesktopStatus> {
  requireMac();
  const app = options.app ?? installedPath();
  await requireOwn(app);
  const work = mkdtempSync(join(tmpdir(), 'stitchmux-desktop-'));
  try {
    // Spotlight skips a `.noindex` folder, so the build never appears as a second installed app.
    const built = join(work, 'built.noindex', `${DESKTOP_APP.name}.app`);
    await buildDesktopApp(sources, built, work);
    const check = verifyDesktopApp(built);
    if (!check.ok) throw new Error(`The built app is not valid: ${check.error}`);
    const updated = (await appPids(app)).length > 0;
    await quit(app);
    try {
      await installMacosAppBundle({
        appPath: app,
        bundleId: DESKTOP_APP.bundleId,
        deps: {
          build(staged) {
            const copied = Bun.spawnSync(['/usr/bin/ditto', built, staged], {
              stderr: 'pipe',
            });
            if (copied.exitCode !== 0) throw new Error(copied.stderr.toString().trim());
          },
          verify: verifyDesktopApp,
        },
      });
    } catch (error) {
      if (updated)
        await runTool('/usr/bin/open', ['-g', app]).catch((failed: unknown) =>
          log.warn({ msg: 'the older app did not open again', error: String(failed) }),
        );
      throw error;
    }
    // An update does not come between a person and their work: the app starts behind it.
    if (options.open !== false)
      await runTool(
        '/usr/bin/open',
        updated ? ['-g', app, '--args', '--updated'] : [app],
      );
    return await desktopStatus(app);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Remove the app alone. Sessions, the daemon and its files are not its own. */
export async function uninstallDesktop(app = installedPath()): Promise<DesktopStatus> {
  requireMac();
  await requireOwn(app);
  if (existsSync(app)) {
    await quit(app);
    try {
      await forgetRegistration({ bundlePath: app });
    } catch (error) {
      // The app is being removed either way; macOS drops a record whose file is gone by itself.
      log.warn({
        msg: 'LaunchServices kept its record of the app',
        error: String(error),
      });
    }
    rmSync(app, { recursive: true });
  }
  return desktopStatus(app);
}
