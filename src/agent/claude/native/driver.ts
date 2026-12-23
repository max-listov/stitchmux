import { dirname, resolve } from 'node:path';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ExecutorProfileConfig } from 'stitchkit/agent-executor';
import type {
  ClaudeRuntimeEvent,
  ClaudeSdkDriverConfig,
  ClaudeSdkForkSession,
  ClaudeSdkPermissionRequestMeta,
  ClaudeSdkQueryExitContext,
  ClaudeSdkTurnUsage,
} from 'stitchkit/agent-executor/claude-sdk';
import { isClaudeProfileBinding } from '../../../config/antigravityProfileSchema.ts';
import { delegatedClaudeOptions } from '../../../delegation/claude.ts';
import { RUNTIME_IMAGE_BYTES } from '../../../runtime/capabilities.ts';
import { readMcpOverlay, toClaudeSdkMcpServers } from '../../../runtime/mcpOverlay.ts';
import {
  assertHostProcessSandboxAvailable,
  createSessionProcessSandbox,
  declaredSessionEnvKeys,
} from '../../../runtime/processSandbox.ts';
import { readSelection } from '../../../runtime/selection.ts';
import type { MachineConfig, Session } from '../../../types.ts';
import { HOME } from '../../../util/home.ts';
import { loadOnDemand } from '../../../util/loadOnDemand.ts';
import { isRecord } from '../../../util/record.ts';
import { executorProfileEnv } from '../../launch/sessionEnv.ts';
import { claudeProfileId } from '../namedProfiles.ts';
import { claudeProfile } from '../profileRoot.ts';
import { declaresDialogs, SUPPORTED_DIALOG_KINDS } from './permission.ts';
import { resolveAgentSdk } from './resolve.ts';

/** The part of the agent SDK this runtime calls. */
export interface AgentSdk {
  query: (input: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;
  forkSession?: ClaudeSdkForkSession;
}

/**
 * Load the SDK the host configured. A runtime path from host configuration — which is also why no
 * bundler can see it and no host that leaves the mode off ever loads it.
 */
export async function loadAgentSdk(m: MachineConfig): Promise<AgentSdk> {
  const resolved = resolveAgentSdk(m);
  if ('unavailable' in resolved) throw new Error(resolved.detail);
  return agentSdkAt(resolved.path);
}

const isAgentSdk = (module: unknown): module is AgentSdk =>
  isRecord(module) && typeof module.query === 'function';

/** The SDK at a path, refused by name when the module there is something else. */
export async function agentSdkAt(path: string): Promise<AgentSdk> {
  // load-on-demand: its path is known only when a session runs.
  const sdk: unknown = await loadOnDemand(() => import(path));
  if (!isAgentSdk(sdk))
    throw new Error('the agent SDK at this path exposes no query entry point');
  return sdk;
}

/** Build the executor profile passed to `stitchkit/agent-executor/claude-sdk`. */
export function claudeExecutorProfile(
  m: Pick<MachineConfig, 'projectsDir'>,
  session: Pick<Session, 'dir' | 'envFile' | 'name' | 'profile'>,
  env: Readonly<Record<string, string | undefined>> = {},
): ExecutorProfileConfig {
  const profile = claudeProfile(session, m);
  const home = profile.configDir ?? dirname(profile.projectsDir);
  // A configured transcript root remains an explicit executor home. At the stock root,
  // setting CLAUDE_CONFIG_DIR would select a different Keychain login.
  const implicit =
    profile.configDir === null && resolve(home) === resolve(env.HOME ?? HOME, '.claude');
  return {
    engine: 'claude-sdk',
    profileId: isClaudeProfileBinding(session.profile)
      ? claudeProfileId(session.profile)
      : session.name,
    home,
    ...(implicit ? { claudeConfigDir: 'default' } : {}),
    env: executorProfileEnv(env),
  };
}

/** Prepare an OS process sandbox command wrapper when the session declares a sandbox profile. */
export async function resolveClaudeSandboxWrapper(
  m: MachineConfig,
  session: Session,
  profileHome: string,
  signal: AbortSignal,
): Promise<ClaudeSdkDriverConfig['wrapCommand'] | undefined> {
  if (session.sandbox === undefined) return undefined;
  await assertHostProcessSandboxAvailable(m, { signal });
  return createSessionProcessSandbox(m, session, {
    profile: session.sandbox,
    ...(m.claudeBin === undefined ? {} : { executable: m.claudeBin }),
    writableDirs: [profileHome],
    extraEnvKeys: declaredSessionEnvKeys(m, session),
  }).wrapCommand;
}

/** Build the `stitchkit/agent-executor/claude-sdk` driver configuration for one managed session. */
export function claudeSdkDriverConfig(input: {
  m: MachineConfig;
  session: Session;
  sdk: AgentSdk;
  onProviderPid?: (pid: number) => void;
  stderr?: (chunk: string) => void;
  onQueryExit?: (error: unknown, context: ClaudeSdkQueryExitContext) => void;
  onPermissionRequest?: (meta: ClaudeSdkPermissionRequestMeta) => void;
  onTurnUsage?: (usage: ClaudeSdkTurnUsage) => void;
  onEvent?: (event: ClaudeRuntimeEvent) => void;
  resolveFile?: (reference: string) => Promise<Uint8Array>;
  wrapCommand?: ClaudeSdkDriverConfig['wrapCommand'];
}): ClaudeSdkDriverConfig {
  const { m, session, sdk } = input;
  const stored = readSelection(m, session);
  const effectiveModel =
    stored?.options.runtime === 'claude'
      ? stored.options.model.model
      : session.modelSelection?.model;
  const delegated = delegatedClaudeOptions(session);
  const overlay = session.delegation === undefined ? readMcpOverlay(m, session) : null;
  const mcpServers =
    delegated.mcpServers !== undefined
      ? delegated.mcpServers
      : overlay !== null && overlay.length > 0
        ? toClaudeSdkMcpServers(overlay)
        : undefined;
  return {
    query: sdk.query,
    sdkVersion: session.nativeSession?.version ?? 'unknown',
    ...(sdk.forkSession === undefined ? {} : { forkSession: sdk.forkSession }),
    ...(m.claudeBin === undefined ? {} : { pathToClaudeCodeExecutable: m.claudeBin }),
    // Without these two the runtime is a bare agent loop wearing Claude's model, not Claude Code:
    // no product system prompt, no CLAUDE.md, none of the operator's settings.
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    // Only when the session asked for it: without this the runtime keeps no copies, and a rewind
    // has nothing to restore from — which is the honest state for a session nobody opted in.
    ...(session.fileCheckpoints === true ? { enableFileCheckpointing: true } : {}),
    permissionMode: 'default',
    ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
    ...(delegated.tools === undefined ? {} : { tools: delegated.tools }),
    ...(delegated.allowedTools === undefined
      ? {}
      : { allowedTools: delegated.allowedTools }),
    ...(delegated.settingSources === undefined
      ? {}
      : { settingSources: delegated.settingSources }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(delegated.plugins === undefined ? {} : { plugins: delegated.plugins }),
    ...(delegated.agents === undefined ? {} : { agents: delegated.agents }),
    ...(delegated.extraArgs === undefined ? {} : { extraArgs: delegated.extraArgs }),
    ...(delegated.hooks === undefined ? {} : { hooks: delegated.hooks }),
    ...(session.delegation === undefined
      ? {}
      : { verifyDelegation: { requireHooksApplied: true, requireNoMcpServers: true } }),
    ...(declaresDialogs() ? { supportedDialogKinds: [...SUPPORTED_DIALOG_KINDS] } : {}),
    ...(input.onProviderPid === undefined ? {} : { onProviderPid: input.onProviderPid }),
    ...(input.stderr === undefined ? {} : { stderr: input.stderr }),
    ...(input.onQueryExit === undefined ? {} : { onQueryExit: input.onQueryExit }),
    ...(input.onPermissionRequest === undefined
      ? {}
      : { onPermissionRequest: input.onPermissionRequest }),
    ...(input.onTurnUsage === undefined ? {} : { onTurnUsage: input.onTurnUsage }),
    ...(input.onEvent === undefined ? {} : { onEvent: input.onEvent }),
    ...(input.resolveFile === undefined ? {} : { resolveFile: input.resolveFile }),
    // The bound admission enforced, stated rather than left to the driver's own default.
    maxImageBytes: RUNTIME_IMAGE_BYTES.claude,
    ...(input.wrapCommand === undefined ? {} : { wrapCommand: input.wrapCommand }),
  };
}
