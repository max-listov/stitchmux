import { join, resolve } from 'node:path';
import type { ExecutorProfileConfig } from 'stitchkit/agent-executor';
import { createClaudeSdkDriver } from 'stitchkit/agent-executor/claude-sdk';
import { z } from 'zod';
import { loadAgentSdk } from '../agent/claude/native/driver.ts';
import { resolveAgentSdk } from '../agent/claude/native/resolve.ts';
import { executorProfileEnv } from '../agent/launch/sessionEnv.ts';
import { projectExecutorPlanLimits } from '../runtime/planLimits.ts';
import {
  CLAUDE_FIRST_PARTY_API_PROVIDER,
  normalizeAccountProvider,
} from '../runtime/projectionSchema.ts';
import type { MachineConfig } from '../types.ts';
import { HOME } from '../util/home.ts';
import { run } from '../util/spawn.ts';
import { parseClaudeUsage, usageLimits } from './claudeUsage.ts';
import {
  childEnv,
  clean,
  type ProbeOutcome,
  type ProbeTarget,
  probeDirectory,
} from './probeEnv.ts';

const SDK_PROBE_TIMEOUT_MS = 45_000;
const CLI_PROBE_TIMEOUT_MS = 90_000;

const AuthStatusSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().nullish(),
  apiProvider: z.string().nullish(),
  email: z.string().nullish(),
  subscriptionType: z.string().nullish(),
  /** When the login stops being valid without a new sign-in. */
  loginExpiresAt: z.string().nullish(),
});

/** The probe's word for a profile nobody is signed in to; readers match it, not prose. */
const SIGNED_OUT_ERROR = 'the profile is not signed in';
const LOGIN_EXPIRED_ERROR = "the profile's login has expired";

/** The vendor's login end as an ISO instant, or null when it gave none or gave something unreadable. */
function loginExpiry(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

export type AuthResult =
  { ok: true; status: z.infer<typeof AuthStatusSchema> } | { ok: false; error: string };

async function claudeAuthStatus(
  bin: string,
  env: Record<string, string>,
  cwd: string,
  signal?: AbortSignal,
): Promise<AuthResult> {
  const auth = await run([bin, 'auth', 'status', '--json'], {
    cwd,
    env,
    timeoutMs: 15_000,
    signal,
  });
  if (auth.timedOut) return { ok: false, error: 'claude auth status timed out' };
  try {
    const status = AuthStatusSchema.parse(JSON.parse(auth.stdout));
    if (auth.code !== 0 && (status.loggedIn || auth.code !== 1))
      return { ok: false, error: `claude auth status exited ${auth.code}` };
    return { ok: true, status };
  } catch {
    return { ok: false, error: 'claude auth status gave no readable answer' };
  }
}

/** Reads the vendor's login status without making an inference or asking about usage. */
export function profileAuthStatus(
  m: MachineConfig,
  home: string | null,
): Promise<AuthResult> {
  if (!m.claudeBin)
    return Promise.resolve({ ok: false, error: 'claude binary is not configured' });
  const env = childEnv({
    provider: 'claude',
    key: home ?? 'default',
    home,
    envFile: null,
  });
  return claudeAuthStatus(m.claudeBin, env, probeDirectory());
}

/** Errors proving the configured SDK or CLI does not implement the structured `get_usage` RPC. */
const UNSUPPORTED_SDK_USAGE_RE =
  /does not expose capability probe|does not support usage|unknown control request|unsupported control|unrecognized control|control request.*get_usage|get_usage.*not supported/i;

type SdkProbeAttempt = { kind: 'outcome'; outcome: ProbeOutcome } | { kind: 'fallback' };

function sdkProbeProfile(
  target: ProbeTarget,
  env: Record<string, string>,
): ExecutorProfileConfig {
  const profileEnv = executorProfileEnv(env);
  if (target.home === null) delete profileEnv.CLAUDE_CONFIG_DIR;
  return {
    engine: 'claude-sdk',
    profileId: 'quota-probe',
    home: target.home ?? join(resolve(env.HOME ?? HOME), '.claude'),
    ...(target.home === null ? { claudeConfigDir: 'default' as const } : {}),
    env: profileEnv,
  };
}

/**
 * Primary structured usage probe via `stitchkit/agent-executor/claude-sdk`'s non-inference
 * `probeCapabilities({ includeUsage: true })`.
 *
 * Returns `{ kind: 'fallback' }` ONLY when the SDK is not configured/available on this host or
 * does not support the `get_usage` control RPC. Timeouts, caller aborts, and confirmed
 * `claude.ai` accounts returning non-`known` answers fail closed instead of triggering a second
 * slow CLI invocation.
 */
async function probeClaudeViaSdk(input: {
  m: MachineConfig;
  target: ProbeTarget;
  env: Record<string, string>;
  cwd: string;
  label: string | null;
  plan: string | null;
  provider: string | null;
  signal: AbortSignal | undefined;
}): Promise<SdkProbeAttempt> {
  const { m, target, env, cwd, label, plan, provider, signal } = input;
  const resolved = resolveAgentSdk(m);
  if ('unavailable' in resolved) return { kind: 'fallback' };

  let sdk: Awaited<ReturnType<typeof loadAgentSdk>>;
  try {
    sdk = await loadAgentSdk(m);
  } catch {
    return { kind: 'fallback' };
  }

  const driver = createClaudeSdkDriver({
    query: sdk.query,
    sdkVersion: 'quota-probe',
    ...(m.claudeBin === undefined ? {} : { pathToClaudeCodeExecutable: m.claudeBin }),
    settingSources: [],
    ambient: env,
  });

  try {
    const probed = await driver.probeCapabilities({
      profile: sdkProbeProfile(target, env),
      cwd,
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: SDK_PROBE_TIMEOUT_MS,
      includeUsage: true,
    });
    const usage = probed.usage;
    if (usage === undefined || !usage.supported) return { kind: 'fallback' };
    const projected = projectExecutorPlanLimits(usage.planLimits, 'probe');
    if (projected.answer !== 'known') {
      return {
        kind: 'outcome',
        outcome: {
          ok: false,
          error: projected.error ?? `claude sdk usage returned ${projected.answer}`,
        },
      };
    }
    const resolvedPlan = plan ?? clean(projected.plan, 64);
    const limits =
      projected.plan === resolvedPlan ? projected : { ...projected, plan: resolvedPlan };
    return {
      kind: 'outcome',
      outcome: {
        ok: true,
        label: label ?? clean(probed.account?.email, 256),
        plan: resolvedPlan,
        provider: provider ?? 'claude',
        limits,
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : 'claude sdk probe failed';
    if (!/timed out/i.test(message) && UNSUPPORTED_SDK_USAGE_RE.test(message)) {
      return { kind: 'fallback' };
    }
    return { kind: 'outcome', outcome: { ok: false, error: message.slice(0, 160) } };
  }
}

async function probeClaudeViaCli(input: {
  bin: string;
  env: Record<string, string>;
  cwd: string;
  label: string | null;
  plan: string | null;
  provider: string | null;
  signal: AbortSignal | undefined;
}): Promise<ProbeOutcome> {
  const { bin, env, cwd, label, plan, provider, signal } = input;
  // No MCP servers and no hooks: the program would otherwise start the profile's whole tool chain to
  // answer a local command (the main profile's cost drops by a quarter). A cheap model, because if a
  // build ever stops handling `/usage` itself the text goes to the model as a prompt, and that must
  // cost one small reply, not one of the account's large ones.
  const usage = await run(
    [
      bin,
      '-p',
      '/usage',
      '--no-session-persistence',
      '--model',
      'haiku',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--settings',
      '{"disableAllHooks":true}',
    ],
    { cwd, env, timeoutMs: CLI_PROBE_TIMEOUT_MS, signal },
  );
  if (usage.timedOut) return { ok: false, error: 'claude /usage timed out' };
  if (usage.code !== 0) return { ok: false, error: `claude /usage exited ${usage.code}` };
  const parsed = parseClaudeUsage(usage.stdout, Date.now());
  if (parsed.kind === 'unrecognised')
    return { ok: false, error: `unrecognised /usage output: ${parsed.line}` };
  return {
    ok: true,
    label,
    plan,
    provider: provider ?? 'claude',
    limits: usageLimits(parsed, plan, Date.now()),
  };
}

export async function probeClaude(
  m: MachineConfig,
  target: ProbeTarget,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  if (!m.claudeBin) return { ok: false, error: 'claude binary is not configured' };
  const env = childEnv(target);
  const cwd = probeDirectory();
  const auth = await claudeAuthStatus(m.claudeBin, env, cwd, signal);
  if (!auth.ok) return auth;
  const { status } = auth;
  if (!status.loggedIn) return { ok: false, error: SIGNED_OUT_ERROR, signedOut: true };
  const now = Date.now();
  const loginExpiresAt = loginExpiry(status.loginExpiresAt);
  // A login past its end is how a profile signs itself out: the sessions stop with "Please run
  // /login" while the profile still names its account. It is the same answer as signed out.
  if (loginExpiresAt !== null && Date.parse(loginExpiresAt) <= now)
    return { ok: false, error: LOGIN_EXPIRED_ERROR, signedOut: true };
  const withLogin = (outcome: ProbeOutcome): ProbeOutcome =>
    outcome.ok ? { ...outcome, loginExpiresAt } : outcome;
  const label = clean(status.email, 256);
  const plan = clean(status.subscriptionType, 64);
  const rawApiProvider = clean(status.apiProvider, 64);
  const provider = normalizeAccountProvider(rawApiProvider);
  // Only a direct claude.ai login has plan windows. Anything else — an API key, a cloud provider
  // (Bedrock, Vertex), a gateway — is billed by the token, and is decided HERE from who is signed
  // in (the raw `apiProvider` / `authMethod` returned by `claude auth status`), not from how
  // `/usage` or the SDK words its answer.
  if (
    (status.authMethod ?? 'claude.ai') !== 'claude.ai' ||
    (rawApiProvider ?? CLAUDE_FIRST_PARTY_API_PROVIDER) !==
      CLAUDE_FIRST_PARTY_API_PROVIDER
  )
    return withLogin({
      ok: true,
      label,
      plan,
      provider,
      limits: usageLimits({ kind: 'no-plan-limit' }, plan, now),
    });

  const sdkAttempt = await probeClaudeViaSdk({
    m,
    target,
    env,
    cwd,
    label,
    plan,
    provider,
    signal,
  });
  if (sdkAttempt.kind === 'outcome') return withLogin(sdkAttempt.outcome);

  return withLogin(
    await probeClaudeViaCli({
      bin: m.claudeBin,
      env,
      cwd,
      label,
      plan,
      provider,
      signal,
    }),
  );
}
