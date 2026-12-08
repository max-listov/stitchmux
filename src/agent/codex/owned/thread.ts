import type { JsonRpcValue } from 'stitchkit/agent-executor';
import type {
  CodexNotificationEvent,
  CodexServerRequestEvent,
  CodexSession,
  CodexThreadPolicyOverrides,
} from 'stitchkit/agent-executor/codex';
import { z } from 'zod';
import { admitNativeFork, type NativeForkIntent } from '../../../context/fork.ts';
import { assertDelegatedCodexAcknowledgement } from '../../../delegation/codex.ts';
import { delegationRefused } from '../../../delegation/resolve.ts';
import { policySkillInputs } from '../../../policy/codex.ts';
import { verifyApplicationPolicy } from '../../../policy/resolve.ts';
import { buildCodexMcpOverlay, readMcpOverlay } from '../../../runtime/mcpOverlay.ts';
import { readSelection } from '../../../runtime/selection.ts';
import type { MachineConfig, Session } from '../../../types.ts';
import { codexAppMessagePersisted } from '../appPickup.ts';
import {
  buildCodexExecutorTurnInput,
  type CodexAppThreadContext,
  CodexAppThreadContextSchema,
  type CodexAppTurnPolicy,
  prepareManagedCodexTurn,
} from '../appServer.ts';
import { codexProfile } from '../profileRoot.ts';
import { rolloutReadiness } from '../resume.ts';
import { type CodexTurnInput, codexTextInput } from '../turnInput.ts';
import { ownedCodexDeveloperInstructions } from './launch.ts';
import { ownedCodexSocket } from './paths.ts';
import {
  codexExecutorProfile,
  createCodexSocketDriver,
  OWNED_CODEX_MAX_FRAME_BYTES,
} from './rpc.ts';

const BOOTSTRAP_PROMPT =
  'Initialize this managed session. Reply READY briefly, without using tools or contacting other sessions.';

const NativeConfigReadSchema = z.object({
  config: z.looseObject({
    approval_policy: z.unknown().optional(),
    sandbox_mode: z.unknown().optional(),
    model_reasoning_effort: z.string().nullable().optional(),
    mcp_servers: z.record(z.string(), z.unknown()).optional(),
    plugins: z.record(z.string(), z.unknown()).optional(),
  }),
});

const NativeModelListPageSchema = z.object({
  data: z.array(
    z.looseObject({
      id: z.string(),
      model: z.string().optional(),
      defaultReasoningEffort: z.string().nullable().optional(),
      supportedReasoningEfforts: z.array(z.looseObject({ reasoningEffort: z.string() })).optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

async function resolveModelDefaultEffort(
  controls: Pick<CodexSession, 'listModels'>,
  selectedModel: { provider: string; model: string } | undefined,
  hostEffort: string | null | undefined,
  preferModelDefault: boolean,
): Promise<string | undefined> {
  if (selectedModel === undefined || selectedModel.provider !== 'openai') {
    return undefined;
  }
  const hasHostEffort = typeof hostEffort === 'string' && hostEffort.trim() !== '';
  if (!preferModelDefault && !hasHostEffort) {
    return undefined;
  }
  try {
    let cursor: string | null = null;
    for (let page = 0; page < 8; page++) {
      const parsed = NativeModelListPageSchema.safeParse(
        await controls.listModels({
          limit: 64,
          includeHidden: true,
          ...(cursor === null ? {} : { cursor }),
        }),
      );
      if (!parsed.success) return undefined;
      const matched = parsed.data.data.find(
        (entry) => (entry.model ?? entry.id) === selectedModel.model,
      );
      if (matched !== undefined) {
        const supported = matched.supportedReasoningEfforts;
        if (preferModelDefault) {
          // Explicit `modelSelection` omitting `effort` on initial admission uses the model's own
          // advertised default reasoning effort so host config (`model_reasoning_effort`) never
          // leaks into `selection.json` or subsequent turns.
          if (
            typeof matched.defaultReasoningEffort === 'string' &&
            matched.defaultReasoningEffort.length > 0
          ) {
            return matched.defaultReasoningEffort;
          }
          if (
            supported !== undefined &&
            hasHostEffort &&
            !supported.some((item) => item.reasoningEffort === hostEffort)
          ) {
            const fallback = supported[0]?.reasoningEffort;
            return typeof fallback === 'string' && fallback.length > 0 ? fallback : undefined;
          }
          return undefined;
        }
        if (supported === undefined) return undefined;
        if (supported.some((item) => item.reasoningEffort === hostEffort)) return undefined;
        const fallback = matched.defaultReasoningEffort ?? supported[0]?.reasoningEffort;
        return typeof fallback === 'string' && fallback.length > 0 ? fallback : undefined;
      }
      if (parsed.data.nextCursor === null || parsed.data.nextCursor === cursor) break;
      cursor = parsed.data.nextCursor;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const SandboxModeSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
const ApprovalPolicySchema = z.union([
  z.enum(['untrusted', 'on-failure', 'on-request', 'never']),
  z.record(z.string(), z.json()),
]);

export interface OpenOwnedThreadCallbacks {
  onNotification: (event: CodexNotificationEvent) => void;
  onServerRequest: (event: CodexServerRequestEvent) => void;
  onDisconnect: (error: Error) => void;
}

/**
 * Start, resume or fork the owned thread through `stitchkit/agent-executor/codex`.
 *
 * Policy enforcement (`prepareThread` + `verifyThread`) runs on the same connection before the
 * session handle is returned, and a fork goes through the durable admission ledger so a lost
 * acknowledgement never dispatches a duplicate conversation.
 */
export async function openOwnedThread(
  m: MachineConfig,
  initial: Session,
  fresh: boolean,
  fork: NativeForkIntent | null,
  callbacks: OpenOwnedThreadCallbacks,
  signal: AbortSignal,
): Promise<{
  session: CodexSession;
  response: CodexAppThreadContext;
  resolvedEffort: string | undefined;
}> {
  const application =
    initial.applicationPolicy === undefined
      ? null
      : verifyApplicationPolicy(m, 'codex', initial.applicationPolicy);
  const currentSelection = readSelection(m, initial);
  const desiredOptions = currentSelection?.options ?? fork?.source.selection;
  const selectedModel = desiredOptions?.model ?? initial.modelSelection;
  const selectedEffort =
    desiredOptions?.runtime === 'codex' ? desiredOptions.effort : initial.modelSelection?.effort;
  const preferModelDefault = desiredOptions === undefined && initial.modelSelection !== undefined;
  let resolvedEffort: string | undefined = selectedEffort;
  const developerInstructions = ownedCodexDeveloperInstructions(initial, m);

  const driver = createCodexSocketDriver(ownedCodexSocket(m, initial.name), {
    maxFrameBytes: OWNED_CODEX_MAX_FRAME_BYTES,
    developerInstructions,
    ...(selectedModel === undefined
      ? {}
      : { model: selectedModel.model, modelProvider: selectedModel.provider }),
    onNotification: callbacks.onNotification,
    onServerRequest: callbacks.onServerRequest,
    serverRequestDelivery: 'all',
    onDisconnect: callbacks.onDisconnect,
    prepareThread: async ({ controls, cwd }) => {
      if (application?.runtime === 'codex' && application.skills.length > 0) {
        policySkillInputs(
          application,
          initial.dir,
          await controls.listSkills({ cwds: [initial.dir], forceReload: true }),
        );
      }
      if (initial.delegation !== undefined) {
        const access = initial.delegation.policy.access;
        if (access === 'full-access') delegationRefused('Unconfined delegation is unsupported');
        const nativeConfig = NativeConfigReadSchema.parse(
          await controls.readConfig({ includeLayers: false, cwd }),
        );
        const threadEffort =
          selectedEffort ??
          (await resolveModelDefaultEffort(
            controls,
            selectedModel,
            nativeConfig.config.model_reasoning_effort,
            preferModelDefault,
          ));
        resolvedEffort = threadEffort;
        const disabledServers: Record<string, JsonRpcValue> = Object.fromEntries(
          Object.keys(nativeConfig.config.mcp_servers ?? {}).map((name) => [
            name,
            { enabled: false },
          ]),
        );
        const disabledPlugins: Record<string, JsonRpcValue> = Object.fromEntries(
          Object.keys(nativeConfig.config.plugins ?? {}).map((name) => [name, { enabled: false }]),
        );
        const overrides: CodexThreadPolicyOverrides = {
          approvalPolicy: 'never',
          sandbox: access,
          runtimeWorkspaceRoots: [initial.dir],
          config: {
            mcp_servers: disabledServers,
            plugins: disabledPlugins,
            ...(threadEffort === undefined ? {} : { model_reasoning_effort: threadEffort }),
            'sandbox_workspace_write.writable_roots': [initial.dir],
            'sandbox_workspace_write.exclude_tmpdir_env_var': true,
            'sandbox_workspace_write.exclude_slash_tmp': true,
            'sandbox_workspace_write.network_access': false,
            'features.multi_agent': false,
            'features.connectors': false,
            'features.apps': false,
            'features.remote_plugin': false,
            'features.tool_suggest': false,
            web_search: 'disabled',
          },
        };
        return overrides;
      }
      // Preserve effective server/profile approval & sandbox defaults (e.g. `-c` flags or user
      // config.toml) instead of overwriting them with driver defaults, and merge per-session MCP.
      const overlay = readMcpOverlay(m, initial);
      const overlayMcp =
        overlay !== null && overlay.length > 0 ? buildCodexMcpOverlay(overlay).mcpServers : null;
      const read = await controls.readConfig({ includeLayers: false, cwd }).catch(() => null);
      const parsed = read === null ? null : NativeConfigReadSchema.safeParse(read);
      const approval = parsed?.success
        ? ApprovalPolicySchema.safeParse(parsed.data.config.approval_policy)
        : null;
      const sandbox = parsed?.success
        ? SandboxModeSchema.safeParse(parsed.data.config.sandbox_mode)
        : null;
      const threadEffort =
        selectedEffort ??
        (await resolveModelDefaultEffort(
          controls,
          selectedModel,
          parsed?.success ? parsed.data.config.model_reasoning_effort : undefined,
          preferModelDefault,
        ));
      resolvedEffort = threadEffort;
      const config: Record<string, JsonRpcValue> = {
        ...(overlayMcp === null ? {} : { mcp_servers: overlayMcp }),
        ...(threadEffort === undefined ? {} : { model_reasoning_effort: threadEffort }),
      };
      const hasConfig = Object.keys(config).length > 0;
      if (!approval?.success && !sandbox?.success && !hasConfig) return undefined;
      return {
        ...(approval?.success ? { approvalPolicy: approval.data } : {}),
        ...(sandbox?.success ? { sandbox: sandbox.data } : {}),
        ...(hasConfig ? { config } : {}),
      };
    },
    verifyThread: async ({ nativeThreadId, threadContext, controls }) => {
      if (!fresh && fork === null && nativeThreadId !== initial.uuid)
        throw new Error('Native resume returned a different thread identity');
      CodexAppThreadContextSchema.parse(threadContext);
      if (
        selectedModel !== undefined &&
        (threadContext.model !== selectedModel.model ||
          threadContext.modelProvider !== selectedModel.provider)
      )
        throw new Error('Native admission changed the selected provider or model');
      assertDelegatedCodexAcknowledgement(initial, threadContext);
      if (initial.delegation !== undefined) {
        const servers = z
          .object({
            data: z.array(
              z.object({
                runtimeStatus: z.literal('disabled'),
                tools: z.record(z.string(), z.unknown()),
                resources: z.array(z.unknown()),
                resourceTemplates: z.array(z.unknown()),
              }),
            ),
            nextCursor: z.string().nullable(),
          })
          .parse(
            await controls.listMcpServerStatus({
              limit: 100,
              threadId: nativeThreadId,
            }),
          );
        if (
          servers.nextCursor !== null ||
          servers.data.some(
            (server) =>
              Object.keys(server.tools).length ||
              server.resources.length ||
              server.resourceTemplates.length,
          )
        )
          delegationRefused('Delegated runtime cannot expose host MCP tools');
      }
    },
  });

  const profile = codexExecutorProfile(m, initial);
  const openSession = async (): Promise<CodexSession> => {
    if (fork === null) {
      return driver.open({
        profile,
        cwd: initial.dir,
        ...(fresh ? {} : { nativeThreadId: initial.uuid }),
        signal,
      });
    }
    return admitNativeFork(
      m,
      initial,
      {
        fork: async (source, nativeSignal) => {
          nativeSignal.throwIfAborted();
          return driver.open({
            profile,
            cwd: initial.dir,
            forkFrom: {
              threadId: source.nativeId,
              ...(source.turnId === null ? {} : { lastTurnId: source.turnId }),
              excludeTurns: true,
              deferGoalContinuation: true,
            },
            signal: nativeSignal,
          });
        },
        identity: (opened) => opened.nativeThreadId,
        resume: async (threadId, nativeSignal) => {
          nativeSignal.throwIfAborted();
          return driver.open({
            profile,
            cwd: initial.dir,
            nativeThreadId: threadId,
            signal: nativeSignal,
          });
        },
      },
      signal,
    );
  };

  const session = await openSession();
  const response = CodexAppThreadContextSchema.parse(session.threadContext);
  return { session, response, resolvedEffort };
}

/** Start a managed turn through a live StitchKit `CodexSession`, enforcing `beforeStart` first. */
export async function startOwnedCodexTurn(
  session: Pick<CodexSession, 'startTurn'>,
  messageId: string,
  input: CodexTurnInput[],
  policy?: CodexAppTurnPolicy,
): Promise<string> {
  policy?.beforeStart?.();
  const turn = await session.startTurn(buildCodexExecutorTurnInput(messageId, input, policy));
  return turn.nativeTurnId;
}

/**
 * Give a new thread its first turn and wait until the provider has written it down.
 *
 * Admission is only honest once the rollout's metadata is readable: before that, a reader that
 * resolves the session by its rollout finds nothing, and a restart would not find the thread.
 */
export async function bootstrapOwnedThread(input: {
  executor: Pick<CodexSession, 'startTurn' | 'listSkills' | 'listCollaborationModes'>;
  m: MachineConfig;
  session: Session;
  /** The client message id of the bootstrap turn — immutable, so a retry is the same turn. */
  clientId: string;
  response: CodexAppThreadContext;
  /** Resolved default effort when explicit `modelSelection` omitted `effort` on initial admission. */
  defaultEffort?: string | undefined;
  signal: AbortSignal;
  /** Throws once the connection has failed or closed. */
  alive: () => void;
  /** The turn was accepted. */
  started: () => void;
}): Promise<void> {
  const { executor, m, session } = input;
  const policy = await prepareManagedCodexTurn(
    executor,
    m,
    session,
    input.response,
    undefined,
    input.defaultEffort,
  );
  const start = async () => {
    await startOwnedCodexTurn(executor, input.clientId, codexTextInput(BOOTSTRAP_PROMPT), policy);
    input.started();
  };
  const deadline = Date.now() + m.codexCorrelationTimeoutMs;
  let turnError: unknown = null;
  try {
    await start();
  } catch (error) {
    turnError = error;
  }
  let rollout = rolloutReadiness(session, m);
  while (rollout.status !== 'ready' && Date.now() < deadline) {
    input.signal.throwIfAborted();
    input.alive();
    await Bun.sleep(50);
    rollout = rolloutReadiness(session, m);
  }
  if (rollout.status !== 'ready')
    throw new Error(
      `Native session rollout metadata did not become readable before admission (${rollout.detail}; turn=${String(turnError)})`,
    );
  if (turnError === null) return;
  // A provider can expose the rollout inode before committing session_meta, then reject the first
  // turn while its own thread store is between those two states. Retry only that named pre-dispatch
  // failure, with the same immutable client id, and first rule out a persisted acceptance after a
  // lost response.
  if (!/thread-store.*(?:rollout is empty|session metadata)/i.test(String(turnError)))
    throw turnError;
  if (
    !(await codexAppMessagePersisted(
      m,
      session.uuid,
      input.clientId,
      codexProfile(session, m).sessionsDir,
    ))
  )
    await start();
}
