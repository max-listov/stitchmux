import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  antigravityAuthoritativeFileAccount,
  antigravityCanProbeUsage,
} from '../agent/antigravity/account.ts';
import { cachedAntigravityTier } from '../agent/antigravity/catalog.ts';
import { antigravityProfileId } from '../agent/antigravity/namedProfiles.ts';
import {
  antigravityBin,
  antigravityDataDir,
  antigravityDirFlags,
} from '../agent/antigravity/preflight.ts';
import type { MachineConfig } from '../types.ts';
import { run } from '../util/spawn.ts';
import {
  parseAntigravityLogIdentity,
  parseAntigravityUsage,
} from './antigravityUsage.ts';
import {
  childEnv,
  clean,
  type ProbeOutcome,
  type ProbeTarget,
  probeDirectory,
} from './probeEnv.ts';

export async function probeAntigravity(
  m: MachineConfig,
  target: ProbeTarget,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  signal?.throwIfAborted();
  const executable = antigravityBin(m);
  if (executable === undefined)
    return { ok: false, error: 'no antigravity executable is configured' };
  const dataDir = target.home ?? antigravityDataDir(m);
  const forceFileStorage = target.home !== null;
  const gate = await antigravityCanProbeUsage(dataDir, { forceFileStorage });
  if (!gate.ok) return { ok: false, error: gate.reason };

  const env = childEnv(target);
  const logDir = mkdtempSync(join(tmpdir(), 'stitchmux-agy-usage-'));
  const logFile = join(logDir, 'usage.log');
  try {
    // Use the `usage --json` subcommand rather than `-p /usage`: print mode persists an empty
    // conversation (`conversations/<uuid>.db` + `brain/<uuid>/`) on every probe, whereas
    // `usage --json` returns the same JSON payload without creating conversation state.
    // Global flags (`--gemini_dir`, `--app_data_dir`, `--log-file`) must precede `usage` —
    // `agy usage` rejects them after the subcommand.
    const argv = [
      executable,
      ...antigravityDirFlags(dataDir),
      '--log-file',
      logFile,
      'usage',
      '--json',
    ];
    const usage = await run(argv, {
      cwd: probeDirectory(),
      env,
      timeoutMs: 30_000,
      signal,
    });
    if (usage.timedOut) return { ok: false, error: 'agy usage timed out' };
    if (usage.code !== 0) return { ok: false, error: `agy usage exited ${usage.code}` };
    const parsed = parseAntigravityUsage(usage.stdout, Date.now());
    if (!parsed.ok) return { ok: false, error: parsed.error };

    let logLabel: string | null = null;
    if (existsSync(logFile)) {
      try {
        logLabel = clean(
          parseAntigravityLogIdentity(readFileSync(logFile, 'utf8')).email,
          256,
        );
      } catch {
        logLabel = null;
      }
    }
    const fileLabel = clean(
      antigravityAuthoritativeFileAccount(dataDir, { forceFileStorage })?.label,
      256,
    );
    // On macOS, the `default` profile (`forceFileStorage === false`) authenticates via Keychain,
    // so a stray fallback `antigravity-oauth-token` file on disk is never authoritative — if
    // `--log-file` did not report an email, return `null` rather than misattributing quota to the
    // stale file. Linux and file-backed named profiles keep reading the token file.
    const label = forceFileStorage ? (fileLabel ?? logLabel) : (logLabel ?? fileLabel);
    const profileId =
      target.home === null
        ? 'default'
        : antigravityProfileId({
            agent: 'antigravity',
            source: 'machine',
            name: 'named',
            dataDir: target.home,
            storage: 'file',
          });
    const plan = clean(cachedAntigravityTier(m, profileId), 64);
    const limits = plan === null ? parsed.limits : { ...parsed.limits, plan };
    return {
      ok: true,
      label,
      plan,
      provider: 'antigravity',
      limits,
    };
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
}
