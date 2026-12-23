import { chmodSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runNativeCommand } from 'stitchkit/process';
import { processEnv } from '../../env.ts';
import { VERSION } from '../../util/version.ts';
import { findDeveloperId } from '../macos/bundle.ts';
import { buildMacosIcns } from '../macos/icon.ts';
import type { DesktopSources } from './artifact.ts';
import { DESKTOP_APP } from './identity.ts';

/** Run a tool of the system and return what it printed; its own words are the error. */
export async function runTool(
  executable: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<string> {
  const result = await runNativeCommand({
    executable,
    args,
    envPolicy: 'ambient',
    ownerLoss: 'terminate',
    timeoutMs,
    capture: true,
    maxOutputBytes: 4 * 1024 * 1024,
  });
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
  if (result.exitCode !== 0) {
    const reason =
      text(result.stderr) || text(result.stdout) || `exit ${result.exitCode}`;
    throw new Error(`${executable} failed: ${reason}`);
  }
  return text(result.stdout);
}

/**
 * Why this Mac cannot compile the app, or null when it can. The compiler comes with Apple's Command
 * Line Tools, which a Mac does not have until asked.
 */
export async function compilerProblem(): Promise<string | null> {
  if (process.platform !== 'darwin') return 'The app is compiled on macOS only.';
  let version: string;
  try {
    version = await runTool('/usr/bin/xcrun', ['swiftc', '--version']);
  } catch {
    return 'The app is compiled on this Mac and needs the Command Line Tools. Install them with: xcode-select --install';
  }
  return swiftProblem(version);
}

/**
 * Swift 6.2 is the compiler of the macOS 26 SDK, the oldest one that knows the glass the app is drawn
 * with. Apple offers it from macOS 15.6.
 */
export function swiftProblem(printed: string): string | null {
  const [, major, minor] = /Swift version (\d+)\.(\d+)/.exec(printed) ?? [];
  if (major === undefined || minor === undefined)
    return `The app needs Swift 6.2 and the compiler of this Mac did not name its version: ${printed.split('\n')[0]}`;
  if (Number(major) > 6 || (Number(major) === 6 && Number(minor) >= 2)) return null;
  return `The app needs Swift 6.2 and this Mac has ${major}.${minor}. Update the Command Line Tools in System Settings → General → Software Update; Apple offers them from macOS 15.6.`;
}

export interface CompileOptions {
  /** A program built from the app's sources and its own: the checks or the pictures. */
  program?: string;
  optimize: boolean;
}

/** Compile the sources in `work`, which the caller owns, and return the path of the program. */
export async function compileDesktop(
  files: Readonly<Record<string, string>>,
  work: string,
  options: CompileOptions,
): Promise<string> {
  const problem = await compilerProblem();
  if (problem !== null) throw new Error(problem);
  const name = options.program ?? DESKTOP_APP.executable;
  const folder = join(work, name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const paths: string[] = [];
  for (const [file, source] of Object.entries(files).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const path = join(folder, file);
    await Bun.write(path, source);
    paths.push(path);
  }
  const output = join(folder, name);
  const architecture = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  await runTool(
    '/usr/bin/xcrun',
    [
      'swiftc',
      '-swift-version',
      '6',
      '-parse-as-library',
      '-target',
      `${architecture}-apple-macosx${DESKTOP_APP.minimumSystem}`,
      '-module-name',
      name,
      ...(options.optimize ? ['-O', '-whole-module-optimization'] : ['-Onone']),
      ...(options.program ? ['-D', 'CHECKS'] : []),
      ...paths,
      '-o',
      output,
    ],
    600_000,
  );
  return output;
}

const PLIST_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`;

function infoPlist(name: string, bundleId: string): string {
  const strings = {
    CFBundleDevelopmentRegion: 'en',
    CFBundleDisplayName: name,
    CFBundleExecutable: DESKTOP_APP.executable,
    CFBundleIconFile: 'AppIcon',
    CFBundleIdentifier: bundleId,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: name,
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: VERSION,
    CFBundleVersion: VERSION,
    LSApplicationCategoryType: 'public.app-category.developer-tools',
    LSMinimumSystemVersion: DESKTOP_APP.minimumSystem,
    NSPrincipalClass: 'NSApplication',
  };
  const rows = Object.entries(strings).map(
    ([key, value]) => `<key>${key}</key><string>${value}</string>`,
  );
  return `${PLIST_HEAD}
<plist version="1.0"><dict>
${rows.join('\n')}
<key>LSUIElement</key><true/>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`;
}

export interface BuildOptions {
  /** Its own name and identifier, so it runs beside the installed app. */
  dev?: boolean;
  /** A Developer ID, or null for a signature that is valid on this Mac only. */
  identity?: string | null;
}

/** Compile and sign the app at `bundlePath`; the path must not exist. */
export async function buildDesktopApp(
  sources: DesktopSources,
  bundlePath: string,
  work: string,
  options: BuildOptions = {},
): Promise<{ bundleId: string }> {
  const name = options.dev ? `${DESKTOP_APP.name} Dev` : DESKTOP_APP.name;
  const bundleId = options.dev ? `${DESKTOP_APP.bundleId}.dev` : DESKTOP_APP.bundleId;
  const binary = await compileDesktop(sources.files, work, {
    optimize: options.dev !== true,
  });
  const contents = join(bundlePath, 'Contents');
  const resources = join(contents, 'Resources');
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  mkdirSync(resources, { recursive: true });
  const executable = join(contents, 'MacOS', DESKTOP_APP.executable);
  copyFileSync(binary, executable);
  chmodSync(executable, 0o755);
  buildMacosIcns(resources);
  await Bun.write(join(contents, 'Info.plist'), infoPlist(name, bundleId));
  await runTool('/usr/bin/plutil', ['-lint', join(contents, 'Info.plist')]);
  const identity = options.identity === undefined ? signingIdentity() : options.identity;
  await runTool('/usr/bin/codesign', [
    '--force',
    '--options',
    'runtime',
    '--timestamp=none',
    '--sign',
    identity ?? '-',
    bundlePath,
  ]);
  return { bundleId };
}

/** A stable signature keeps the permissions macOS has granted; without one the app still runs. */
function signingIdentity(): string | null {
  const chosen = processEnv.STITCHMUX_SIGNING_IDENTITY?.trim();
  if (chosen) return chosen;
  try {
    return findDeveloperId();
  } catch {
    return null;
  }
}
