import { resolve } from 'node:path';
import { antigravityCanProbeUsage } from '../agent/antigravity/account.ts';
import {
  antigravityLaunchOptions,
  selectAntigravityProfile,
} from '../agent/antigravity/namedProfiles.ts';
import {
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_MULTIPROFILE_MIN_VERSION,
  antigravityBin,
  preflightAntigravity,
  readAntigravityVersion,
} from '../agent/antigravity/preflight.ts';
import { selectClaudeProfile } from '../agent/claude/namedProfiles.ts';
import { loadMachineConfig } from '../config/machine.ts';
import {
  createHostProfile,
  listHostProfiles,
  updateHostProfile,
} from '../control/host/profiles.ts';
import type { ProfileEntry } from '../control/host/schema.ts';
import { processEnv } from '../env.ts';
import { profileAuthStatus } from '../quota/probeClaude.ts';
import { childEnv } from '../quota/probeEnv.ts';
import { antigravityProfileEmail } from '../quota/view.ts';
import type { MachineConfig } from '../types.ts';
import { printLine } from '../util/stdout.ts';
import { tableLines } from '../util/table.ts';
import { compareSemver } from '../util/version.ts';
import { parseFlags } from './flags.ts';

function profileLines(profiles: readonly ProfileEntry[]): string[] {
  return tableLines(
    ['PROFILE', 'LABEL', 'ACCOUNT', 'DIRECTORY'],
    profiles.map((p) => [
      p.name,
      p.label ?? '-',
      p.email ?? '(signed out)',
      p.directory ?? '(its own)',
    ]),
  );
}

/** What was made or changed: the profile itself for a program, its line for a person. */
async function printProfile(profile: ProfileEntry, json: boolean): Promise<number> {
  if (json) await printLine(JSON.stringify(profile));
  else for (const line of profileLines([profile])) console.log(line);
  return 0;
}

async function cmdAntigravityProfiles(
  m: MachineConfig,
  action: string | undefined,
  name: string | undefined,
  json: boolean,
): Promise<number> {
  if (action === 'login' && name !== undefined) {
    const profile = selectAntigravityProfile(m, name, {
      allowMissingDir: true,
      createDir: true,
    });
    const launch = antigravityLaunchOptions(m, profile);
    const minVersion = launch.forceFileStorage
      ? ANTIGRAVITY_MULTIPROFILE_MIN_VERSION
      : ANTIGRAVITY_MIN_VERSION;
    const executable = await preflightAntigravity(m, [], {
      minVersion,
      dataDir: launch.dataDir,
      skipAuthCheck: true,
    });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(processEnv)) {
      if (value !== undefined) env[key] = value;
    }
    if (launch.forceFileStorage) env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
    else delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    const proc = Bun.spawn([executable, 'acp', ...launch.dirFlags, '--login'], {
      env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    return await proc.exited;
  }

  if (action !== 'doctor' || name === undefined)
    throw new Error(
      'Use profiles list, add, doctor or login with --agent antigravity --profile NAME; update is for Claude profiles',
    );

  const profile = selectAntigravityProfile(m, name, { allowMissingDir: true });
  const launch = antigravityLaunchOptions(m, profile);
  const minVersion = launch.forceFileStorage
    ? ANTIGRAVITY_MULTIPROFILE_MIN_VERSION
    : ANTIGRAVITY_MIN_VERSION;
  const executable = antigravityBin(m) ?? null;
  let version: string | null = null;
  let error: string | null = null;
  if (executable === null) {
    error = 'Antigravity CLI (agy) is not configured on this host';
  } else {
    const probe = await readAntigravityVersion(executable);
    if (!probe.ok) {
      error = `version check failed for ${executable} (${probe.reason}): ${probe.detail}`;
    } else {
      version = probe.version;
      if (compareSemver(probe.version, minVersion) < 0) {
        error = `requires agy ${minVersion} or newer (found ${probe.version} at ${executable})`;
      }
    }
  }
  const gate = await antigravityCanProbeUsage(launch.dataDir, {
    forceFileStorage: launch.forceFileStorage,
  });
  const loggedIn = gate.ok;
  if (error === null && !gate.ok) error = gate.reason;
  const email = antigravityProfileEmail(launch.dataDir, {
    forceFileStorage: launch.forceFileStorage,
    authSource: gate.ok ? gate.source : null,
    allowQuotaFallback: gate.ok && gate.source === 'keychain',
  });
  const ok = error === null && loggedIn;
  if (json) {
    await printLine(
      JSON.stringify({
        agent: 'antigravity',
        name,
        source: profile.source,
        storage: profile.storage,
        dataDir: launch.dataDir,
        executable,
        version,
        minVersion,
        loggedIn,
        email,
        error,
      }),
    );
  } else {
    const who =
      email ?? (profile.storage === 'default' ? 'keychain/default' : 'signed in');
    console.log(
      `${name}: ${error ?? `signed in (${who}, agy ${version ?? '?'} at ${executable ?? '?'})`}`,
    );
  }
  return ok ? 0 : 1;
}

export async function cmdProfiles(args: string[]): Promise<number> {
  const flags = parseFlags('profiles', args, [1, 1]);
  const agent = flags.str('agent') ?? 'claude';
  const m = loadMachineConfig();
  const action = flags.positionals[0];
  const name = flags.str('profile');
  const json = flags.bool('json');

  if (agent !== 'claude' && agent !== 'antigravity')
    throw new Error('Named profiles are available for Claude and Antigravity only');
  if (action === 'list' && name === undefined) {
    const { profiles } = listHostProfiles(m, null, { agent });
    if (json) await printLine(JSON.stringify(profiles));
    else for (const line of profileLines(profiles)) console.log(line);
    return 0;
  }
  if (action === 'add' && name !== undefined) {
    const directory = flags.str('directory');
    const { profile } = await createHostProfile(m, null, {
      agent,
      profile: name,
      ...(directory === undefined ? {} : { directory: resolve(directory) }),
    });
    return await printProfile(profile, json);
  }
  if (agent === 'antigravity') return await cmdAntigravityProfiles(m, action, name, json);
  if (action === 'update' && name !== undefined) {
    const [next, label] = [
      flags.str('name'),
      flags.bool('no-label') ? null : flags.str('label'),
    ];
    const { profile } = await updateHostProfile(m, {
      profile: name,
      ...(next === undefined ? {} : { name: next }),
      ...(label === undefined ? {} : { label }),
    });
    return await printProfile(profile, json);
  }
  if (action === 'login' && name !== undefined) return await claudeLogin(m, name);
  if (action !== 'doctor' || name === undefined)
    throw new Error(
      'Use profiles list, or add, update, doctor or login with --profile NAME',
    );
  const profile = selectClaudeProfile(m, 'claude', name);
  const result = await profileAuthStatus(m, profile.configDir);
  const loggedIn = result.ok ? result.status.loggedIn : null;
  const authMethod = result.ok ? (result.status.authMethod ?? null) : null;
  const loginExpiresAt = result.ok ? (result.status.loginExpiresAt ?? null) : null;
  const error = result.ok ? null : result.error;
  if (json)
    await printLine(
      JSON.stringify({
        name,
        source: profile.source,
        loggedIn,
        authMethod,
        loginExpiresAt,
        error,
      }),
    );
  else
    console.log(
      `${name}: ${error ?? (loggedIn ? `signed in (${authMethod ?? 'unknown method'})${loginExpiresAt === null ? '' : `, login ends ${loginExpiresAt}`}` : 'signed out')}`,
    );
  return loggedIn === true ? 0 : 1;
}

/**
 * Sign a Claude profile in with the vendor's own `claude auth login`, run as that profile: the
 * program asks in this terminal and stores the login where the profile's sessions read it. The
 * environment is the probe's — no token, key or other profile of the caller's leaks into the
 * sign-in. The daemon notices the new login on its next pass and restarts the sessions that were
 * still running on the one that ended.
 */
async function claudeLogin(m: MachineConfig, name: string): Promise<number> {
  if (!m.claudeBin) throw new Error('claude binary is not configured on this machine');
  const profile = selectClaudeProfile(m, 'claude', name);
  const env = childEnv({
    provider: 'claude',
    key: profile.configDir ?? 'default',
    home: profile.configDir,
    envFile: null,
  });
  const proc = Bun.spawn([m.claudeBin, 'auth', 'login'], {
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await proc.exited;
  if (code !== 0) return code;
  const after = await profileAuthStatus(m, profile.configDir);
  if (!after.ok || !after.status.loggedIn) {
    console.error(`${name}: still not signed in${after.ok ? '' : ` (${after.error})`}`);
    return 1;
  }
  const ends = after.status.loginExpiresAt;
  console.log(
    `${name}: signed in as ${after.status.email ?? 'an unnamed account'}${ends ? `, login ends ${ends}` : ''} — the daemon restarts this profile's stopped sessions within a minute`,
  );
  return 0;
}
