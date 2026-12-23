import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { refusals } from '../../control/schema/refusals.ts';
import type { MachineConfig } from '../../types.ts';
import { run } from '../../util/spawn.ts';
import { compareSemver } from '../../util/version.ts';

/** Minimum OpenCode 1.x version supported through `@opencode-ai/sdk`. */
export const OPENCODE_MIN_VERSION = '1.18.20';

/** First major version with no protocol adapter: 1.x speaks the classic API, 2.x the `/api` one. */
const OPENCODE_MAX_EXCLUSIVE_MAJOR = 3;

/** The supported range, as every refusal names it. */
const OPENCODE_SUPPORTED_RANGE = `${OPENCODE_MIN_VERSION}–2.x`;

/** Which native HTTP API a supported OpenCode serves: 1.x the classic one, 2.x `/api` (`v2/`). */
export type OpenCodeProtocol = 'classic' | 'v2';

export function openCodeProtocol(version: string): OpenCodeProtocol {
  const parsed = parseOpenCodeVersion(version);
  if (parsed === null)
    throw new OpenCodeVersionError('unparseable', 'OpenCode version is unreadable');
  return parsed.major >= 2 ? 'v2' : 'classic';
}

const VERSION_TIMEOUT_MS = 5_000;
const OPENCODE_VERSION_RE =
  /^(?:opencode\s+v?|v)?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;

export interface ParsedOpenCodeVersion {
  readonly version: string;
  readonly prerelease: string | null;
  readonly major: number;
  readonly display: string;
}

export type OpenCodeVersionClassification =
  | { readonly ok: true; readonly version: string; readonly major: number }
  | {
      readonly ok: false;
      readonly reason: 'unparseable' | 'too-old' | 'major-unsupported';
      readonly version: string | null;
      readonly major: number | null;
      readonly message: string;
    };

export type OpenCodeVersionErrorReason =
  'exec-failed' | 'timeout' | 'unparseable' | 'too-old' | 'major-unsupported';

/**
 * Typed refusal error for incompatible or unreadable OpenCode binaries.
 * Messages carry only version strings and the supported range — never host paths or secrets.
 */
export class OpenCodeVersionError extends Error {
  readonly reason: OpenCodeVersionErrorReason;
  readonly version: string | null;

  constructor(
    reason: OpenCodeVersionErrorReason,
    message: string,
    version: string | null = null,
  ) {
    super(message);
    this.name = 'OpenCodeVersionError';
    this.reason = reason;
    this.version = version;
  }
}

/**
 * Map an `OpenCodeVersionError` to its control refusal: transient execution/timeout failures stay
 * retryable `UNAVAILABLE` (503), while incompatible or unparseable versions refuse as `UNSUPPORTED` (409).
 */
export function openCodeVersionRefusal(error: OpenCodeVersionError) {
  return error.reason === 'timeout' || error.reason === 'exec-failed'
    ? refusals.errors.UNAVAILABLE({ message: error.message })
    : refusals.errors.UNSUPPORTED({ message: error.message });
}

/** Parse `--version` output from OpenCode 1.x (`1.19.6`, `v1.19.6`) and 2.x (`opencode v2.4.5`). */
export function parseOpenCodeVersion(rawOutput: string): ParsedOpenCodeVersion | null {
  const firstLine = rawOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return null;
  const match = OPENCODE_VERSION_RE.exec(firstLine);
  if (match?.[1] === undefined) return null;
  const version = match[1];
  const prerelease = match[2] ?? null;
  const major = Number(version.split('.')[0]);
  if (!Number.isSafeInteger(major)) return null;
  return {
    version,
    prerelease,
    major,
    display: prerelease === null ? version : `${version}-${prerelease}`,
  };
}

/** Classify raw OpenCode `--version` output against the supported `1.18.20–2.x` range. */
export function classifyOpenCodeVersion(
  rawOutput: string,
): OpenCodeVersionClassification {
  const parsed = parseOpenCodeVersion(rawOutput);
  if (parsed === null) {
    return {
      ok: false,
      reason: 'unparseable',
      version: null,
      major: null,
      message: `Could not parse OpenCode version output (managed OpenCode requires ${OPENCODE_SUPPORTED_RANGE})`,
    };
  }
  if (parsed.major >= OPENCODE_MAX_EXCLUSIVE_MAJOR) {
    return {
      ok: false,
      reason: 'major-unsupported',
      version: parsed.display,
      major: parsed.major,
      message: `OpenCode ${parsed.major}.x is not supported, found ${parsed.display} (managed OpenCode requires ${OPENCODE_SUPPORTED_RANGE})`,
    };
  }
  const cmp = compareSemver(parsed.version, OPENCODE_MIN_VERSION);
  if (cmp < 0 || (cmp === 0 && parsed.prerelease !== null)) {
    return {
      ok: false,
      reason: 'too-old',
      version: parsed.display,
      major: parsed.major,
      message: `Managed OpenCode requires version ${OPENCODE_MIN_VERSION} or newer (up to 2.x), found ${parsed.display}`,
    };
  }
  return { ok: true, version: parsed.display, major: parsed.major };
}

interface CachedProbe {
  readonly stamp: string;
  readonly rawOutput: string;
}

const probeCache = new Map<string, CachedProbe>();

/** Clear the in-memory OpenCode binary version cache (tests only). */
export function resetOpenCodeVersionCache(): void {
  probeCache.clear();
}

function binaryStamp(executable: string): { key: string; stamp: string } | null {
  try {
    const resolved = realpathSync(resolve(executable));
    const st = statSync(resolved, { bigint: true });
    if (!st.isFile()) return null;
    return { key: resolved, stamp: `${st.mtimeNs}:${st.size}:${st.ino}` };
  } catch {
    return null;
  }
}

function readCachedRawOutput(executable: string): string | null {
  const info = binaryStamp(executable);
  if (info === null) return null;
  const cached = probeCache.get(info.key);
  return cached !== undefined && cached.stamp === info.stamp ? cached.rawOutput : null;
}

function writeCachedRawOutput(executable: string, rawOutput: string): void {
  const info = binaryStamp(executable);
  if (info === null) return;
  if (probeCache.size >= 32 && !probeCache.has(info.key)) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
  probeCache.set(info.key, { stamp: info.stamp, rawOutput });
}

function assertClassification(rawOutput: string): string {
  const classified = classifyOpenCodeVersion(rawOutput);
  if (!classified.ok) {
    throw new OpenCodeVersionError(
      classified.reason,
      classified.message,
      classified.version,
    );
  }
  return classified.version;
}

/**
 * Synchronous version check for `preflightOpenCode`. Caches only successful `--version` outputs
 * keyed by `(realpath, mtimeNs:size:ino)` and never caches execution failures or timeouts.
 */
export function probeOpenCodeVersionSync(executable: string): string {
  const cached = readCachedRawOutput(executable);
  if (cached !== null) return assertClassification(cached);
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = Bun.spawnSync([executable, '--version'], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: VERSION_TIMEOUT_MS,
    });
  } catch {
    throw new OpenCodeVersionError(
      'exec-failed',
      'OpenCode executable could not be run for version check',
    );
  }
  if (result.signalCode === 'SIGTERM' && result.exitCode === null) {
    throw new OpenCodeVersionError('timeout', 'OpenCode version check timed out');
  }
  if (result.exitCode !== 0) {
    throw new OpenCodeVersionError(
      'exec-failed',
      `OpenCode version check failed (exit ${result.exitCode ?? 'unknown'})`,
    );
  }
  const stdout = result.stdout?.toString().trim() ?? '';
  const raw = stdout.length > 0 ? stdout : (result.stderr?.toString().trim() ?? '');
  if (parseOpenCodeVersion(raw) !== null) writeCachedRawOutput(executable, raw);
  return assertClassification(raw);
}

export type OpenCodeAsyncProbe =
  | {
      readonly ok: true;
      readonly version: string;
      readonly classification: OpenCodeVersionClassification;
    }
  | {
      readonly ok: false;
      readonly reason: 'timeout' | 'exec-failed' | 'unparseable';
      readonly message: string;
    };

/** Async `--version` probe for `runtime.list`, sharing the successful file-stamp cache. */
export async function probeOpenCodeVersionAsync(
  executable: string,
  timeoutMs = VERSION_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<OpenCodeAsyncProbe> {
  signal?.throwIfAborted();
  const cached = readCachedRawOutput(executable);
  if (cached !== null) {
    const classification = classifyOpenCodeVersion(cached);
    if (classification.version !== null) {
      return { ok: true, version: classification.version, classification };
    }
  }
  try {
    const res = await run([executable, '--version'], { timeoutMs, signal });
    if (res.timedOut) {
      return {
        ok: false,
        reason: 'timeout',
        message: 'OpenCode version check timed out',
      };
    }
    if (res.code !== 0) {
      return {
        ok: false,
        reason: 'exec-failed',
        message: `OpenCode version check failed (exit ${res.code})`,
      };
    }
    const stdout = res.stdout.trim();
    const raw = stdout.length > 0 ? stdout : res.stderr.trim();
    const parsed = parseOpenCodeVersion(raw);
    if (parsed === null) {
      return {
        ok: false,
        reason: 'unparseable',
        message: `Could not parse OpenCode version output (managed OpenCode requires ${OPENCODE_SUPPORTED_RANGE})`,
      };
    }
    writeCachedRawOutput(executable, raw);
    const classification = classifyOpenCodeVersion(raw);
    return { ok: true, version: parsed.display, classification };
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      ok: false,
      reason: 'exec-failed',
      message: 'OpenCode executable could not be run for version check',
    };
  }
}

export interface OpenCodeAvailability {
  availability: 'configured' | 'unavailable';
  reason: string | null;
}

/** Host availability check for `runtime.list`, matching `antigravityAvailability` reason codes. */
export async function openCodeAvailability(
  m: Pick<MachineConfig, 'opencodeBin'>,
  timeoutMs?: number,
): Promise<OpenCodeAvailability> {
  if (!m.opencodeBin || !existsSync(m.opencodeBin)) {
    return { availability: 'unavailable', reason: 'runtime-not-configured' };
  }
  const probe = await probeOpenCodeVersionAsync(m.opencodeBin, timeoutMs);
  if (!probe.ok)
    return { availability: 'unavailable', reason: 'runtime-version-probe-failed' };
  if (!probe.classification.ok) {
    return { availability: 'unavailable', reason: 'runtime-version-unsupported' };
  }
  return { availability: 'configured', reason: null };
}
