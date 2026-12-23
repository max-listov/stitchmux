import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { antigravityAuthoritativeFileAccount } from '../../agent/antigravity/account.ts';
import {
  antigravityLaunchOptions,
  antigravityProfileDataDir,
  namedAntigravityProfiles,
  selectAntigravityProfile,
} from '../../agent/antigravity/namedProfiles.ts';
import {
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_MULTIPROFILE_MIN_VERSION,
  antigravityBin,
  readAntigravityVersion,
} from '../../agent/antigravity/preflight.ts';
import { profileAccount } from '../../agent/claude/account.ts';
import { findClaudeProfile } from '../../agent/claude/namedProfiles.ts';
import {
  type ClaudeProfileEntry,
  ClaudeProfilesSchema,
  claudeProfileEntries,
  claudeProfilesOf,
  STOCK_PROFILE,
} from '../../config/claudeProfileSchema.ts';
import { readQuotaRecord } from '../../quota/store.ts';
import { antigravityProfileEmail } from '../../quota/view.ts';
import { profileNames } from '../../session/profileName.ts';
import type { MachineConfig } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { isJsonObject } from '../../util/record.ts';
import { compareSemver } from '../../util/version.ts';
import { profileAllowedForGrant } from '../grants/policy.ts';
import type { AppGrantRecord } from '../grants/schema.ts';
import { refusals } from '../schema/refusals.ts';
import { probeProviderBinaryVersion } from './doctor.ts';
import { getHostProfileAuthStatus } from './profileAuth.ts';
import {
  canonicalProfilePath,
  effectiveMachineConfig,
  existingProfileDirectories,
  updateMachineConfigFile,
} from './profileConfig.ts';
import {
  type ProfileAgent,
  type ProfileCreateInput,
  ProfileCreateInputSchema,
  type ProfileCreateResult,
  ProfileCreateResultSchema,
  type ProfileDoctorResult,
  ProfileDoctorResultSchema,
  type ProfileEntry,
  type ProfileListInput,
  ProfileListInputSchema,
  type ProfileListResult,
  ProfileListResultSchema,
  type ProfileSelectorInput,
  ProfileSelectorInputSchema,
  type ProfileUpdateInput,
  ProfileUpdateInputSchema,
  type ProfileUpdateResult,
  ProfileUpdateResultSchema,
} from './schema.ts';

function assertGrantProfileAllowed(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  agent: ProfileAgent,
  profile: string,
): void {
  if (grant !== null && !profileAllowedForGrant(m, grant, agent, profile)) {
    throw refusals.errors.FORBIDDEN({
      message: `App grant does not allow profile ${agent}:${profile}`,
    });
  }
}

function claudeEntry(m: MachineConfig, profile: ClaudeProfileEntry): ProfileEntry {
  const { name, directory } = profile;
  const configFile = join(directory ?? HOME, '.claude.json');
  const email = profileAccount(configFile)?.label ?? null;
  return {
    agent: 'claude',
    name,
    source: directory === null ? 'default' : 'machine',
    storage: directory === null ? 'default' : 'file',
    directory,
    directoryExists:
      directory === null
        ? existsSync(join(HOME, '.claude')) || existsSync(configFile)
        : existsSync(directory),
    email,
    label: profileNames(m).label('claude', directory, email),
    ownLabel: profile.label !== null,
  };
}

function listAntigravityEntries(m: MachineConfig): ProfileEntry[] {
  const names = profileNames(m);
  return namedAntigravityProfiles(m).map((profile) => {
    const dataDir = antigravityProfileDataDir(m, profile);
    const email = antigravityProfileEmail(dataDir, {
      forceFileStorage: profile.storage === 'file',
    });
    return {
      agent: 'antigravity',
      name: profile.name,
      source: profile.source,
      storage: profile.storage,
      directory: dataDir,
      directoryExists: existsSync(dataDir),
      email,
      label: names.label('antigravity', profile.dataDir, email),
      ownLabel: false,
    };
  });
}

function listCodexEntries(m: MachineConfig): ProfileEntry[] {
  const dir = m.codexHome ?? join(HOME, '.codex');
  const email = readQuotaRecord('codex:default')?.label ?? null;
  return [
    {
      agent: 'codex',
      name: 'default',
      source: 'default',
      storage: 'default',
      directory: dir,
      directoryExists: existsSync(dir),
      email,
      label: profileNames(m).label('codex', null, email),
      ownLabel: false,
    },
  ];
}

export function listHostProfiles(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileListInput,
): ProfileListResult {
  const input = ProfileListInputSchema.parse(rawInput);
  const all: ProfileEntry[] = [];
  if (input.agent === undefined || input.agent === 'claude')
    all.push(...claudeProfileEntries(m).map((profile) => claudeEntry(m, profile)));
  if (input.agent === undefined || input.agent === 'codex')
    all.push(...listCodexEntries(m));
  if (input.agent === undefined || input.agent === 'antigravity')
    all.push(...listAntigravityEntries(m));
  const filtered =
    grant === null
      ? all
      : all.filter((entry) => profileAllowedForGrant(m, grant, entry.agent, entry.name));
  return ProfileListResultSchema.parse({ profiles: filtered });
}

export async function doctorHostProfile(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileSelectorInput,
  signal?: AbortSignal,
): Promise<ProfileDoctorResult> {
  const input = ProfileSelectorInputSchema.parse(rawInput);
  assertGrantProfileAllowed(m, grant, input.agent, input.profile);

  if (input.agent === 'antigravity') {
    let binding: ReturnType<typeof selectAntigravityProfile>;
    try {
      binding = selectAntigravityProfile(m, input.profile, { allowMissingDir: true });
    } catch {
      throw refusals.errors.NOT_FOUND({
        message: `Unknown Antigravity profile: ${input.profile}`,
      });
    }
    const launch = antigravityLaunchOptions(m, binding);
    const minVersion = launch.forceFileStorage
      ? ANTIGRAVITY_MULTIPROFILE_MIN_VERSION
      : ANTIGRAVITY_MIN_VERSION;
    const executable = antigravityBin(m) ?? null;
    let version: string | null = null;
    let error: string | null = null;
    if (executable === null) {
      error = 'Antigravity CLI (agy) is not configured on this host';
    } else {
      const probed = await readAntigravityVersion(executable);
      if (!probed.ok) {
        error = `version check failed for ${executable} (${probed.reason}): ${probed.detail}`;
      } else {
        version = probed.version;
        if (compareSemver(probed.version, minVersion) < 0) {
          error = `requires agy ${minVersion} or newer (found ${probed.version} at ${executable})`;
        }
      }
    }
    const auth = await getHostProfileAuthStatus(m, grant, input, signal);
    if (error === null && auth.loggedIn !== true) error = auth.error ?? 'not signed in';
    return ProfileDoctorResultSchema.parse({
      agent: 'antigravity',
      profile: input.profile,
      source: binding.source,
      storage: binding.storage,
      directory: launch.dataDir,
      directoryExists: existsSync(launch.dataDir),
      executable,
      version,
      minVersion,
      loggedIn: auth.loggedIn,
      authMethod: auth.authMethod,
      email: auth.email,
      ok: error === null && auth.loggedIn === true,
      error,
    });
  }

  if (input.agent === 'claude') {
    const found = findClaudeProfile(m, input.profile);
    if (!found) {
      throw refusals.errors.NOT_FOUND({
        message: `Unknown Claude profile: ${input.profile}`,
      });
    }
    const executable = m.claudeBin && existsSync(m.claudeBin) ? m.claudeBin : null;
    const versionProbe =
      executable === null
        ? { version: null, error: 'Claude CLI is not configured on this host' }
        : await probeProviderBinaryVersion('claude', executable, signal);
    const auth = await getHostProfileAuthStatus(m, grant, input, signal);
    const dirExists =
      found.directory === null
        ? existsSync(join(HOME, '.claude')) || existsSync(join(HOME, '.claude.json'))
        : existsSync(found.directory);
    const error =
      versionProbe.error ?? auth.error ?? (auth.loggedIn === false ? 'signed out' : null);
    return ProfileDoctorResultSchema.parse({
      agent: 'claude',
      profile: input.profile,
      source: found.directory === null ? 'default' : 'machine',
      storage: found.directory === null ? 'default' : 'file',
      directory: found.directory,
      directoryExists: dirExists,
      executable,
      version: versionProbe.version,
      minVersion: null,
      loggedIn: auth.loggedIn,
      authMethod: auth.authMethod,
      email: auth.email,
      ok: error === null && auth.loggedIn === true,
      error,
    });
  }

  if (input.profile !== 'default') {
    throw refusals.errors.NOT_FOUND({
      message: 'Codex supports only the default profile',
    });
  }
  const codexDir = m.codexHome ?? join(HOME, '.codex');
  const executable = m.codexBin && existsSync(m.codexBin) ? m.codexBin : null;
  const versionProbe =
    executable === null
      ? { version: null, error: 'Codex CLI is not configured on this host' }
      : await probeProviderBinaryVersion('codex', executable, signal);
  const auth = await getHostProfileAuthStatus(m, grant, input, signal);
  const error =
    versionProbe.error ?? auth.error ?? (auth.loggedIn === false ? 'signed out' : null);
  return ProfileDoctorResultSchema.parse({
    agent: 'codex',
    profile: 'default',
    source: 'default',
    storage: 'default',
    directory: codexDir,
    directoryExists: existsSync(codexDir),
    executable,
    version: versionProbe.version,
    minVersion: null,
    loggedIn: auth.loggedIn,
    authMethod: auth.authMethod,
    email: auth.email,
    ok: error === null && auth.loggedIn === true,
    error,
  });
}

export async function createHostProfile(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileCreateInput,
  signal?: AbortSignal,
): Promise<ProfileCreateResult> {
  const input = ProfileCreateInputSchema.parse(rawInput);
  assertGrantProfileAllowed(m, grant, input.agent, input.profile);
  if (input.profile === 'default') {
    throw refusals.errors.INVALID_INPUT({
      message: 'Cannot create the reserved default profile',
    });
  }
  const existingNames =
    input.agent === 'claude'
      ? new Set(claudeProfileEntries(m).map((p) => p.name))
      : new Set(namedAntigravityProfiles(m).map((p) => p.name));
  if (existingNames.has(input.profile)) {
    throw refusals.errors.PRECONDITION_FAILED({
      message: `Profile ${input.agent}:${input.profile} already exists`,
    });
  }

  const targetDir =
    input.directory !== undefined
      ? resolve(input.directory)
      : input.agent === 'claude'
        ? join(HOME, `.claude-${input.profile}`)
        : join(HOME, '.gemini', `antigravity-cli-${input.profile}`);

  // Refuse aliasing any existing or default profile directory (prevents an App Grant with a narrow
  // profile allowlist from registering an allowed profile name over another profile's credentials).
  const canonicalTarget = canonicalProfilePath(targetDir);
  const existingDirs = existingProfileDirectories(m);
  if (existingDirs.has(canonicalTarget)) {
    throw refusals.errors.FORBIDDEN({
      message:
        'Profile directory conflicts with an existing or default profile directory',
    });
  }
  if (grant !== null && input.directory !== undefined && !grant.profiles.includes('*')) {
    if (existsSync(targetDir)) {
      throw refusals.errors.FORBIDDEN({
        message: 'App grant cannot bind a new profile to a pre-existing directory',
      });
    }
  }

  const createdDirectory = !existsSync(targetDir);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const configFile = await updateMachineConfigFile(
    m,
    (draft) => {
      if (input.agent === 'claude') {
        const existing = isJsonObject(draft.claudeProfiles)
          ? { ...draft.claudeProfiles }
          : {};
        existing[input.profile] = targetDir;
        draft.claudeProfiles = existing;
      } else {
        const existing = isJsonObject(draft.antigravityProfiles)
          ? { ...draft.antigravityProfiles }
          : {};
        existing[input.profile] = { dataDir: targetDir };
        draft.antigravityProfiles = existing;
      }
    },
    signal,
  );

  const email =
    input.agent === 'claude'
      ? (profileAccount(join(targetDir, '.claude.json'))?.label ?? null)
      : (antigravityAuthoritativeFileAccount(targetDir, { forceFileStorage: true })
          ?.label ?? null);
  const label = profileNames(m).label(input.agent, targetDir, email);

  return ProfileCreateResultSchema.parse({
    profile: {
      agent: input.agent,
      name: input.profile,
      source: 'machine',
      storage: 'file',
      directory: targetDir,
      directoryExists: existsSync(targetDir),
      email,
      label,
      ownLabel: false,
    },
    createdDirectory,
    configFile,
  });
}

/**
 * Change what a Claude profile is called: its name, the label it is shown with, or both. Its
 * directory stays, so its sessions go on as they are and are called by the new name at once.
 */
export async function updateHostProfile(
  m: MachineConfig,
  rawInput: ProfileUpdateInput,
  signal?: AbortSignal,
): Promise<ProfileUpdateResult> {
  const input = ProfileUpdateInputSchema.parse(rawInput);
  let changed: ClaudeProfileEntry | undefined;
  const configFile = await updateMachineConfigFile(
    m,
    (draft) => {
      // Read under the lock: another writer may have changed the list since `m` was loaded.
      const profiles = ClaudeProfilesSchema.optional().safeParse(draft.claudeProfiles);
      if (!profiles.success)
        throw refusals.errors.CORRUPT_STATE({
          message: 'claudeProfiles in machine.json is invalid',
        });
      const entries = claudeProfileEntries({ claudeProfiles: profiles.data });
      const current = findClaudeProfile({ claudeProfiles: profiles.data }, input.profile);
      if (current === undefined)
        throw refusals.errors.NOT_FOUND({
          message: `Unknown Claude profile: ${input.profile}`,
        });
      const next: ClaudeProfileEntry = {
        ...current,
        name: input.name ?? current.name,
        label: input.label === undefined ? current.label : input.label,
      };
      if (next.name === STOCK_PROFILE && next.directory !== null)
        throw refusals.errors.INVALID_INPUT({
          message: `The name ${STOCK_PROFILE} belongs to the login Claude uses by itself`,
        });
      if (
        entries.some(
          ({ name, directory }) => name === next.name && directory !== next.directory,
        )
      )
        throw refusals.errors.PRECONDITION_FAILED({
          message: `Profile claude:${next.name} already exists`,
        });
      changed = next;
      draft.claudeProfiles = claudeProfilesOf(
        entries.map((entry) => (entry.directory === next.directory ? next : entry)),
      );
    },
    signal,
  );
  if (changed === undefined) throw new Error('The profile was not updated');
  return ProfileUpdateResultSchema.parse({
    profile: claudeEntry(effectiveMachineConfig(m), changed),
    configFile,
  });
}
