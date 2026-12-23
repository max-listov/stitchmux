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
import { findClaudeProfile } from '../../agent/claude/namedProfiles.ts';
import { processEnv } from '../../env.ts';
import { profileAuthStatus } from '../../quota/probeClaude.ts';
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
  respondAntigravityCodeAuth,
  startAntigravityCodeAuth,
} from './antigravityAuthFlow.ts';
import { logoutAntigravityProfile } from './antigravityLogoutRpc.ts';
import {
  type BrowserAuthLaunchResult,
  canOpenDesktopBrowser,
  launchNonBlockingBrowserAuth,
} from './authProcess.ts';
import {
  type ProfileAgent,
  type ProfileAuthLogoutInput,
  ProfileAuthLogoutInputSchema,
  type ProfileAuthLogoutResult,
  ProfileAuthLogoutResultSchema,
  type ProfileAuthRespondInput,
  ProfileAuthRespondInputSchema,
  type ProfileAuthRespondResult,
  ProfileAuthRespondResultSchema,
  type ProfileAuthStartInput,
  ProfileAuthStartInputSchema,
  type ProfileAuthStartResult,
  ProfileAuthStartResultSchema,
  type ProfileAuthStatusResult,
  ProfileAuthStatusResultSchema,
  type ProfileSelectorInput,
  ProfileSelectorInputSchema,
} from './schema.ts';

function resolveAntigravityBinding(
  m: MachineConfig,
  profile: string,
  createDir = false,
): ReturnType<typeof selectAntigravityProfile> {
  try {
    return selectAntigravityProfile(m, profile, { allowMissingDir: true, createDir });
  } catch {
    throw refusals.errors.NOT_FOUND({
      message: `Unknown Antigravity profile: ${profile}`,
    });
  }
}

async function resolveAntigravityCli(
  m: MachineConfig,
  forceFileStorage: boolean,
  action: 'login' | 'logout',
): Promise<{ ok: true; executable: string } | { ok: false; reason: string }> {
  const executable = antigravityBin(m);
  if (executable === undefined) {
    return { ok: false, reason: 'Antigravity CLI (agy) is not configured on this host' };
  }
  const minVersion = forceFileStorage
    ? ANTIGRAVITY_MULTIPROFILE_MIN_VERSION
    : ANTIGRAVITY_MIN_VERSION;
  const probed = await readAntigravityVersion(executable);
  if (!probed.ok || compareSemver(probed.version, minVersion) < 0) {
    return {
      ok: false,
      reason: probed.ok
        ? `Antigravity ${action} requires agy ${minVersion} or newer (found ${probed.version})`
        : `Antigravity version probe failed: ${probed.detail}`,
    };
  }
  return { ok: true, executable };
}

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

async function codexAuthStatus(
  m: MachineConfig,
  codexDir: string,
  signal?: AbortSignal,
): Promise<{
  loggedIn: boolean | null;
  authMethod: string | null;
  error: string | null;
}> {
  if (!m.codexBin || !existsSync(m.codexBin)) {
    return {
      loggedIn: null,
      authMethod: null,
      error: 'Codex CLI is not configured on this host',
    };
  }
  if (!existsSync(codexDir)) {
    return { loggedIn: false, authMethod: null, error: null };
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(processEnv)) {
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
  assertGrantProfileAllowed(m, grant, input.agent, input.profile);

  if (input.agent === 'antigravity') {
    const binding = resolveAntigravityBinding(m, input.profile);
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
    const found = findClaudeProfile(m, input.profile);
    if (!found) {
      throw refusals.errors.NOT_FOUND({
        message: `Unknown Claude profile: ${input.profile}`,
      });
    }
    const configFile =
      found.directory === null
        ? join(HOME, '.claude.json')
        : join(found.directory, '.claude.json');
    const fileEmail = profileAccount(configFile)?.label ?? null;
    if (!m.claudeBin || !existsSync(m.claudeBin)) {
      return ProfileAuthStatusResultSchema.parse({
        agent: 'claude',
        profile: input.profile,
        directory: found.directory,
        loggedIn: null,
        authMethod: null,
        email: fileEmail,
        subscription: null,
        error: 'Claude CLI is not configured on this host',
      });
    }
    const result = await profileAuthStatus(m, found.directory);
    if (!result.ok) {
      return ProfileAuthStatusResultSchema.parse({
        agent: 'claude',
        profile: input.profile,
        directory: found.directory,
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
      directory: found.directory,
      loggedIn: result.status.loggedIn,
      authMethod: result.status.authMethod ?? null,
      email: result.status.email ?? fileEmail,
      subscription: result.status.subscriptionType ?? null,
      error: null,
    });
  }

  if (input.profile !== 'default') {
    throw refusals.errors.NOT_FOUND({
      message: 'Codex supports only the default profile',
    });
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
  assertGrantProfileAllowed(m, grant, input.agent, input.profile);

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
    const binding = resolveAntigravityBinding(m, input.profile, true);
    const launch = antigravityLaunchOptions(m, binding);
    const cli = await resolveAntigravityCli(m, launch.forceFileStorage, 'login');
    if (!cli.ok) return unsupportedAuth('antigravity', input.profile, cli.reason);
    const started = await startAntigravityCodeAuth({
      executable: cli.executable,
      dirFlags: launch.dirFlags,
      forceFileStorage: launch.forceFileStorage,
      profile: input.profile,
      principalKey: grant?.grantId ?? 'owner',
      signal,
    });
    if (!started.ok) {
      throw refusals.errors.UNAVAILABLE({ message: started.reason });
    }
    return ProfileAuthStartResultSchema.parse({
      outcome: 'code-entry',
      agent: 'antigravity',
      profile: input.profile,
      flowId: started.flowId,
      authorizationUrl: started.authorizationUrl,
      expiresAt: started.expiresAt,
      detail:
        'Open the Google authorization URL, then submit the resulting code or callback URL via profile.authRespond',
    });
  }

  if (input.agent === 'claude') {
    const found = findClaudeProfile(m, input.profile);
    if (!found) {
      throw refusals.errors.NOT_FOUND({
        message: `Unknown Claude profile: ${input.profile}`,
      });
    }
    if (!m.claudeBin || !existsSync(m.claudeBin)) {
      return unsupportedAuth(
        'claude',
        input.profile,
        'Claude CLI binary is not configured or missing on this host',
      );
    }
    if (found.directory !== null && !existsSync(found.directory)) {
      mkdirSync(found.directory, { recursive: true, mode: 0o700 });
    }
    const command = [m.claudeBin, 'auth', 'login'];
    const env: Record<string, string> =
      found.directory === null ? {} : { CLAUDE_CONFIG_DIR: found.directory };
    if (!input.openBrowser || !canOpenDesktopBrowser()) {
      return externalAuthRequired(
        'claude',
        input.profile,
        command,
        env,
        'Run claude auth login in a browser-capable session to complete OAuth sign-in',
      );
    }
    const launched = await launchNonBlockingBrowserAuth(
      `claude:${input.profile}`,
      command,
      env,
    );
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

/**
 * Complete a pending code-entry OAuth flow (`profile.authRespond`) by submitting the authorization
 * code or callback URL to the tracked login subprocess owned by the caller principal.
 */
export async function respondHostProfileAuth(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileAuthRespondInput,
  signal?: AbortSignal,
): Promise<ProfileAuthRespondResult> {
  const input = ProfileAuthRespondInputSchema.parse(rawInput);
  assertGrantProfileAllowed(m, grant, input.agent, input.profile);

  if (input.agent !== 'antigravity') {
    throw refusals.errors.INVALID_INPUT({
      message: `Agent ${input.agent} does not support code-entry authentication responses`,
    });
  }

  const binding = resolveAntigravityBinding(m, input.profile);
  const launch = antigravityLaunchOptions(m, binding);

  const response = await respondAntigravityCodeAuth({
    flowId: input.flowId,
    profile: input.profile,
    principalKey: grant?.grantId ?? 'owner',
    codeOrUrl: input.codeOrUrl,
    signal,
  });
  if (response.kind === 'not-found')
    throw refusals.errors.NOT_FOUND({ message: response.reason });
  if (response.kind === 'invalid-input') {
    throw refusals.errors.INVALID_INPUT({ message: response.reason });
  }
  if (response.kind === 'failed') {
    return ProfileAuthRespondResultSchema.parse({
      outcome: 'failed',
      agent: 'antigravity',
      profile: input.profile,
      reason: response.reason,
    });
  }

  const status = await getHostProfileAuthStatus(
    m,
    grant,
    { agent: 'antigravity', profile: input.profile },
    signal,
  );
  if (status.loggedIn !== true) {
    return ProfileAuthRespondResultSchema.parse({
      outcome: 'failed',
      agent: 'antigravity',
      profile: input.profile,
      reason: status.error
        ? `Antigravity login exited without persisting credentials (${status.error})`
        : 'Antigravity login exited without persisting credentials; start sign-in again',
    });
  }
  return ProfileAuthRespondResultSchema.parse({
    outcome: 'authenticated',
    agent: 'antigravity',
    profile: input.profile,
    email: status.email,
    authMethod: status.authMethod ?? (launch.forceFileStorage ? 'file-oauth' : 'default'),
    detail: 'Antigravity sign-in completed',
  });
}

/**
 * Sign out a provider profile (`profile.authLogout`). For Antigravity, refuses with
 * `PRECONDITION_FAILED` if live sessions are running on that profile and otherwise performs an
 * ACP `initialize` → `logout` handshake.
 */
export async function logoutHostProfileAuth(
  m: MachineConfig,
  grant: AppGrantRecord | null,
  rawInput: ProfileAuthLogoutInput,
  signal?: AbortSignal,
): Promise<ProfileAuthLogoutResult> {
  const input = ProfileAuthLogoutInputSchema.parse(rawInput);
  assertGrantProfileAllowed(m, grant, input.agent, input.profile);

  if (input.agent !== 'antigravity') {
    return ProfileAuthLogoutResultSchema.parse({
      outcome: 'unsupported',
      agent: input.agent,
      profile: input.profile,
      reason: `Programmatic logout is not supported for ${input.agent} profiles`,
    });
  }

  const binding = resolveAntigravityBinding(m, input.profile);
  const launch = antigravityLaunchOptions(m, binding);
  const cli = await resolveAntigravityCli(m, launch.forceFileStorage, 'logout');
  if (!cli.ok) {
    return ProfileAuthLogoutResultSchema.parse({
      outcome: 'unsupported',
      agent: 'antigravity',
      profile: input.profile,
      reason: cli.reason,
    });
  }

  const result = await logoutAntigravityProfile({
    m,
    executable: cli.executable,
    dirFlags: launch.dirFlags,
    dataDir: launch.dataDir,
    forceFileStorage: launch.forceFileStorage,
    profile: input.profile,
    signal,
  });
  return ProfileAuthLogoutResultSchema.parse(
    result.outcome === 'logged-out'
      ? {
          outcome: 'logged-out',
          agent: 'antigravity',
          profile: input.profile,
          detail: result.detail,
        }
      : {
          outcome: result.outcome,
          agent: 'antigravity',
          profile: input.profile,
          reason: result.reason,
        },
  );
}
