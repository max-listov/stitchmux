import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  isAntigravityProfileBinding,
  isClaudeProfileBinding,
} from '../../config/antigravityProfileSchema.ts';
import {
  type ClaudeProfileBinding,
  type ClaudeProfileEntry,
  claudeProfileEntries,
  STOCK_PROFILE,
} from '../../config/claudeProfileSchema.ts';
import { processEnv } from '../../env.ts';
import type { AgentKind, MachineConfig, Session } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { verifyAntigravityProfile } from '../antigravity/namedProfiles.ts';
import { digestOf, envFilePath } from '../launch/launchInputs.ts';
import { readEnvFile } from '../launch/sessionEnv.ts';
import { CLAUDE_PROFILE_AUTH_ENV } from './profileRoot.ts';

type ProfileHost = Pick<MachineConfig, 'claudeProfiles'>;
type SessionProfileHost = Pick<
  MachineConfig,
  'claudeProfiles' | 'antigravityDataDir' | 'antigravityProfiles'
>;
const LoginSchema = z.object({
  oauthAccount: z.object({ accountUuid: z.string().min(1).nullish() }).nullish(),
});

export function claudeProfileId(binding: ClaudeProfileBinding): string {
  return binding.configDir === null ? 'default' : `claude-${digestOf(binding.configDir)}`;
}

function readOptionalJson(path: string): unknown {
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return undefined;
    throw new Error(`Cannot read ${path}`, { cause: error });
  }
  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}`, { cause: error });
  }
}

function physicalDirectory(path: string): string {
  try {
    const dir = realpathSync(path);
    if (statSync(dir).isDirectory()) return dir;
  } catch (error) {
    throw new Error(`Claude profile directory unavailable: ${path}`, { cause: error });
  }
  throw new Error(`Claude profile path is not a directory: ${path}`);
}

function samePhysicalDirectory(path: string, directory: string): boolean {
  try {
    return realpathSync(path) === realpathSync(directory);
  } catch {
    return path === directory;
  }
}

function accountDigest(dir: string | null): string | undefined {
  const file = join(dir ?? HOME, '.claude.json');
  const data = readOptionalJson(file);
  if (data === undefined) return undefined;
  const login = LoginSchema.safeParse(data);
  if (!login.success)
    throw new Error(`Invalid Claude account metadata in ${file}`, { cause: login.error });
  const id = login.data.oauthAccount?.accountUuid;
  return id ? createHash('sha256').update(id).digest('hex') : undefined;
}

/** Bind a directory and the account signed in there, as a session keeps them. */
export function bindClaudeProfile(
  profile: Pick<ClaudeProfileEntry, 'name' | 'directory'>,
): ClaudeProfileBinding {
  const binding: ClaudeProfileBinding =
    profile.directory === null
      ? { source: 'default', name: STOCK_PROFILE, configDir: null }
      : {
          source: 'machine',
          name: profile.name,
          configDir: physicalDirectory(profile.directory),
        };
  const digest = accountDigest(binding.configDir);
  return digest === undefined ? binding : { ...binding, accountDigest: digest };
}

/** The profile of the machine with this name; `default` is the login Claude uses by itself, whatever
 *  the machine calls it. */
export function findClaudeProfile(
  m: ProfileHost,
  name: string,
): ClaudeProfileEntry | undefined {
  const profiles = claudeProfileEntries(m);
  return name === STOCK_PROFILE
    ? profiles[0]
    : profiles.find((profile) => profile.name === name);
}

/** Resolve once at admission. A restart uses the saved location and identity. */
export function selectClaudeProfile(
  m: ProfileHost,
  agent: AgentKind,
  name: string,
): ClaudeProfileBinding {
  if (agent !== 'claude')
    throw new Error('Named profiles are available for Claude and Antigravity only');
  const declared = findClaudeProfile(m, name);
  if (!declared) throw new Error(`Unknown Claude profile: ${name}`);
  return bindClaudeProfile(declared);
}

/** A profile can be renamed; its directory cannot leave the list, and its account cannot change. */
export function verifyClaudeProfile(m: ProfileHost, binding: ClaudeProfileBinding): void {
  if (binding.configDir !== null) {
    const listed = claudeProfileEntries(m).some(
      ({ directory }) =>
        directory !== null && samePhysicalDirectory(directory, binding.configDir),
    );
    if (!listed)
      throw new Error(
        `No Claude profile of this machine has the directory this session was registered with (${binding.name})`,
      );
    physicalDirectory(binding.configDir);
  }
  if (
    binding.accountDigest !== undefined &&
    accountDigest(binding.configDir) !== binding.accountDigest
  )
    throw new Error(
      `Claude profile ${binding.name} no longer identifies the pinned account`,
    );
}

/** What the env file of a session declares, by variable; empty when it declares no file. */
export function declaredEnv(
  session: Pick<Session, 'dir' | 'envFile'>,
): Readonly<Record<string, string>> {
  const path = envFilePath(session);
  return path === null ? {} : readEnvFile(path, { ...processEnv, HOME });
}

export function verifySessionProfile(
  m: SessionProfileHost,
  session: Pick<Session, 'agent' | 'dir' | 'envFile' | 'profile'>,
): void {
  const binding = session.profile;
  if (session.agent === 'antigravity') {
    if (!binding) return;
    if (!isAntigravityProfileBinding(binding))
      throw new Error('Antigravity session requires an Antigravity profile binding');
    verifyAntigravityProfile(m, binding);
    return;
  }
  if (session.agent !== 'claude') {
    if (!binding) return;
    throw new Error('Named profiles are available for Claude and Antigravity only');
  }
  if (binding && !isClaudeProfileBinding(binding))
    throw new Error('Claude session requires a Claude profile binding');
  if (binding) verifyClaudeProfile(m, binding);
  const declared = declaredEnv(session);
  const dir = declared.CLAUDE_CONFIG_DIR?.trim();
  if (!binding) {
    if (dir)
      throw new Error(
        `The env file sets CLAUDE_CONFIG_DIR, which is chosen by a profile: add the directory with 'stitchmux profiles add' and create the session with --profile`,
      );
    return;
  }
  if (declared.HOME && physicalDirectory(declared.HOME) !== physicalDirectory(HOME))
    throw new Error(
      `Claude profile ${binding.name} conflicts with HOME in the declared env file`,
    );
  // Without a pinned account the profile is a directory alone, and what a session signs in with is
  // its own.
  const conflict =
    binding.accountDigest === undefined
      ? undefined
      : CLAUDE_PROFILE_AUTH_ENV.find((key) => declared[key]?.trim());
  if (conflict)
    throw new Error(
      `Claude profile ${binding.name} conflicts with ${conflict} in the declared env file`,
    );
  if (
    dir &&
    (binding.configDir === null || !samePhysicalDirectory(dir, binding.configDir))
  )
    throw new Error(
      `Claude profile ${binding.name} conflicts with CLAUDE_CONFIG_DIR in the declared env file`,
    );
}
