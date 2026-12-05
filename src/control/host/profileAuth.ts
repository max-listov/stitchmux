import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityCanProbeUsage } from '../../agent/antigravity/account.ts';
import {
  antigravityLaunchOptions,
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
import { profileAuthStatus } from '../../quota/probe.ts';
import { readQuotaRecord } from '../../quota/store.ts';
import { antigravityProfileEmail } from '../../quota/view.ts';
import type { MachineConfig } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { run } from '../../util/spawn.ts';
import { compareSemver } from '../../util/version.ts';
import { profileAllowedForGrant } from '../grants/policy.ts';
import type { AppGrantRecord } from '../grants/schema.ts';
import { refusals } from '../schema/refusals.ts';
import {
  type BrowserAuthLaunchResult,
  canOpenDesktopBrowser,
  launchNonBlockingBrowserAuth,
} from './authProcess.ts';
import {
  type ProfileAgent,
  type ProfileAuthStartInput,
  ProfileAuthStartInputSchema,
  type ProfileAuthStartResult,
  ProfileAuthStartResultSchema,
  type ProfileAuthStatusResult,
  ProfileAuthStatusResultSchema,
  type ProfileSelectorInput,
  ProfileSelectorInputSchema,
} from './schema.ts';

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

async function codexAuthStatus(
  m: MachineConfig,
  codexDir: string,
  signal?: AbortSignal,
): Promise<{ loggedIn: boolean | null; authMethod: string | null; error: string | null }> {
  if (!m.codexBin || !existsSync(m.codexBin)) {
    return { loggedIn: null, authMethod: null, error: 'Codex CLI is not configured on this host' };
  }
  if (!existsSync(codexDir)) {
    return { loggedIn: false, authMethod: null, error: null };
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.CODEX_HOME = codexDir;
  const res = await run([m.codexBin, 'login', 'status'], {
    env,
    timeoutMs: 5_000,
    signal,
  });
  if (res.timedOut) {
    return { loggedIn: null, authMethod: null, error: 'codex login status timed out' };
  }
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.code === 0) {
    const method = /api\s*key/i.test(combined) ? 'apiKey' : 'chatgpt';
    return { loggedIn: true, authMethod: method, error: null };
  }
  if (/not logged in/i.test(combined)) {
    return { loggedIn: false, authMethod: null, error: null };
  }
  return {
    loggedIn: null,
    authMethod: null,
    error: combined.slice(0, 160) || `codex login status exited ${res.code}`,
  };
}

export async function getHostProfileAuthStatus(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileSelectorInput,
  signal?: AbortSignal,
): Promise<ProfileAuthStatusResult> {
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
    const gate = await antigravityCanProbeUsage(launch.dataDir, {
      forceFileStorage: launch.forceFileStorage,
    });
    const email = antigravityProfileEmail(launch.dataDir, {
      forceFileStorage: launch.forceFileStorage,
      authSource: gate.ok ? gate.source : null,
      allowQuotaFallback: gate.ok && gate.source === 'keychain',
    });
    return ProfileAuthStatusResultSchema.parse({
      agent: 'antigravity',
      profile: input.profile,
      directory: launch.dataDir,
      loggedIn: gate.ok,
      authMethod: gate.ok ? (launch.forceFileStorage ? 'file-oauth' : 'default') : null,
      email,
      subscription: null,
      error: gate.ok ? null : gate.reason,
    });
  }

  if (input.agent === 'claude') {
    const found = namedClaudeProfiles(m).find((p) => p.name === input.profile);
    if (!found) {
      throw refusals.errors.NOT_FOUND({ message: `Unknown Claude profile: ${input.profile}` });
    }
    const configFile =
      found.configDir === null ? join(HOME, '.claude.json') : join(found.configDir, '.claude.json');
    const fileEmail = profileAccount(configFile)?.label ?? null;
    if (!m.claudeBin || !existsSync(m.claudeBin)) {
      return ProfileAuthStatusResultSchema.parse({
        agent: 'claude',
        profile: input.profile,
        directory: found.configDir,
        loggedIn: null,
        authMethod: null,
        email: fileEmail,
        subscription: null,
        error: 'Claude CLI is not configured on this host',
      });
    }
    const result = await profileAuthStatus(m, found.configDir);
    if (!result.ok) {
      return ProfileAuthStatusResultSchema.parse({
        agent: 'claude',
        profile: input.profile,
        directory: found.configDir,
        loggedIn: null,
        authMethod: null,
        email: fileEmail,
        subscription: null,
        error: result.error,
      });
    }
    return ProfileAuthStatusResultSchema.parse({
      agent: 'claude',
      profile: input.profile,
      directory: found.configDir,
      loggedIn: result.status.loggedIn,
      authMethod: result.status.authMethod ?? null,
      email: result.status.email ?? fileEmail,
      subscription: result.status.subscriptionType ?? null,
      error: null,
    });
  }

  if (input.profile !== 'default') {
    throw refusals.errors.NOT_FOUND({ message: 'Codex supports only the default profile' });
  }
  const codexDir = m.codexHome ?? join(HOME, '.codex');
  const status = await codexAuthStatus(m, codexDir, signal);
  return ProfileAuthStatusResultSchema.parse({
    agent: 'codex',
    profile: 'default',
    directory: codexDir,
    loggedIn: status.loggedIn,
    authMethod: status.authMethod,
    email: readQuotaRecord('codex:default')?.label ?? null,
    subscription: null,
    error: status.error,
  });
}

const unsupportedAuth = (
  agent: ProfileAgent,
  profile: string,
  reason: string,
): ProfileAuthStartResult =>
  ProfileAuthStartResultSchema.parse({ outcome: 'unsupported', agent, profile, reason });

const externalAuthRequired = (
  agent: ProfileAgent,
  profile: string,
  command: string[],
  env: Record<string, string>,
  reason: string,
  verificationUrl: string | null = null,
): ProfileAuthStartResult =>
  ProfileAuthStartResultSchema.parse({
    outcome: 'external-command-required',
    agent,
    profile,
    command,
    env,
    verificationUrl,
    reason,
  });

function formatBrowserLaunchResult(
  agent: 'claude' | 'codex',
  profile: string,
  command: string[],
  env: Record<string, string>,
  launched: BrowserAuthLaunchResult,
  browserDetail: string,
): ProfileAuthStartResult {
  if (launched.kind === 'browser-opened') {
    return ProfileAuthStartResultSchema.parse({
      outcome: 'browser-opened',
      agent,
      profile,
      verificationUrl: launched.verificationUrl,
      command,
      detail: browserDetail,
    });
  }
  if (launched.kind === 'device-code') {
    return ProfileAuthStartResultSchema.parse({
      outcome: 'device-code',
      agent,
      profile,
      verificationUrl: launched.verificationUrl,
      userCode: launched.userCode,
      detail: 'Enter the device code at the verification URL to complete sign-in',
    });
  }
  return externalAuthRequired(
    agent,
    profile,
    command,
    env,
    launched.reason,
    launched.verificationUrl,
  );
}

/**
 * Non-hanging programmatic auth initiation (`profile.authStart`).
 * Returns an honest discriminated outcome grounded in each CLI's `stdin: 'ignore'` behavior.
 */
export async function startHostProfileAuth(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileAuthStartInput,
  signal?: AbortSignal,
): Promise<ProfileAuthStartResult> {
  const input = ProfileAuthStartInputSchema.parse(rawInput);
  assertGrantProfileAllowed(grant, input.agent, input.profile);

  if (input.agent === 'codex' && input.profile !== 'default') {
    return unsupportedAuth(
      'codex',
      input.profile,
      'Named profiles are not supported for Codex; only the default profile is available',
    );
  }

  const current = await getHostProfileAuthStatus(
    m,
    grant,
    { agent: input.agent, profile: input.profile },
    signal,
  );
  if (current.loggedIn === true) {
    return ProfileAuthStartResultSchema.parse({
      outcome: 'already-authenticated',
      agent: input.agent,
      profile: input.profile,
      email: current.email,
      authMethod: current.authMethod,
    });
  }

  if (input.agent === 'antigravity') {
    const binding = selectAntigravityProfile(m, input.profile, {
      allowMissingDir: true,
      createDir: true,
    });
    const launch = antigravityLaunchOptions(m, binding);
    const minVersion = launch.forceFileStorage
      ? ANTIGRAVITY_MULTIPROFILE_MIN_VERSION
      : ANTIGRAVITY_MIN_VERSION;
    const executable = antigravityBin(m);
    if (executable === undefined) {
      return unsupportedAuth(
        'antigravity',
        input.profile,
        'Antigravity CLI (agy) is not configured on this host',
      );
    }
    const probed = await readAntigravityVersion(executable);
    if (!probed.ok || compareSemver(probed.version, minVersion) < 0) {
      return unsupportedAuth(
        'antigravity',
        input.profile,
        probed.ok
          ? `Antigravity login requires agy ${minVersion} or newer (found ${probed.version})`
          : `Antigravity version probe failed: ${probed.detail}`,
      );
    }
    return externalAuthRequired(
      'antigravity',
      input.profile,
      [executable, 'acp', ...launch.dirFlags, '--login'],
      launch.extraEnv,
      'Antigravity CLI login reads the OAuth authorization code from an interactive terminal and exits immediately when stdin is closed',
    );
  }

  if (input.agent === 'claude') {
    const found = namedClaudeProfiles(m).find((p) => p.name === input.profile);
    if (!found) {
      throw refusals.errors.NOT_FOUND({ message: `Unknown Claude profile: ${input.profile}` });
    }
    if (!m.claudeBin || !existsSync(m.claudeBin)) {
      return unsupportedAuth(
        'claude',
        input.profile,
        'Claude CLI binary is not configured or missing on this host',
      );
    }
    if (found.configDir !== null && !existsSync(found.configDir)) {
      mkdirSync(found.configDir, { recursive: true, mode: 0o700 });
    }
    const command = [m.claudeBin, 'auth', 'login'];
    const env: Record<string, string> =
      found.configDir === null ? {} : { CLAUDE_CONFIG_DIR: found.configDir };
    if (!input.openBrowser || !canOpenDesktopBrowser()) {
      return externalAuthRequired(
        'claude',
        input.profile,
        command,
        env,
        'Run claude auth login in a browser-capable session to complete OAuth sign-in',
      );
    }
    const launched = await launchNonBlockingBrowserAuth(`claude:${input.profile}`, command, env);
    return formatBrowserLaunchResult(
      'claude',
      input.profile,
      command,
      env,
      launched,
      'Claude browser login started; complete sign-in in your browser',
    );
  }

  if (!m.codexBin || !existsSync(m.codexBin)) {
    return unsupportedAuth(
      'codex',
      'default',
      'Codex CLI binary is not configured or missing on this host',
    );
  }
  const codexDir = m.codexHome ?? join(HOME, '.codex');
  mkdirSync(codexDir, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = { CODEX_HOME: codexDir };
  if (!input.openBrowser || !canOpenDesktopBrowser()) {
    return externalAuthRequired(
      'codex',
      'default',
      [m.codexBin, 'login', '--device-auth'],
      env,
      'Run codex login --device-auth in an interactive terminal on headless hosts',
    );
  }
  const command = [m.codexBin, 'login'];
  const launched = await launchNonBlockingBrowserAuth('codex:default', command, env);
  return formatBrowserLaunchResult(
    'codex',
    'default',
    command,
    env,
    launched,
    'Codex browser login started on local callback server; complete sign-in in your browser',
  );
}
