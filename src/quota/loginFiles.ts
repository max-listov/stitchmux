import { statSync } from 'node:fs';
import { join } from 'node:path';
import { claudeProfile } from '../agent/claude/profileRoot.ts';
import type { MachineConfig } from '../types.ts';
import { HOME } from '../util/home.ts';
import type { ProbeTarget } from './probeEnv.ts';

/** A login that ends within this is said with a warning mark, and its owner gets one letter. */
export const LOGIN_WARN_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Where a profile keeps its login, read only for WHEN it was last written — never its contents.
 *
 * A sign-in (`claude auth login`, `/login` in a session, `codex login`) rewrites these files, so a
 * write after a failed probe is the cheapest evidence that asking again would now answer
 * differently. On macOS a Claude token lives in the Keychain, not in `.credentials.json`; there the
 * profile file `.claude.json`, which a sign-in also rewrites, is the evidence. That file is written
 * on other occasions too, which costs at most one extra status call for a profile already failing.
 */
export function loginFiles(
  m: Pick<MachineConfig, 'projectsDir'>,
  target: Pick<ProbeTarget, 'provider' | 'home' | 'envFile'>,
  home: string = HOME,
): string[] {
  if (target.provider === 'claude') {
    if (target.home !== null)
      return [join(target.home, '.credentials.json'), join(target.home, '.claude.json')];
    const profile = claudeProfile(
      { dir: home, ...(target.envFile === null ? {} : { envFile: target.envFile }) },
      m,
    );
    return [join(home, '.claude', '.credentials.json'), profile.globalConfigFile];
  }
  if (target.provider === 'codex') return [join(target.home ?? join(home, '.codex'), 'auth.json')];
  return [];
}

/** The newest write among the profile's login files, in epoch milliseconds; null when none exists. */
export function loginTouchedAt(
  m: Pick<MachineConfig, 'projectsDir'>,
  target: Pick<ProbeTarget, 'provider' | 'home' | 'envFile'>,
  home: string = HOME,
): number | null {
  let newest: number | null = null;
  for (const file of loginFiles(m, target, home)) {
    try {
      const at = statSync(file).mtimeMs;
      if (newest === null || at > newest) newest = at;
    } catch {
      // absent: this profile keeps its login elsewhere, or has none
    }
  }
  return newest;
}
