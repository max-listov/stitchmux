import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_BUNDLE } from '../config/paths.ts';
import { processEnv } from '../env.ts';
import { HOME } from './home.ts';

/**
 * True when running inside a `bun build --compile` single-file executable whose modules live in
 * Bun's virtual `/$bunfs/` filesystem.
 *
 * Checking `basename(process.execPath) !== 'bun'` broke when a host app ran the signed
 * `stitchmux.js` bundle through a renamed compiled Bun binary with `BUN_BE_BUN=1` (e.g.
 * `BUN_BE_BUN=1 /Applications/Host.app/.../desktop-runtime stitchmux.js`): that process is NOT
 * a compiled StitchMux binary, and dropping the script argument broke every internal re-exec
 * (`_run`, `_bootstrap`, `_restart-worker`, `bundleVersion`).
 */
export function isCompiledBinaryUrl(moduleUrl: string = import.meta.url): boolean {
  return moduleUrl.includes('/$bunfs/') || moduleUrl.includes('\\$bunfs\\');
}

/**
 * Resolve a spawnable invocation of THIS tool as an argv prefix — prepend a verb to re-exec
 * stitchmux (used by `_run`, `_bootstrap`, `_restart-worker` and the injected prompt's <SELF>).
 */
export function resolveSelfArgvFor(
  execPath: string = process.execPath,
  moduleUrl: string = import.meta.url,
): string[] {
  if (isCompiledBinaryUrl(moduleUrl)) return [execPath];
  const self = fileURLToPath(moduleUrl);
  const entry = basename(self) === 'env.ts' ? join(dirname(self), '..', 'cli.ts') : self;
  return [execPath, entry];
}

export const SELF_ARGV: readonly string[] = resolveSelfArgvFor();

/**
 * The on-disk `stitchmux.js` bundle path this process was loaded from, or `null` when running
 * from live TypeScript source (`IS_DEV`) or from a compiled single-file `/$bunfs/` binary.
 */
export function runningBundlePath(moduleUrl: string = import.meta.url): string | null {
  if (isCompiledBinaryUrl(moduleUrl)) return null;
  const self = fileURLToPath(moduleUrl);
  return self.endsWith('.ts') ? null : self;
}

/**
 * Environment for spawning StitchMux itself (`_run`, `_bootstrap`, `_restart-worker`,
 * `bundleVersion`, `preflightBundle`). Propagates `BUN_BE_BUN=1` whenever this process is running
 * a script through a renamed Bun host runner (or already has `BUN_BE_BUN=1` set), so every child
 * re-exec executes the StitchMux script instead of entering the host runner's default entrypoint.
 */
export function selfExecEnv(
  base: Record<string, string | undefined> = processEnv,
  execPath: string = process.execPath,
  moduleUrl: string = import.meta.url,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) out[key] = value;
  }
  const needsBunBeBun =
    out.BUN_BE_BUN === '1' ||
    (!isCompiledBinaryUrl(moduleUrl) && basename(execPath).toLowerCase() !== 'bun');
  if (needsBunBeBun) out.BUN_BE_BUN = '1';
  return out;
}

/**
 * The same re-exec, with the runtime told NOT to load `.env` from wherever it lands.
 *
 * Used for the `_run` pane, whose cwd IS the session's directory. Without it the runtime loads that
 * directory's env files into the supervisor, and everything the supervisor hands to the agent — and
 * that the agent hands to every process it spawns — carries the project's secrets, undeclared.
 * Measured before this existed: 5 of 14 sessions on one machine were carrying project variables,
 * API keys among them.
 *
 * It only applies to the `bun <entry>` form, which is what production runs. A `bun build --compile`
 * binary never sees the flag — it lands in the app's argv, not the runtime's, and no environment
 * variable or bunfig substitutes for it (all four candidates probed). That is precisely why
 * `agent/launch/sessionEnv.ts` subtracts those names again when building the agent's environment: the
 * guarantee must not rest on a flag one build shape silently ignores.
 */
export function withNoEnvFile(argv: readonly string[]): readonly string[] {
  // A compiled single-file build is `[binary]` with no runtime in front of it, and the flag would
  // land in the app's own argv — accepted, ignored, and quietly misleading. Left alone there on
  // purpose: `agent/launch/sessionEnv.ts` is what holds the guarantee in that shape.
  const [runtime, ...rest] = argv;
  return runtime !== undefined && rest.length > 0
    ? [runtime, '--no-env-file', ...rest]
    : argv;
}

export const SELF_ARGV_NO_ENV_FILE: readonly string[] = withNoEnvFile(SELF_ARGV);
/** Absolute, always-spawnable invocation of THIS tool (bun+bundle / compiled binary). Correct
 *  for machine re-execs — the `_run` supervisor, the boot unit, the detached restart-worker —
 *  which must not depend on any PATH. NOT what we teach an in-session agent (see below). */
export const SELF_DISPLAY: string = SELF_ARGV.join(' ');

/** Fixed install location of the `stitchmux` PATH shim (`scripts/install.sh` → `~/.local/bin/stitchmux`,
 *  a 2-line `exec bun <bundle>`). Kept in sync with that installer by convention. */
export const SHIM_PATH = join(HOME, '.local', 'bin', 'stitchmux');

/** The shim points at the DEFAULT cache's bundle, so an isolated instance — which has its own
 *  cache — must not teach that shim: it would run the wrong code and the wrong config. */
const DEFAULT_CACHE_DIR = join(HOME, '.cache', 'stitchmux');

/** Decide which form to teach: bare `stitchmux` when the shim is installed, else the absolute
 *  invocation. Pure — separated from the filesystem check so it's unit-testable. */
export function pickInvocation(shimInstalled: boolean, absolute: string): string {
  return shimInstalled ? 'stitchmux' : absolute;
}

/**
 * The stitchmux invocation to teach an in-session agent (injected prompt). Prefer the bare
 * `stitchmux` shim so fleet agents call it cleanly, instead of copying an absolute path prefix
 * into every command — the crutch `workflow.md §13` forbids. The shim's presence is checked
 * by its FIXED install path, NOT the daemon's own PATH: the prompt is built in the daemon
 * process (thin launchd/systemd PATH that may not see the shim), while the child session runs
 * with an aligned login PATH that does. Falls back to the absolute invocation only when the
 * shim isn't installed (fresh machine before bootstrap, or the bundle was run directly).
 */
export function promptInvocation(): string {
  // An isolated instance (its own cache) must teach its OWN re-exec, not the shared shim — that
  // shim runs the default cache's bundle, i.e. the wrong code and config for a dev instance.
  const onDefaultCache =
    (processEnv.STITCHMUX_CACHE_DIR ?? DEFAULT_CACHE_DIR) === DEFAULT_CACHE_DIR;
  return pickInvocation(onDefaultCache && existsSync(SHIM_PATH), SELF_DISPLAY);
}

/** Running from live source (`stitchmux-dev` → bun src/cli.ts) vs the frozen prod bundle/binary.
 *  Source modules are `.ts`; the prod bundle is a single `.js` (compiled binary is neither).
 *  Used to badge the TUI header so dev is never confused with prod at the same version. */
export const IS_DEV: boolean =
  !isCompiledBinaryUrl() && fileURLToPath(import.meta.url).endsWith('.ts');

/**
 * Installed boot units and PATH commands use the durable application root.
 * A source checkout keeps re-executing its source.
 */
export function bootArgv(): readonly string[] {
  if (IS_DEV) return SELF_ARGV;
  const exec = process.execPath;
  // A compiled single-file binary IS the thing to launch; under a Bun runner, the bundle is.
  return isCompiledBinaryUrl() ? [exec] : [exec, APP_BUNDLE];
}
