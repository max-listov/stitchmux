import { mkdirSync } from 'node:fs';
import {
  antigravityManagedExtraEnv,
  isAntigravityStrippedEnvKey,
} from '../agent/antigravity/envHygiene.ts';
import { CLAUDE_PROFILE_AUTH_ENV } from '../agent/claude/profileRoot.ts';
import { isReservedEnvKey, readEnvFile } from '../agent/launch/sessionEnv.ts';
import { STATE_DIR } from '../config/paths.ts';
import { processEnv } from '../env.ts';
import type { PlanLimits } from '../runtime/planLimitsSchema.ts';
import type { QuotaProvider } from './store.ts';

export interface ProbeTarget {
  provider: QuotaProvider;
  /** `claude:<config dir>` / `codex:<home>` / `antigravity:<dataDir>`; `default` for the default profile. */
  key: string;
  /** The profile's directory, or null for the default one. */
  home: string | null;
  /** A session's declared env file for this profile: the program must run in the environment the
   *  sessions do (an empty API key variable switches key billing off there). */
  envFile: string | null;
}

export type ProbeOutcome =
  | {
      ok: true;
      label: string | null;
      plan: string | null;
      /** Vendor or serving name of the account (`claude`, `chatgpt`, `antigravity`). */
      provider: string | null;
      limits: PlanLimits;
      /** When the vendor says the login itself ends (Claude `loginExpiresAt`); null when it does not say. */
      loginExpiresAt?: string | null;
    }
  | {
      ok: false;
      error: string;
      /** The vendor said nobody is signed in: an answer about the login, not a failure to ask. */
      signedOut?: true;
    };

/**
 * Variables the child must not inherit: the ones that name a profile (the target sets its own), mark
 * the caller as another Claude, or carry any credential. The probe asks about the PROFILE's own
 * login, so a token, key, cloud switch or gateway in the daemon's or a shell's environment would
 * answer for a different account — the launch of a session removes the same names for the same
 * reason. What the profile's declared env file then sets is applied on top, as it is for a session.
 */
const STRIPPED = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_HOME',
  'OPENAI_API_KEY',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  ...CLAUDE_PROFILE_AUTH_ENV,
];

export function childEnv(target: ProbeTarget): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(processEnv)) {
    if (value === undefined || STRIPPED.includes(key) || isReservedEnvKey(key)) continue;
    if (target.provider === 'antigravity' && isAntigravityStrippedEnvKey(key)) continue;
    env[key] = value;
  }
  if (target.provider === 'antigravity') {
    Object.assign(
      env,
      antigravityManagedExtraEnv({
        forceFileStorage: target.home !== null,
        ambient: env,
      }),
    );
  }
  if (target.envFile !== null) {
    for (const [key, value] of Object.entries(readEnvFile(target.envFile, env)))
      if (!isReservedEnvKey(key)) env[key] = value;
  }
  if (target.home !== null) {
    if (target.provider === 'claude') env.CLAUDE_CONFIG_DIR = target.home;
    else if (target.provider === 'codex') env.CODEX_HOME = target.home;
    else if (target.provider === 'antigravity')
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  } else {
    // A default-profile probe must never inherit a redirected profile directory from an env file:
    // on macOS setting CLAUDE_CONFIG_DIR selects a different Keychain entry than the stock profile.
    if (target.provider === 'claude') delete env.CLAUDE_CONFIG_DIR;
    else if (target.provider === 'codex') delete env.CODEX_HOME;
  }
  return env;
}

/** A value a vendor program returned, trimmed and bounded; empty is absent. The store refuses an
 *  empty string, and one odd answer must not abort a pass over every other profile. */
export const clean = (value: string | null | undefined, max: number): string | null => {
  const text = (value ?? '').trim();
  return text === '' ? null : text.slice(0, max);
};

/** A scratch directory the probe runs in, so the program never writes a project entry for anything
 *  the user works in. Created once and reused. */
export function probeDirectory(): string {
  const dir = `${STATE_DIR}/quota/probe-cwd`;
  mkdirSync(dir, { recursive: true });
  return dir;
}
