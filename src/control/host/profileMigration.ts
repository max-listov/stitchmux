import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { bindClaudeProfile, declaredEnv } from '../../agent/claude/namedProfiles.ts';
import { CLAUDE_PROFILE_AUTH_ENV } from '../../agent/claude/profileRoot.ts';
import {
  claudeProfileEntries,
  ProfileDirectorySchema,
  ProfileNameSchema,
  STOCK_PROFILE,
} from '../../config/claudeProfileSchema.ts';
import { loadMachineConfig } from '../../config/machine.ts';
import { processEnv } from '../../env.ts';
import { canonicalAccountPath, unlistedProfileName } from '../../session/profileName.ts';
import { loadSessions, writeSessionsUnlocked } from '../../session/registry.ts';
import { withSessionRegistryLock } from '../../session/registryLock.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { log } from '../../util/log.ts';
import { isJsonObject } from '../../util/record.ts';
import { updateMachineConfigFile } from './profileConfig.ts';

/*
 * Brings a machine from before profiles had one list to that list. A profile could then come from
 * the registry of `claude-multiprofile`, or be a CLAUDE_CONFIG_DIR in the env file of a session. Run
 * once as the daemon starts, before it looks after any session; on a machine that has nothing of the
 * kind it writes nothing. No conversation moves: the directory of every session stays what it was.
 */

const RegistrySchema = z.object({
  profiles: z.array(
    z.object({
      name: ProfileNameSchema,
      code: z.object({ configDir: ProfileDirectorySchema }).nullish(),
    }),
  ),
});

interface Found {
  name: string;
  directory: string;
}

function registered(): Found[] {
  const xdg = processEnv.XDG_CONFIG_HOME;
  const path = join(
    xdg !== undefined && isAbsolute(xdg) ? xdg : join(HOME, '.config'),
    'claude-multiprofile',
    'profiles.json',
  );
  if (!existsSync(path)) return [];
  try {
    return RegistrySchema.parse(JSON.parse(readFileSync(path, 'utf8'))).profiles.flatMap(
      ({ name, code }) => (code ? [{ name, directory: code.configDir }] : []),
    );
  } catch (error) {
    log.warn({ msg: 'profile registry not imported', path, err: String(error) });
    return [];
  }
}

/** The variables of an env file that said only which profile it was. */
const PROFILE_VARIABLES = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_PROFILE_LABEL']);

function environmentOf(session: Session): Readonly<Record<string, string>> {
  try {
    return declaredEnv(session);
  } catch {
    return {}; // an unreadable file is reported when the session starts
  }
}

function environmentProfile(session: Session): Found | null {
  if (session.agent !== 'claude' || session.profile !== undefined) return null;
  const env = environmentOf(session);
  const directory = env.CLAUDE_CONFIG_DIR?.trim()
    .replace(/^~(?=\/|$)/, HOME)
    .replace(/\/+$/, '');
  if (!directory || !isAbsolute(directory)) return null;
  return {
    directory,
    name: env.CLAUDE_PROFILE_LABEL?.trim() || unlistedProfileName(directory),
  };
}

/** The profiles the machine has to list and does not, each under a name that is free. */
function profilesToList(m: MachineConfig, sessions: readonly Session[]): Found[] {
  const entries = claudeProfileEntries(m);
  const names = new Set([STOCK_PROFILE, ...entries.map(({ name }) => name)]);
  const listed = new Set(
    entries.flatMap(({ directory }) =>
      directory === null ? [] : canonicalAccountPath(directory),
    ),
  );
  const found: Found[] = [];
  const candidates: Found[] = [
    // A machine that has a list of its own has already chosen what is on it.
    ...(m.claudeProfiles === undefined ? registered() : []),
    ...sessions.flatMap((session) => {
      if (session.agent !== 'claude') return [];
      const { profile } = session;
      if (profile !== undefined && 'configDir' in profile && profile.configDir !== null)
        return [{ name: profile.name, directory: profile.configDir }];
      return environmentProfile(session) ?? [];
    }),
  ];
  for (const candidate of candidates) {
    const directory = canonicalAccountPath(candidate.directory);
    if (listed.has(directory) || !existsSync(directory)) continue;
    listed.add(directory);
    const stem = ProfileNameSchema.safeParse(candidate.name).data ?? 'profile';
    let name = stem;
    for (let next = 2; names.has(name); next += 1) name = `${stem}-${next}`;
    names.add(name);
    found.push({ name, directory: candidate.directory });
  }
  return found;
}

/** A session that named its profile in its env file, registered with it instead; the file goes when
 *  it said nothing else. Unchanged when there is nothing to do or the directory is not there. */
function withListedProfile(m: MachineConfig, session: Session): Session {
  const own = environmentProfile(session);
  if (own === null) return session;
  const directory = canonicalAccountPath(own.directory);
  const entry = claudeProfileEntries(m).find(
    (profile) =>
      profile.directory !== null && canonicalAccountPath(profile.directory) === directory,
  );
  if (entry === undefined) return session;
  const env = environmentOf(session);
  let profile: ReturnType<typeof bindClaudeProfile>;
  try {
    profile = bindClaudeProfile(entry);
  } catch (error) {
    log.warn({
      msg: 'session keeps its env file',
      name: session.name,
      err: String(error),
    });
    return session;
  }
  // A session that signs in with something of its own runs on the directory, not on its account.
  if (CLAUDE_PROFILE_AUTH_ENV.some((key) => env[key]?.trim())) {
    delete profile.accountDigest;
  }
  const { envFile, ...rest } = session;
  const says = Object.entries(env).some(
    ([key, value]) => value.trim() !== '' && !PROFILE_VARIABLES.has(key),
  );
  return says && envFile !== undefined
    ? { ...rest, envFile, profile }
    : { ...rest, profile };
}

/** Bring the machine to one list of profiles; what it answers is the configuration after that. */
export async function listProfiles(m: MachineConfig): Promise<MachineConfig> {
  const missing = profilesToList(m, loadSessions(m));
  if (missing.length > 0) {
    await updateMachineConfigFile(m, (draft) => {
      draft.claudeProfiles = {
        ...(isJsonObject(draft.claudeProfiles) ? draft.claudeProfiles : {}),
        ...Object.fromEntries(missing.map(({ name, directory }) => [name, directory])),
      };
    });
    log.info({
      msg: 'claude profiles listed',
      profiles: missing.map(({ name }) => name),
    });
  }
  const current = missing.length > 0 ? loadMachineConfig() : m;
  const isNamedByFile = (session: Session): boolean =>
    withListedProfile(current, session) !== session;
  if (!loadSessions(current).some(isNamedByFile)) return current;
  await withSessionRegistryLock(current, async () => {
    const sessions = loadSessions(current);
    const next = sessions.map((session) => withListedProfile(current, session));
    await writeSessionsUnlocked(current, next);
    log.info({
      msg: 'sessions registered with their profile',
      sessions: next
        .filter((session, at) => session !== sessions[at])
        .map(({ name }) => name),
    });
  });
  return current;
}
