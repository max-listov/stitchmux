import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { namedAntigravityProfiles } from '../agent/antigravity/namedProfiles.ts';
import { claudeProfile } from '../agent/claude/profileRoot.ts';
import { codexProfile } from '../agent/codex/profileRoot.ts';
import { isAntigravityProfileBinding } from '../config/antigravityProfileSchema.ts';
import { claudeProfileEntries, STOCK_PROFILE } from '../config/claudeProfileSchema.ts';
import type { MachineConfig, Session } from '../types.ts';

/*
 * What a profile is called. The machine names its directories, so the name is asked by the directory
 * and a renamed profile is renamed for every session under it at once.
 */

export function canonicalAccountPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export interface ProfileNames {
  /** The name of a profile by its directory, null for the login the agent uses by itself; null for
   *  a directory the machine does not list. */
  name: (agent: string, directory: string | null) => string | null;
  /**
   * How it is shown: the label the machine gives it, else the account it is signed in as, without
   * the address of its mail server. Null when neither is known.
   */
  label: (agent: string, directory: string | null, email: string | null) => string | null;
}

export function profileNames(m: MachineConfig): ProfileNames {
  const stock = claudeProfileEntries(m)[0];
  const names = new Map<string, string>();
  const labels = new Map<string, string>();
  for (const { name, directory, label } of claudeProfileEntries(m)) {
    const key = `claude:${directory === null ? '' : canonicalAccountPath(directory)}`;
    names.set(key, name);
    if (label !== null) labels.set(key, label);
  }
  for (const { name, dataDir } of namedAntigravityProfiles(m))
    if (dataDir !== null) names.set(`antigravity:${canonicalAccountPath(dataDir)}`, name);
  const keyOf = (agent: string, directory: string | null): string =>
    `${agent}:${directory === null ? '' : canonicalAccountPath(directory)}`;
  return {
    name: (agent, directory) =>
      directory === null
        ? agent === 'claude'
          ? (stock?.name ?? STOCK_PROFILE)
          : STOCK_PROFILE
        : (names.get(keyOf(agent, directory)) ?? null),
    label: (agent, directory, email) =>
      labels.get(keyOf(agent, directory)) ?? (email?.split('@')[0] || null),
  };
}

/** A directory the machine does not list, called by its last component: `~/.claude-2` is `claude-2`. */
export function unlistedProfileName(directory: string): string {
  return basename(directory).replace(/^\.+/, '').slice(0, 128) || STOCK_PROFILE;
}

/** The directory of the profile a session runs under; null for the login the agent uses by itself. */
export function sessionProfileDirectory(
  m: MachineConfig,
  session: Session,
): string | null {
  if (session.agent === 'claude') return claudeProfile(session, m).configDir;
  if (session.agent === 'antigravity')
    return isAntigravityProfileBinding(session.profile) ? session.profile.dataDir : null;
  if (session.agent === 'codex')
    return codexProfile(session, { codexHome: undefined, codexSessionsDir: undefined })
      .configDir;
  return null;
}

/** Its name now, else the one it was registered under; null for a directory that never had one. */
export function sessionProfileName(
  m: MachineConfig,
  session: Session,
  names: ProfileNames = profileNames(m),
): string | null {
  return (
    names.name(session.agent, sessionProfileDirectory(m, session)) ??
    session.profile?.name ??
    null
  );
}
