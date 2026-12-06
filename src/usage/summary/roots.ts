import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { namedAntigravityProfiles } from '../../agent/antigravity/namedProfiles.ts';
import { antigravityDataDir } from '../../agent/antigravity/preflight.ts';
import { namedClaudeProfiles } from '../../agent/claude/namedProfiles.ts';
import type { MachineConfig } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import type { UsageProvider, UsageSourceReason } from '../summarySchema.ts';
import { classifyFsReason, type UsageRootSpec } from './types.ts';

export interface DiscoverRootsOptions {
  /** Optional provider filter; omitted discovers all 5 providers. */
  providers?: readonly UsageProvider[];
  /** Optional per-(provider, profileLabel) predicate (used for App Grant profile scoping). */
  allowProfile?: (provider: UsageProvider, profileLabel: string) => boolean;
  /** Override home directory for unit tests of host-mode discovery. */
  home?: string;
  /** Override ambient discovery guard (defaults to disabled in tests and `pluginMode`). */
  allowAmbientDiscovery?: boolean;
}

function sha256Hex(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) hash.update('\0');
    hash.update(parts[i] ?? '');
  }
  return hash.digest('hex');
}

function inspectRoot(
  machine: string,
  provider: UsageProvider,
  rawPath: string,
  profileLabel: string,
): UsageRootSpec {
  const fallbackCanonical = resolve(rawPath);
  let canonicalPath = fallbackCanonical;
  let exists = false;
  let reason: UsageSourceReason | null = null;
  let devId = 'missing';
  let physicalSourceId: string | null = null;

  try {
    canonicalPath = realpathSync(rawPath);
    const stat = lstatSync(canonicalPath, { bigint: true });
    if (stat.isDirectory()) {
      exists = true;
      devId = String(stat.dev);
      physicalSourceId = sha256Hex([
        'stitchmux-usage-physical-v1',
        provider,
        String(stat.dev),
        String(stat.ino),
      ]);
    } else {
      reason = 'unreadable';
    }
  } catch (error) {
    reason = classifyFsReason(error);
  }

  return {
    provider,
    rootPath: canonicalPath,
    profileLabel,
    fingerprint: sha256Hex(['stitchmux-usage-source-v1', machine, provider, canonicalPath, devId]),
    physicalSourceId,
    exists,
    reason,
  };
}

function defaultHostAmbientAllowed(m: MachineConfig, override?: boolean): boolean {
  if (override !== undefined) return override;
  if (m.pluginMode) return false;
  if (process.env.STITCHMUX_TEST_HOME !== undefined) return false;
  return true;
}

function resolveOpenCodeDirs(
  m: MachineConfig,
  home: string,
  ambientAllowed: boolean,
): Array<{ dir: string; profileLabel: string }> {
  if (m.opencodeDataDir) {
    return [{ dir: m.opencodeDataDir, profileLabel: 'default' }];
  }
  if (!ambientAllowed) return [];
  const envDirs = process.env.OPENCODE_DATA_DIR?.split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && isAbsolute(v));
  if (envDirs && envDirs.length > 0) {
    return envDirs.map((dir, i) => ({
      dir,
      profileLabel: i === 0 ? 'default' : `env-${i + 1}`,
    }));
  }
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'share');
  return [{ dir: join(base, 'opencode'), profileLabel: 'default' }];
}

function resolveAntigravityConversationDir(rootDir: string): string {
  return basename(rootDir) === 'conversations' ? rootDir : join(rootDir, 'conversations');
}

/**
 * Discover every configured and host-standard provider history root on this machine, deduplicated
 * by canonical `realpath`.
 *
 * Isolation invariant: when running under `STITCHMUX_TEST_HOME` or `pluginMode`, ambient `HOME`,
 * `XDG_*`, `claude-multiprofile`, and sibling `~/.gemini/*` paths are never probed; only paths
 * declared on `MachineConfig` are inspected.
 */
export function discoverUsageRoots(
  m: MachineConfig,
  options: DiscoverRootsOptions = {},
): UsageRootSpec[] {
  const home = options.home ?? HOME;
  const ambient = defaultHostAmbientAllowed(m, options.allowAmbientDiscovery);
  const wanted = options.providers ? new Set(options.providers) : null;
  const allowProfile = options.allowProfile ?? (() => true);
  const seen = new Set<string>();
  const out: UsageRootSpec[] = [];

  const add = (
    provider: UsageProvider,
    rawPath: string,
    profileLabel: string,
    authProfile = profileLabel,
  ) => {
    if (wanted !== null && !wanted.has(provider)) return;
    if (!allowProfile(provider, authProfile)) return;
    const spec = inspectRoot(m.rcPrefix, provider, rawPath, profileLabel);
    const dedupeKey = `${provider}\0${spec.rootPath}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push(spec);
  };

  // 1. Claude Code: always use m.projectsDir for default; add named profiles.
  if (wanted === null || wanted.has('claude')) {
    add('claude', m.projectsDir, 'default');
    const profiles = ambient
      ? (() => {
          try {
            return namedClaudeProfiles(m);
          } catch {
            return Object.entries(m.claudeProfiles ?? {}).map(([name, configDir]) => ({
              name,
              configDir,
              source: 'machine' as const,
            }));
          }
        })()
      : Object.entries(m.claudeProfiles ?? {}).map(([name, configDir]) => ({
          name,
          configDir,
          source: 'machine' as const,
        }));
    for (const profile of profiles) {
      if (profile.configDir !== null) {
        add('claude', join(profile.configDir, 'projects'), profile.name);
      }
    }
  }

  // 2. Codex: configured sessions dir + sibling archived_sessions (authorized under `default`).
  if (wanted === null || wanted.has('codex')) {
    if (m.codexSessionsDir) add('codex', m.codexSessionsDir, 'default');
    else if (ambient) add('codex', join(home, '.codex', 'sessions'), 'default');
    const codexHome =
      m.codexHome ??
      (m.codexSessionsDir ? dirname(m.codexSessionsDir) : undefined) ??
      (ambient ? join(home, '.codex') : undefined);
    if (codexHome) {
      const archived = join(codexHome, 'archived_sessions');
      if (existsSync(archived)) add('codex', archived, 'archived', 'default');
    }
  }

  // 3. Antigravity: configured dataDir + named profiles + standard siblings in host mode.
  if (wanted === null || wanted.has('antigravity')) {
    const primaryDataDir = m.antigravityDataDir ?? (ambient ? antigravityDataDir(m, home) : null);
    if (primaryDataDir !== null) {
      add('antigravity', resolveAntigravityConversationDir(primaryDataDir), 'default');
    }
    for (const profile of namedAntigravityProfiles(m)) {
      if (profile.dataDir !== null) {
        add('antigravity', resolveAntigravityConversationDir(profile.dataDir), profile.name);
      }
    }
    // Only probe sibling ~/.gemini/* installs when running in host mode without explicit override.
    if (ambient && m.antigravityDataDir === undefined) {
      const siblings: Array<[string, string]> = [
        [join(home, '.gemini', 'antigravity'), 'ide-default'],
        [join(home, '.gemini', 'antigravity-ide'), 'ide'],
        [join(home, '.gemini', 'antigravity-backup'), 'backup'],
        [join(home, '.config', 'antigravity'), 'config'],
      ];
      for (const [dir, label] of siblings) {
        const convDir = resolveAntigravityConversationDir(dir);
        if (existsSync(convDir)) add('antigravity', convDir, label);
      }
    }
  }

  // 4. OpenCode: explicit m.opencodeDataDir or XDG/OPENCODE_DATA_DIR in host mode.
  if (wanted === null || wanted.has('opencode')) {
    for (const entry of resolveOpenCodeDirs(m, home, ambient)) {
      add('opencode', entry.dir, entry.profileLabel);
    }
  }

  // 5. Custom: live-only usage SQLite ledgers under stateDir/usage.
  if (wanted === null || wanted.has('custom')) {
    add('custom', join(m.stateDir, 'usage'), 'default');
  }

  return out;
}
