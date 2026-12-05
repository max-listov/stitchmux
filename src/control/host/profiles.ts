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
import { namedClaudeProfiles } from '../../agent/claude/namedProfiles.ts';
import { readQuotaRecord } from '../../quota/store.ts';
import { antigravityProfileEmail } from '../../quota/view.ts';
import type { MachineConfig } from '../../types.ts';
import { HOME } from '../../util/home.ts';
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
  setHostProviderBin,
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
} from './schema.ts';

export { effectiveMachineConfig, setHostProviderBin };

function assertGrantProfileAllowed(
  grant: AppGrantRecord | null,
  agent: ProfileAgent,
  profile: string,
): void {
  if (grant !== null && !profileAllowedForGrant(grant, agent, profile)) {
    throw refusals.errors.FORBIDDEN({
      message: `App grant does not allow profile ${agent}:${profile}`,
    });
  }
}

function listClaudeEntries(m: MachineConfig): ProfileEntry[] {
  return namedClaudeProfiles(m).map((profile) => {
    const configFile =
      profile.configDir === null
        ? join(HOME, '.claude.json')
        : join(profile.configDir, '.claude.json');
    const dirExists =
      profile.configDir === null
        ? existsSync(join(HOME, '.claude')) || existsSync(configFile)
        : existsSync(profile.configDir);
    return {
      agent: 'claude',
      name: profile.name,
      source: profile.source,
      storage: profile.source === 'default' ? 'default' : 'file',
      directory: profile.configDir,
      directoryExists: dirExists,
      email: profileAccount(configFile)?.label ?? null,
    };
  });
}

function listAntigravityEntries(m: MachineConfig): ProfileEntry[] {
  return namedAntigravityProfiles(m).map((profile) => {
    const dataDir = antigravityProfileDataDir(m, profile);
    return {
      agent: 'antigravity',
      name: profile.name,
      source: profile.source,
      storage: profile.storage,
      directory: dataDir,
      directoryExists: existsSync(dataDir),
      email: antigravityProfileEmail(dataDir, {
        forceFileStorage: profile.storage === 'file',
      }),
    };
  });
}

function listCodexEntries(m: MachineConfig): ProfileEntry[] {
  const dir = m.codexHome ?? join(HOME, '.codex');
  return [
    {
      agent: 'codex',
      name: 'default',
      source: 'default',
      storage: 'default',
      directory: dir,
      directoryExists: existsSync(dir),
      email: readQuotaRecord('codex:default')?.label ?? null,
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
  if (input.agent === undefined || input.agent === 'claude') all.push(...listClaudeEntries(m));
  if (input.agent === undefined || input.agent === 'codex') all.push(...listCodexEntries(m));
  if (input.agent === undefined || input.agent === 'antigravity')
    all.push(...listAntigravityEntries(m));
  const filtered =
    grant === null
      ? all
      : all.filter((entry) => profileAllowedForGrant(grant, entry.agent, entry.name));
  return ProfileListResultSchema.parse({ profiles: filtered });
}

export async function doctorHostProfile(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileSelectorInput,
  signal?: AbortSignal,
): Promise<ProfileDoctorResult> {
  const input = ProfileSelectorInputSchema.parse(rawInput);
  assertGrantProfileAllowed(grant, input.agent, input.profile);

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
    const found = namedClaudeProfiles(m).find((p) => p.name === input.profile);
    if (!found) {
      throw refusals.errors.NOT_FOUND({ message: `Unknown Claude profile: ${input.profile}` });
    }
    const executable = m.claudeBin && existsSync(m.claudeBin) ? m.claudeBin : null;
    const versionProbe =
      executable === null
        ? { version: null, error: 'Claude CLI is not configured on this host' }
        : await probeProviderBinaryVersion('claude', executable, signal);
    const auth = await getHostProfileAuthStatus(m, grant, input, signal);
    const dirExists =
      found.configDir === null
        ? existsSync(join(HOME, '.claude')) || existsSync(join(HOME, '.claude.json'))
        : existsSync(found.configDir);
    const error =
      versionProbe.error ?? auth.error ?? (auth.loggedIn === false ? 'signed out' : null);
    return ProfileDoctorResultSchema.parse({
      agent: 'claude',
      profile: input.profile,
      source: found.source,
      storage: found.source === 'default' ? 'default' : 'file',
      directory: found.configDir,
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
    throw refusals.errors.NOT_FOUND({ message: 'Codex supports only the default profile' });
  }
  const codexDir = m.codexHome ?? join(HOME, '.codex');
  const executable = m.codexBin && existsSync(m.codexBin) ? m.codexBin : null;
  const versionProbe =
    executable === null
      ? { version: null, error: 'Codex CLI is not configured on this host' }
      : await probeProviderBinaryVersion('codex', executable, signal);
  const auth = await getHostProfileAuthStatus(m, grant, input, signal);
  const error = versionProbe.error ?? auth.error ?? (auth.loggedIn === false ? 'signed out' : null);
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
  assertGrantProfileAllowed(grant, input.agent, input.profile);
  if (input.profile === 'default') {
    throw refusals.errors.INVALID_INPUT({ message: 'Cannot create the reserved default profile' });
  }
  const existingNames =
    input.agent === 'claude'
      ? new Set(namedClaudeProfiles(m).map((p) => p.name))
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
      message: 'Profile directory conflicts with an existing or default profile directory',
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
        const existing =
          typeof draft.claudeProfiles === 'object' &&
          draft.claudeProfiles !== null &&
          !Array.isArray(draft.claudeProfiles)
            ? { ...(draft.claudeProfiles as Record<string, string>) }
            : {};
        existing[input.profile] = targetDir;
        draft.claudeProfiles = existing;
      } else {
        const existing =
          typeof draft.antigravityProfiles === 'object' &&
          draft.antigravityProfiles !== null &&
          !Array.isArray(draft.antigravityProfiles)
            ? { ...(draft.antigravityProfiles as Record<string, { dataDir: string }>) }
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
      : (antigravityAuthoritativeFileAccount(targetDir, { forceFileStorage: true })?.label ?? null);

  return ProfileCreateResultSchema.parse({
    profile: {
      agent: input.agent,
      name: input.profile,
      source: 'machine',
      storage: 'file',
      directory: targetDir,
      directoryExists: existsSync(targetDir),
      email,
    },
    createdDirectory,
    configFile,
  });
}
