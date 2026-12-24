import { dlopen, FFIType } from 'bun:ffi';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ReplaceAppBundleOptions,
  replaceAppBundle,
} from 'stitchkit/service-host/macos';
import { processEnv } from '../../env.ts';
import { HOME, PLATFORM } from '../../util/home.ts';
import { VERSION } from '../../util/version.ts';
import { buildMacosIcns } from './icon.ts';
import {
  MACOS_APP_DISPLAY_NAME,
  MACOS_DEFAULT_BUNDLE_ID,
  MACOS_LAUNCHER_C,
  MACOS_LAUNCHER_NAME,
  macosAppPath,
} from './launcherSource.ts';

export interface MacosBundleVerification {
  ok: boolean;
  bundleId: string | null;
  displayName: string | null;
  authority: string | null;
  teamId: string | null;
  error: string | null;
}

export interface MacosBundleInfoPlist {
  CFBundleIdentifier: string;
  CFBundleName: string;
  CFBundleDisplayName: string;
  CFBundleExecutable: string;
  CFBundlePackageType: 'APPL';
  CFBundleShortVersionString: string;
  CFBundleVersion: string;
  CFBundleIconFile: string;
  NSHighResolutionCapable: true;
  LSBackgroundOnly: true;
  NSLocalNetworkUsageDescription: string;
  NSAppleEventsUsageDescription: string;
}

/** Build the Info.plist dictionary for `stitchmux.app` (pure and cross-platform testable). */
export function buildMacosInfoPlist(
  bundleId: string,
  version: string,
): MacosBundleInfoPlist {
  return {
    CFBundleIdentifier: bundleId,
    CFBundleName: MACOS_APP_DISPLAY_NAME,
    CFBundleDisplayName: MACOS_APP_DISPLAY_NAME,
    CFBundleExecutable: MACOS_LAUNCHER_NAME,
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    CFBundleIconFile: 'AppIcon',
    NSHighResolutionCapable: true,
    LSBackgroundOnly: true,
    NSLocalNetworkUsageDescription:
      'StitchMux runs supervised agent sessions and adapters that reach devices on the local network.',
    NSAppleEventsUsageDescription:
      'StitchMux runs supervised agent sessions that automate local macOS applications.',
  };
}

/** Read `CFBundleDisplayName` (or `CFBundleName` fallback) from an installed bundle's Info.plist. */
function readBundleDisplayName(appPath: string): string | null {
  const infoPlistPath = join(appPath, 'Contents', 'Info.plist');
  if (!existsSync(infoPlistPath)) return null;
  const converted = Bun.spawnSync(
    ['plutil', '-convert', 'json', '-o', '-', infoPlistPath],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  if (converted.exitCode !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(converted.stdout.toString());
    if (!parsed || typeof parsed !== 'object') return null;
    const display = Reflect.get(parsed, 'CFBundleDisplayName');
    if (typeof display === 'string' && display.trim().length > 0) return display.trim();
    const name = Reflect.get(parsed, 'CFBundleName');
    if (typeof name === 'string' && name.trim().length > 0) return name.trim();
    return null;
  } catch {
    return null;
  }
}

export interface MacosBundleInstallResult {
  state: 'installed' | 'current';
  appPath: string;
  launcherPath: string;
  bundleId: string;
  authority: string | null;
  teamId: string | null;
}

function runStrict(command: string[], label: string): string {
  const result = Bun.spawnSync(command, { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) {
    const err = result.stderr.toString().trim() || result.stdout.toString().trim();
    throw new Error(`${label}: ${err || `exit ${result.exitCode}`}`);
  }
  return result.stdout.toString();
}

/** Extract the first valid Developer ID Application SHA-1 from `security find-identity` output. */
export function findDeveloperId(
  finder: () => string = () =>
    runStrict(
      ['security', 'find-identity', '-v', '-p', 'codesigning'],
      'security find-identity',
    ),
): string | null {
  const output = finder();
  const match = output.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"Developer ID Application:/m);
  return match?.[1] ?? null;
}

/** What `codesign` calls a signature made without a certificate, which holds on this Mac alone. */
const THIS_MAC = '-';

/**
 * The identity that signs `stitchmux.app`: an explicit one, the one of STITCHMUX_SIGNING_IDENTITY, the
 * Developer ID of the keychain, or null for a signature of this Mac alone. A keychain that cannot be
 * read throws: that is not a Mac without a certificate.
 */
function resolveSigningIdentity(explicit?: string | null): string | null {
  if (explicit !== undefined) return explicit;
  const fromEnv = processEnv.STITCHMUX_SIGNING_IDENTITY?.trim();
  if (fromEnv) return fromEnv === THIS_MAC ? null : fromEnv;
  return findDeveloperId();
}

/** Resolve the bundle identifier from explicit option, env override, or public default. */
export function resolveMacosBundleId(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  const fromEnv = processEnv.STITCHMUX_MACOS_BUNDLE_ID?.trim();
  return fromEnv || MACOS_DEFAULT_BUNDLE_ID;
}

const isDeveloperId = (authority: string | null): boolean =>
  authority?.startsWith('Developer ID Application:') === true;

/**
 * Verify the signature of a bundle and say whose it is. It is a Developer ID's, or one made on this Mac,
 * which has no authority. What the signature names is told of a broken one too.
 */
export function verifyMacosBundle(appPath: string): MacosBundleVerification {
  if (!existsSync(appPath)) {
    return {
      ok: false,
      bundleId: null,
      displayName: null,
      authority: null,
      teamId: null,
      error: 'bundle missing',
    };
  }
  const detail = Bun.spawnSync(['codesign', '-dvv', appPath], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const text = detail.stderr.toString();
  const team = /^TeamIdentifier=(.+)$/m.exec(text)?.[1]?.trim();
  const signed = {
    bundleId: /^Identifier=(.+)$/m.exec(text)?.[1]?.trim() ?? null,
    displayName: readBundleDisplayName(appPath),
    authority: /^Authority=(.+)$/m.exec(text)?.[1]?.trim() ?? null,
    teamId: team === undefined || team === 'not set' ? null : team,
  };
  const verify = Bun.spawnSync(['codesign', '--verify', '--strict', appPath], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (verify.exitCode !== 0) {
    const error =
      verify.stderr.toString().trim() || `codesign --verify exit ${verify.exitCode}`;
    return { ok: false, ...signed, error };
  }
  const byDeveloper = isDeveloperId(signed.authority) && signed.teamId !== null;
  const byThisMac = signed.authority === null && /^Signature=adhoc$/m.test(text);
  if (!byDeveloper && !byThisMac) {
    return {
      ok: false,
      ...signed,
      error: `bundle is signed neither with Developer ID Application nor for this Mac (authority=${signed.authority ?? 'none'}, team=${signed.teamId ?? 'none'})`,
    };
  }
  return { ok: true, ...signed, error: null };
}

interface SignedBundleOptions {
  identity?: string | null;
  bundleId?: string;
  version?: string;
  extraCFlags?: string[];
}

/** Build a `stitchmux.app` candidate at `destinationApp` and sign it, for this Mac alone without an identity. */
export function buildSignedMacosBundle(
  destinationApp: string,
  options: SignedBundleOptions = {},
): void {
  const identity = resolveSigningIdentity(options.identity) ?? THIS_MAC;
  const contents = join(destinationApp, 'Contents');
  const macosDir = join(contents, 'MacOS');
  const resourcesDir = join(contents, 'Resources');
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesDir, { recursive: true });

  const sourcePath = join(destinationApp, '..', `${MACOS_LAUNCHER_NAME}.c`);
  const binaryPath = join(macosDir, MACOS_LAUNCHER_NAME);
  writeFileSync(sourcePath, MACOS_LAUNCHER_C);
  try {
    runStrict(
      [
        'clang',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        ...(options.extraCFlags ?? []),
        sourcePath,
        '-o',
        binaryPath,
      ],
      'clang stitchmux-launcher',
    );
  } finally {
    rmSync(sourcePath, { force: true });
  }

  const version = options.version ?? VERSION;
  const bundleId = resolveMacosBundleId(options.bundleId);
  const infoPlist = buildMacosInfoPlist(bundleId, version);
  const jsonPath = join(contents, 'Info.json');
  writeFileSync(jsonPath, JSON.stringify(infoPlist));
  try {
    runStrict(
      ['plutil', '-convert', 'xml1', jsonPath, '-o', join(contents, 'Info.plist')],
      'plutil',
    );
  } finally {
    rmSync(jsonPath, { force: true });
  }

  buildMacosIcns(resourcesDir);
  runStrict(
    ['codesign', '--force', '--sign', identity, '--timestamp=none', destinationApp],
    'codesign',
  );
  const check = verifyMacosBundle(destinationApp);
  if (!check.ok) {
    throw new Error(`codesign verification failed: ${check.error ?? 'unknown'}`);
  }
}

export interface MacosBundleInstallDeps {
  build?: (destinationApp: string, options: SignedBundleOptions) => void;
  verify?: (appPath: string) => MacosBundleVerification;
  adapter?: ReplaceAppBundleOptions['adapter'];
  staging?: ReplaceAppBundleOptions['staging'];
}

/**
 * Build, verify and install an app bundle. StitchKit's `replaceAppBundle` owns the installation: it
 * stages outside the Applications folders LaunchServices watches, swaps atomically, verifies the
 * installed bundle again, rolls back, and keeps the LaunchServices registrations true.
 */
export async function installMacosAppBundle(
  options: {
    home?: string;
    appPath?: string;
    identity?: string | null;
    bundleId?: string;
    version?: string;
    deps?: MacosBundleInstallDeps;
  } = {},
): Promise<MacosBundleInstallResult> {
  const home = options.home ?? HOME;
  const installed = options.appPath ?? macosAppPath(home);
  const bundleId = resolveMacosBundleId(options.bundleId);
  const deps = options.deps ?? {};
  const build = deps.build ?? buildSignedMacosBundle;
  const verifyBundle = deps.verify ?? verifyMacosBundle;
  const verify = (path: string): MacosBundleVerification => {
    const check = verifyBundle(path);
    if (!check.ok)
      throw new Error(`codesign verification failed: ${check.error ?? 'unknown'}`);
    return check;
  };
  await replaceAppBundle({
    bundlePath: installed,
    bundleIdentifier: bundleId,
    stage: (staged) =>
      build(staged, {
        ...(options.identity !== undefined ? { identity: options.identity } : {}),
        bundleId,
        ...(options.version !== undefined ? { version: options.version } : {}),
      }),
    verify,
    staging: {
      watchedDirs: [join(home, 'Applications'), '/Applications'],
      cachesDir: join(home, 'Library', 'Caches'),
      ...deps.staging,
    },
    ...(deps.adapter === undefined ? {} : { adapter: deps.adapter }),
  });
  const verified = verify(installed);
  return {
    state: 'installed',
    appPath: installed,
    launcherPath: join(installed, 'Contents', 'MacOS', MACOS_LAUNCHER_NAME),
    bundleId: verified.bundleId ?? bundleId,
    authority: verified.authority,
    teamId: verified.teamId,
  };
}

/**
 * What `stitchmux install` does with the bundle it finds: keep it, or sign a new one with `identity`.
 *
 * macOS remembers what a person allowed by the signature. So a valid bundle stays as it is, one signed
 * for this Mac alone gives way to a Developer ID once there is one, and never the other way round.
 */
export function macosBundleStep(
  found: MacosBundleVerification,
  want: { bundleId: string; force: boolean },
  signingIdentity: () => string | null,
): 'keep' | { identity: string | null } {
  const isWanted = found.ok && found.bundleId === want.bundleId && !want.force;
  const byDeveloper = isDeveloperId(found.authority);
  if (isWanted && byDeveloper && found.displayName === MACOS_APP_DISPLAY_NAME)
    return 'keep';
  const identity = signingIdentity();
  if (identity !== null) return { identity };
  if (isWanted) return 'keep';
  if (byDeveloper) {
    throw new Error(
      `stitchmux.app is signed by '${found.authority}', and this Mac has no such certificate now. Signed again without it, the app would lose every permission macOS gave it. Bring the certificate back, or remove the app and run 'stitchmux install' again.`,
    );
  }
  return { identity: null };
}

/** Bring `stitchmux.app` to what `macosBundleStep` decides. */
export async function ensureMacosAppBundle(
  options: {
    home?: string;
    appPath?: string;
    identity?: string | null;
    bundleId?: string;
    version?: string;
    force?: boolean;
  } = {},
): Promise<MacosBundleInstallResult> {
  const home = options.home ?? HOME;
  const installed = options.appPath ?? macosAppPath(home);
  const launcher = join(installed, 'Contents', 'MacOS', MACOS_LAUNCHER_NAME);
  const bundleId = resolveMacosBundleId(options.bundleId);
  const found = verifyMacosBundle(installed);
  const step = macosBundleStep(found, { bundleId, force: options.force === true }, () =>
    resolveSigningIdentity(options.identity),
  );
  if (step !== 'keep')
    return installMacosAppBundle({ ...options, identity: step.identity });
  return {
    state: 'current',
    appPath: installed,
    launcherPath: launcher,
    bundleId,
    authority: found.authority,
    teamId: found.teamId,
  };
}

/** Query Darwin's responsible PID for `pid` via `responsibility_get_pid_responsible_for_pid`. */
export function responsiblePidOf(pid: number): number | null {
  if (PLATFORM !== 'darwin' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const lib = dlopen('/usr/lib/system/libquarantine.dylib', {
      responsibility_get_pid_responsible_for_pid: {
        args: [FFIType.i32],
        returns: FFIType.i32,
      },
    });
    try {
      const result = lib.symbols.responsibility_get_pid_responsible_for_pid(pid);
      return Number.isInteger(result) && result > 0 ? result : null;
    } finally {
      lib.close();
    }
  } catch {
    return null;
  }
}
