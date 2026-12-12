import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { NativeAccount } from '../../runtime/projectionSchema.ts';
import { PLATFORM } from '../../util/home.ts';
import { run } from '../../util/spawn.ts';
import { antigravityManagedPath } from './managedPath.ts';
import { antigravityAuthPresentAt } from './preflight.ts';

/**
 * Non-secret account metadata and fail-closed login presence checks for an Antigravity CLI profile.
 *
 * Only `id_token_email` and `auth_method` are parsed from `<dataDir>/antigravity-oauth-token` via
 * a strict allowlist schema. The `token` field's contents are never read, kept, logged, or sent,
 * and macOS Keychain secrets (`-w`/`-g`) are never accessed.
 */

const TokenMetaSchema = z.object({
  id_token_email: z.string().optional(),
  auth_method: z.string().optional(),
});

interface CachedMeta {
  stamp: string;
  email: string | null;
  hasToken: boolean;
}

const cache = new Map<string, CachedMeta>();

export function antigravityTokenFilePath(dataDir: string): string {
  return join(dataDir, 'antigravity-oauth-token');
}

function readTokenFileMeta(dataDir: string): CachedMeta | null {
  const file = antigravityManagedPath(dataDir, ['antigravity-oauth-token'], 'file');
  if (file === null) return null;
  let stamp: string;
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    stamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
  const cached = cache.get(file);
  if (cached !== undefined && cached.stamp === stamp) return cached;
  try {
    const parsedJson = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    const meta = TokenMetaSchema.safeParse(parsedJson);
    const emailRaw = meta.data?.id_token_email?.trim() ?? '';
    const email = emailRaw === '' ? null : emailRaw.slice(0, 256);
    const hasToken =
      typeof parsedJson === 'object' &&
      parsedJson !== null &&
      'token' in parsedJson &&
      typeof (parsedJson as { token?: unknown }).token === 'object' &&
      (parsedJson as { token?: unknown }).token !== null &&
      Object.keys((parsedJson as { token: Record<string, unknown> }).token).length > 0;
    const next: CachedMeta = { stamp, email, hasToken };
    cache.set(file, next);
    return next;
  } catch {
    // Keep the previous answer (if any) if the file is mid-write; never include raw JSON in errors.
    return cache.get(file) ?? null;
  }
}

/**
 * True when `<dataDir>/antigravity-oauth-token` is the canonical credential store for this profile.
 *
 * Named profiles always force file-backed storage (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), and
 * non-macOS platforms store the `default` profile's token on disk too. On macOS, `default`
 * authenticates via OS Keychain, so a stray fallback token file on disk is never authoritative.
 */
export function antigravityUsesAuthoritativeFileStorage(opts: {
  forceFileStorage: boolean;
  platform?: NodeJS.Platform;
}): boolean {
  return opts.forceFileStorage || (opts.platform ?? PLATFORM) !== 'darwin';
}

/** Read the profile's signed-in email from its file-backed token metadata, if present. */
export function antigravityFileAccount(dataDir: string): NativeAccount | null {
  const meta = readTokenFileMeta(dataDir);
  if (!meta?.email) return null;
  return {
    label: meta.email,
    organization: null,
    subscription: null,
    provider: 'antigravity',
  };
}

/**
 * Read file-backed account metadata only when file storage is authoritative for the profile.
 * Returns `null` for the macOS `default` profile so a stale fallback file never overrides Keychain.
 */
export function antigravityAuthoritativeFileAccount(
  dataDir: string,
  opts: { forceFileStorage: boolean; platform?: NodeJS.Platform },
): NativeAccount | null {
  if (!antigravityUsesAuthoritativeFileStorage(opts)) return null;
  return antigravityFileAccount(dataDir);
}

/** Stable SHA-256 digest of the file-backed profile's email for restart identity guards. */
export function antigravityFileAccountDigest(
  dataDir: string,
  opts?: { forceFileStorage?: boolean; platform?: NodeJS.Platform },
): string | undefined {
  if (
    opts !== undefined &&
    !antigravityUsesAuthoritativeFileStorage({
      forceFileStorage: opts.forceFileStorage ?? true,
      ...(opts.platform === undefined ? {} : { platform: opts.platform }),
    })
  ) {
    return undefined;
  }
  const email = readTokenFileMeta(dataDir)?.email;
  if (!email) return undefined;
  return createHash('sha256').update(email.toLowerCase()).digest('hex');
}

/** True when `<dataDir>/antigravity-oauth-token` exists and carries a non-empty `token` entry. */
export function antigravityHasTokenFile(dataDir: string): boolean {
  return readTokenFileMeta(dataDir)?.hasToken === true;
}

/**
 * Metadata-only macOS Keychain existence check (no `-w`, no `-g`).
 * Never reads the secret value and never prompts the user for Keychain access.
 */
async function macOsKeychainHasAntigravityItem(): Promise<boolean> {
  try {
    const res = await run(
      ['/usr/bin/security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity'],
      { timeoutMs: 5_000 },
    );
    return !res.timedOut && res.code === 0;
  } catch {
    return false;
  }
}

export interface AntigravityProbeGateOptions {
  /** Named profiles always force file-backed storage and must never fall back to OS Keychain. */
  forceFileStorage: boolean;
  platform?: NodeJS.Platform;
  keychainProbe?: () => Promise<boolean>;
}

export type AntigravityProbeGateResult =
  { ok: true; source: 'keychain' | 'file' } | { ok: false; reason: string };

/**
 * Fail-closed gate before invoking `agy usage --json`.
 * Running `agy usage --json` on an unauthenticated profile starts interactive OAuth and opens the
 * user's browser; this gate guarantees we refuse before spawning `agy` whenever no login exists.
 *
 * On macOS `default` (`forceFileStorage: false`), OS Keychain is checked before any fallback token
 * file so callers can distinguish a live Keychain login from a file-only fallback.
 */
export async function antigravityCanProbeUsage(
  dataDir: string,
  opts: AntigravityProbeGateOptions,
): Promise<AntigravityProbeGateResult> {
  if (opts.forceFileStorage) {
    if (antigravityHasTokenFile(dataDir)) return { ok: true, source: 'file' };
    return {
      ok: false,
      reason: 'the Antigravity profile is not signed in (no antigravity-oauth-token)',
    };
  }
  const platform = opts.platform ?? PLATFORM;
  if (platform === 'darwin') {
    const hasDirState = antigravityAuthPresentAt(dataDir);
    if (hasDirState) {
      const check = opts.keychainProbe ?? macOsKeychainHasAntigravityItem;
      if (await check()) return { ok: true, source: 'keychain' };
    }
    if (antigravityHasTokenFile(dataDir)) return { ok: true, source: 'file' };
    if (!hasDirState) {
      return { ok: false, reason: 'Antigravity has no cached state on this host' };
    }
    return { ok: false, reason: 'Antigravity default profile is not signed in' };
  }
  if (antigravityHasTokenFile(dataDir)) return { ok: true, source: 'file' };
  return {
    ok: false,
    reason: 'the Antigravity profile is not signed in (no antigravity-oauth-token)',
  };
}
