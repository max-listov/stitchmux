import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { writeFileAtomicSync } from 'stitchkit/files';
import { z } from 'zod';
import { CACHE_DIR } from '../../config/paths.ts';
import type { PermissionMode } from '../../runtime/projectionSchema.ts';
import type { MachineConfig } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { run } from '../../util/spawn.ts';
import { compareSemver } from '../../util/version.ts';
import { buildAntigravityProcessEnv } from './envHygiene.ts';

/** Minimum Antigravity CLI version verified with `agy acp --stdio`. */
export const ANTIGRAVITY_MIN_VERSION = '1.5.14';

/** Minimum Antigravity CLI version supporting `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` for named profiles. */
export const ANTIGRAVITY_MULTIPROFILE_MIN_VERSION = '1.5.18';

export type AntigravityVersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: 'timeout' | 'exec-failed' | 'unparseable'; detail: string };

export type AntigravityAcpHelpProbe =
  | { ok: true; stdout: string }
  | { ok: false; reason: 'timeout' | 'exec-failed'; detail: string };

interface CachedVersion {
  stamp: string;
  version: string;
}

interface CachedAcpHelp {
  stamp: string;
  stdout: string;
}

const VersionDiskCacheSchema = z.record(
  z.string().min(1),
  z.object({ stamp: z.string().min(1), version: z.string().min(1) }).strict(),
);

const versionCache = new Map<string, CachedVersion>();
const inFlightProbes = new Map<string, Promise<AntigravityVersionProbe>>();
const acpHelpCache = new Map<string, CachedAcpHelp>();
const inFlightAcpHelpProbes = new Map<string, Promise<AntigravityAcpHelpProbe>>();

const versionCachePath = () => join(CACHE_DIR, 'antigravity-version-cache.json');

function readDiskVersionCache(executable: string, stamp: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(versionCachePath(), 'utf8'));
    const parsed = VersionDiskCacheSchema.safeParse(raw);
    if (!parsed.success) return null;
    const entry = parsed.data[executable];
    if (!entry || entry.stamp !== stamp) return null;
    return parseAntigravityVersion(entry.version);
  } catch {
    return null;
  }
}

function writeDiskVersionCache(executable: string, stamp: string, version: string): void {
  try {
    const file = versionCachePath();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    let entries: Record<string, { stamp: string; version: string }> = {};
    try {
      const parsed = VersionDiskCacheSchema.safeParse(
        JSON.parse(readFileSync(file, 'utf8')),
      );
      if (parsed.success) entries = parsed.data;
    } catch {
      // Missing or corrupt cache is rebuilt from the fresh probe.
    }
    entries[executable] = { stamp, version };
    // Bound cache size so transient test paths cannot grow it without limit.
    const keys = Object.keys(entries);
    if (keys.length > 32) {
      for (const oldest of keys.slice(0, keys.length - 32)) delete entries[oldest];
    }
    writeFileAtomicSync(file, JSON.stringify(entries), { mode: 0o600 });
  } catch {
    // Disk cache is an optimization; a read-only cache dir never breaks preflight.
  }
}

/** Clear in-memory version and ACP help caches (tests verifying fallback / invalidation). */
export function resetAntigravityVersionMemoryCache(): void {
  versionCache.clear();
  acpHelpCache.clear();
}

function executableStamp(
  executable: string,
): { ok: true; stamp: string } | { ok: false; detail: string } {
  try {
    const realPath = realpathSync(executable);
    const stat = statSync(realPath);
    return {
      ok: true,
      stamp: `${realPath}:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`,
    };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : 'binary cannot be stat-ed',
    };
  }
}

/**
 * Canonical `agy acp` argv for one isolated StitchMux session or metadata probe.
 *
 * StitchMux already supervises one dedicated owner process per session inside its own tmux pane,
 * so `--process-per-session` would spawn a redundant front-router + worker pair per session (which
 * also exhibited 15–42s `session/new` stalls on live hosts).
 *
 * `--sandbox` enables Antigravity's terminal sandbox restrictions and is passed only when the
 * session requests sandbox isolation, runs as a delegated read-only child, or performs an
 * ephemeral catalog probe.
 */
export function antigravityAcpArgs(
  dirFlags: readonly string[],
  options: {
    includeDefaultCustomizations?: boolean;
    sandbox?: boolean;
    dangerouslySkipPermissions?: boolean;
  } = {},
): string[] {
  return [
    'acp',
    '--stdio',
    ...(options.sandbox ? ['--sandbox'] : []),
    ...(options.dangerouslySkipPermissions === true && !options.sandbox
      ? ['--dangerously-skip-permissions']
      : []),
    ...(options.includeDefaultCustomizations === false
      ? ['--include-default-customizations=false']
      : []),
    ...dirFlags,
  ];
}

/** Where Antigravity CLI keeps its settings, cached auth state and conversation transcripts. */
export function antigravityDataDir(
  m: Pick<MachineConfig, 'antigravityDataDir'>,
  home = HOME,
): string {
  return m.antigravityDataDir ?? join(home, '.gemini', 'antigravity-cli');
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * CLI flags that direct `agy` (both global root commands such as `agy ... usage` and `agy acp`)
 * to a specific profile data directory without overriding `HOME`.
 *
 * `agy` requires `--app_data_dir` to be relative to `--gemini_dir` (passing an absolute path to
 * `--app_data_dir` fails at startup). Profiles living directly under `~/.gemini/` only pass
 * `--app_data_dir <leaf>`, inheriting shared `~/.gemini/GEMINI.md` and `~/.gemini/config/` while
 * isolating tokens, transcripts, settings and caches. Custom paths outside `~/.gemini/` pass both
 * `--gemini_dir <parent>` and `--app_data_dir <leaf>`.
 */
export function antigravityDirFlags(dataDir: string, home = HOME): string[] {
  const resolved = resolve(dataDir);
  const parent = dirname(resolved);
  const leaf = basename(resolved);
  const defaultGemini = join(home, '.gemini');
  if (canonicalPath(parent) === canonicalPath(defaultGemini)) {
    return leaf === 'antigravity-cli' ? [] : ['--app_data_dir', leaf];
  }
  return ['--gemini_dir', parent, '--app_data_dir', leaf];
}

/** Resolve the configured `agy` binary path, if present on disk. */
export function antigravityBin(
  m: Pick<MachineConfig, 'antigravityBin'>,
): string | undefined {
  if (m.antigravityBin && existsSync(m.antigravityBin)) return m.antigravityBin;
  return undefined;
}

/**
 * Parse a semantic version from `agy --version` output (e.g. `1.5.14` or `antigravity 1.5.14`).
 */
export function parseAntigravityVersion(text: string): string | null {
  const match = text.trim().match(/(\d+\.\d+\.\d+)/);
  return match?.[1] ?? null;
}

export function supportsAntigravityVersion(
  text: string,
  minVersion = ANTIGRAVITY_MIN_VERSION,
): boolean {
  const version = parseAntigravityVersion(text);
  return version !== null && compareSemver(version, minVersion) >= 0;
}

function definedEnv(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function probeVersionOnce(
  executable: string,
  timeoutMs: number,
): Promise<AntigravityVersionProbe> {
  try {
    const result = await run([executable, '--version'], {
      timeoutMs,
      env: definedEnv(buildAntigravityProcessEnv()),
    });
    if (result.timedOut) {
      return {
        ok: false,
        reason: 'timeout',
        detail: `agy --version timed out after ${timeoutMs}ms`,
      };
    }
    if (result.code !== 0) {
      const detail =
        result.stderr.trim() || result.stdout.trim() || `exited with code ${result.code}`;
      return { ok: false, reason: 'exec-failed', detail: detail.slice(0, 240) };
    }
    const version = parseAntigravityVersion(`${result.stdout}\n${result.stderr}`);
    if (version === null) {
      return {
        ok: false,
        reason: 'unparseable',
        detail: `could not parse version from output: ${result.stdout.trim().slice(0, 120)}`,
      };
    }
    return { ok: true, version };
  } catch (error) {
    return {
      ok: false,
      reason: 'exec-failed',
      detail: error instanceof Error ? error.message : 'failed to spawn agy --version',
    };
  }
}

async function probeAcpHelpOnce(
  executable: string,
  timeoutMs: number,
): Promise<AntigravityAcpHelpProbe> {
  try {
    const result = await run([executable, 'acp', '--help'], {
      timeoutMs,
      env: definedEnv(buildAntigravityProcessEnv()),
    });
    if (result.timedOut) {
      return {
        ok: false,
        reason: 'timeout',
        detail: `agy acp --help timed out after ${timeoutMs}ms`,
      };
    }
    if (result.code !== 0) {
      const detail =
        result.stderr.trim() || result.stdout.trim() || `exited with code ${result.code}`;
      return { ok: false, reason: 'exec-failed', detail: detail.slice(0, 240) };
    }
    return { ok: true, stdout: result.stdout };
  } catch (error) {
    return {
      ok: false,
      reason: 'exec-failed',
      detail: error instanceof Error ? error.message : 'failed to spawn agy acp --help',
    };
  }
}

/**
 * Diagnostic probe verifying that `agy acp --help` succeeds in the sanitized Antigravity
 * environment. Successful results are cached in memory by binary `realpath:dev:ino:mtimeMs:size`
 * stamp; errors and timeouts never poison the cache.
 */
export async function probeAntigravityAcpHelp(
  executable: string,
  timeoutMs = 5_000,
): Promise<AntigravityAcpHelpProbe> {
  const stamped = executableStamp(executable);
  if (!stamped.ok) {
    return { ok: false, reason: 'exec-failed', detail: stamped.detail };
  }
  const { stamp } = stamped;
  const cached = acpHelpCache.get(executable);
  if (cached?.stamp === stamp) return { ok: true, stdout: cached.stdout };

  const flightKey = `${executable}:${stamp}`;
  const existing = inFlightAcpHelpProbes.get(flightKey);
  if (existing) return existing;

  const task = probeAcpHelpOnce(executable, timeoutMs)
    .then((result) => {
      if (result.ok) {
        if (acpHelpCache.size >= 64) {
          const oldestKey = acpHelpCache.keys().next().value;
          if (oldestKey !== undefined) acpHelpCache.delete(oldestKey);
        }
        acpHelpCache.set(executable, { stamp, stdout: result.stdout });
      }
      return result;
    })
    .finally(() => {
      inFlightAcpHelpProbes.delete(flightKey);
    });
  inFlightAcpHelpProbes.set(flightKey, task);
  return task;
}

/**
 * Read and cache the installed binary version asynchronously by file stamp so `runtime.list`
 * never blocks the daemon event loop. Only successful parses are cached: timeouts and transient
 * execution failures are never cached permanently.
 */
export async function readAntigravityVersion(
  executable: string,
  timeoutMs = 5_000,
): Promise<AntigravityVersionProbe> {
  const stamped = executableStamp(executable);
  if (!stamped.ok) {
    return { ok: false, reason: 'exec-failed', detail: stamped.detail };
  }
  const { stamp } = stamped;
  const cached = versionCache.get(executable);
  if (cached?.stamp === stamp) return { ok: true, version: cached.version };

  const diskVersion = readDiskVersionCache(executable, stamp);
  if (diskVersion !== null) {
    versionCache.set(executable, { stamp, version: diskVersion });
    return { ok: true, version: diskVersion };
  }

  const flightKey = `${executable}:${stamp}`;
  const existing = inFlightProbes.get(flightKey);
  if (existing) return existing;

  const task = probeVersionOnce(executable, timeoutMs)
    .then((result) => {
      if (result.ok) {
        versionCache.set(executable, { stamp, version: result.version });
        writeDiskVersionCache(executable, stamp, result.version);
      }
      return result;
    })
    .finally(() => {
      inFlightProbes.delete(flightKey);
    });
  inFlightProbes.set(flightKey, task);
  return task;
}

/**
 * Fail-closed check for cached Antigravity CLI state so preflight never triggers interactive OAuth.
 * A signed-in Antigravity CLI installation stores its state under `antigravityDataDir` (or a
 * dedicated named profile directory with `antigravity-oauth-token`).
 */
export function antigravityAuthPresentAt(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return (
    existsSync(join(dir, 'antigravity-oauth-token')) ||
    existsSync(join(dir, 'jetski_state.pbtxt')) ||
    existsSync(join(dir, 'installation_id')) ||
    existsSync(join(dir, 'settings.json'))
  );
}

export function antigravityAuthPresent(
  m: Pick<MachineConfig, 'antigravityDataDir'>,
  home = HOME,
): boolean {
  return antigravityAuthPresentAt(antigravityDataDir(m, home));
}

export interface AntigravityAvailability {
  availability: 'configured' | 'unavailable';
  reason: string | null;
}

export async function antigravityAvailability(
  m: Pick<MachineConfig, 'antigravityBin' | 'antigravityDataDir'>,
  timeoutMs?: number,
): Promise<AntigravityAvailability> {
  const executable = antigravityBin(m);
  if (!executable)
    return { availability: 'unavailable', reason: 'runtime-not-configured' };
  const probe = await readAntigravityVersion(executable, timeoutMs);
  if (!probe.ok)
    return { availability: 'unavailable', reason: 'runtime-version-probe-failed' };
  if (compareSemver(probe.version, ANTIGRAVITY_MIN_VERSION) < 0)
    return { availability: 'unavailable', reason: 'runtime-version-unsupported' };
  if (!antigravityAuthPresent(m))
    return { availability: 'unavailable', reason: 'runtime-auth-unavailable' };
  return { availability: 'configured', reason: null };
}

export interface PreflightAntigravityOptions {
  minVersion?: string;
  dataDir?: string;
  timeoutMs?: number;
  skipAuthCheck?: boolean;
}

/** Host preflight run before any registry or process mutation for a new Antigravity session. */
export async function preflightAntigravity(
  m: Pick<MachineConfig, 'antigravityBin' | 'antigravityDataDir'>,
  flags: readonly string[] = [],
  opts: PreflightAntigravityOptions = {},
): Promise<string> {
  if (flags.length > 0)
    throw new Error(
      'Antigravity native launch accepts typed configuration, not caller flags',
    );
  const executable = antigravityBin(m);
  if (!executable)
    throw new Error('Antigravity CLI (agy) is not configured on this host');
  const minVersion = opts.minVersion ?? ANTIGRAVITY_MIN_VERSION;
  const probe = await readAntigravityVersion(executable, opts.timeoutMs);
  if (!probe.ok)
    throw new Error(
      `Antigravity CLI version check failed for ${executable} (${probe.reason}): ${probe.detail}`,
    );
  if (compareSemver(probe.version, minVersion) < 0)
    throw new Error(
      `Antigravity runtime requires agy ${minVersion} or newer (found ${probe.version} at ${executable})`,
    );
  if (!opts.skipAuthCheck) {
    const dir = opts.dataDir ?? antigravityDataDir(m);
    if (!antigravityAuthPresentAt(dir))
      throw new Error(`Antigravity CLI has no cached authentication state in ${dir}`);
  }
  return executable;
}

/** Map StitchMux's unified permission modes onto Antigravity ACP `mode` config values. */
export function toAcpMode(mode: PermissionMode): string {
  switch (mode) {
    case 'default':
      return 'default';
    case 'plan':
      return 'plan';
    case 'acceptEdits':
      return 'accept-edits';
    case 'bypassPermissions':
      return 'auto';
  }
}

/** Map an Antigravity ACP `mode` config value back to StitchMux's unified permission mode. */
export function fromAcpMode(value: string | undefined): PermissionMode {
  switch (value) {
    case 'plan':
      return 'plan';
    case 'accept-edits':
      return 'acceptEdits';
    case 'auto':
      return 'bypassPermissions';
    default:
      return 'default';
  }
}
