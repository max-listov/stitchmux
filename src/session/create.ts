import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { ProcessSandboxProbeResult } from 'stitchkit/agent-runtime/sandbox';
import { verifySessionProfile } from '../agent/claude/namedProfiles.ts';
import { customModel, prepareCustomHost } from '../agent/custom/host.ts';
import { getProvider } from '../agent/index.ts';
import type { ModelSelection } from '../config/modelSelectionFlags.ts';
import { readNativeForkIntent } from '../context/fork.ts';
import { refusals } from '../control/schema/refusals.ts';
import { verifyDelegatedSession } from '../delegation/resolve.ts';
import type { Delegation } from '../delegation/schema.ts';
import { policyUnavailable } from '../policy/errors.ts';
import type { ApplicationPolicyMetadata } from '../policy/reference.ts';
import { verifyApplicationPolicy } from '../policy/resolve.ts';
import { runtimeAvailability } from '../runtime/availability.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { assertInferenceFreeCreate } from '../runtime/creation.ts';
import { nativeDriver } from '../runtime/driver.ts';
import {
  hasNativeRuntime,
  type RuntimeMode,
  runtimeModeIsValid,
  runtimeModes,
} from '../runtime/modes.ts';
import {
  assertSandboxProbeAvailable,
  probeHostProcessSandbox,
} from '../runtime/processSandbox.ts';
import type {
  SandboxPolicy,
  SandboxUnixSocket,
  SessionResourceLimits,
} from '../runtime/sandboxSchema.ts';
import type {
  AgentKind,
  LaunchRecipeMetadata,
  MachineConfig,
  PendingSession,
  Session,
} from '../types.ts';
import { stopSessionHostIfGeneration } from './host.ts';
import { usesDirectHost } from './hostKind.ts';
import {
  clearLifecycleBlockIfGeneration,
  readLifecycleBlock,
} from './lifecycleBlocks.ts';
import {
  loadPendingSessions,
  removePendingSession,
  reservePendingSession,
} from './pending.ts';
import { clearProvisionalSessionOverlays } from './registrationState.ts';
import {
  appendSession,
  clearUnownedChatCredential,
  findSession,
  loadSessions,
  removeSessionIfGeneration,
  removeSessionIfUuid,
} from './registry.ts';
import { PendingSessionSchema, SessionSchema } from './schema.ts';
import { startBootstrapSession, startSession } from './start.ts';

export type CreateManagedInput = {
  name: string;
  dir: string;
  agent: AgentKind;
  flags: string[];
  router: boolean;
  runtime?: RuntimeMode;
  registrationGeneration?: string;
  chatEnabled?: boolean;
  /** Declared at creation so the session's very FIRST launch already runs the recipe it will keep —
   *  otherwise a session is born inheriting and has to be migrated the day it is made. */
  envFile?: string;
  profile?: Session['profile'];
  launchRecipe?: LaunchRecipeMetadata;
  modelSelection?: ModelSelection;
  initialization?: 'no-inference';
  applicationPolicy?: ApplicationPolicyMetadata;
  delegation?: Delegation;
  /** Whether the runtime keeps a copy of every file this session modifies. Off unless asked. */
  fileCheckpoints?: boolean;
  /** Immutable application ownership namespace pinned at create time. */
  appNamespace?: string;
  /** Fail-closed OS process sandbox profile enforced inside `_run`. */
  sandbox?: SandboxPolicy;
  /** Explicit host Unix sockets exposed inside the sandbox (e.g. per-space MCP). */
  sandboxUnixSockets?: SandboxUnixSocket[];
  /** Cgroup resource limits applied outside `_run` via `WorkScopeLimits`. */
  resourceLimits?: SessionResourceLimits;
};

export type NativeBootstrapOperation =
  | { kind: 'create' }
  | { kind: 'adopt'; sourceThreadId: string }
  | { kind: 'fork'; sourceThreadId: string };

/**
 * The mode a created session is recorded with.
 *
 * Omitted means the agent's own default, except for the two that have an interactive mode: there
 * an omitted runtime stays omitted, which is how every session of those two has always been
 * stored. Written once because the policy check below asks the same question, and answering it a
 * second way is how the two came to disagree.
 */
function storedRuntime(input: CreateManagedInput): RuntimeMode | undefined {
  if (input.runtime !== undefined) return input.runtime;
  const declared = runtimeModes[input.agent];
  return declared.interactive === null ? declared.native : undefined;
}

function sessionFields(input: CreateManagedInput): Omit<Session, 'uuid'> {
  return SessionSchema.omit({ uuid: true }).parse({
    name: input.name,
    dir: input.dir,
    registeredAt: new Date().toISOString(),
    agent: input.agent,
    flags: input.flags,
    runtime: storedRuntime(input),
    ...(input.delegation === undefined ? {} : { delegation: input.delegation }),
    ...(input.initialization === undefined
      ? {}
      : { initialization: input.initialization }),
    ...(input.router ? { promptModules: ['router'], chatEnabled: true } : {}),
    ...(input.chatEnabled === undefined ? {} : { chatEnabled: input.chatEnabled }),
    ...(input.envFile === undefined ? {} : { envFile: input.envFile }),
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    ...(input.launchRecipe === undefined ? {} : { launchRecipe: input.launchRecipe }),
    ...(input.modelSelection === undefined
      ? {}
      : { modelSelection: input.modelSelection }),
    ...(input.fileCheckpoints === undefined
      ? {}
      : { fileCheckpoints: input.fileCheckpoints }),
    ...(input.appNamespace === undefined ? {} : { appNamespace: input.appNamespace }),
    ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
    ...(input.sandboxUnixSockets === undefined
      ? {}
      : { sandboxUnixSockets: input.sandboxUnixSockets }),
    ...(input.resourceLimits === undefined
      ? {}
      : { resourceLimits: input.resourceLimits }),
    ...(input.applicationPolicy === undefined
      ? {}
      : { applicationPolicy: input.applicationPolicy }),
  });
}

function verifyCreatePolicy(m: MachineConfig, input: CreateManagedInput): void {
  if (input.applicationPolicy === undefined) return;
  // Asked as a capability, not as a list of names: an application policy is something a runtime
  // either accepts or does not, and it is already declared per runtime. Spelled out by name here,
  // this list quietly disagreed with the declaration two files away.
  const runtime = storedRuntime(input);
  if (!runtimeCapabilities({ agent: input.agent, runtime }).applicationPolicy)
    policyUnavailable(input.applicationPolicy.id, 'native-runtime-required');
  verifyApplicationPolicy(m, input.agent, input.applicationPolicy);
}

async function createClaude(
  m: MachineConfig,
  input: CreateManagedInput,
): Promise<Session> {
  const session = SessionSchema.parse({
    ...sessionFields(input),
    uuid: randomUUID(),
    registrationGeneration: input.registrationGeneration ?? randomUUID(),
  });
  await appendSession(m, session);
  try {
    await startSession(m, session.name, session.dir);
    return session;
  } catch (error) {
    await removeSessionIfUuid(m, session.name, session.uuid);
    await clearUnownedChatCredential(m, session.name);
    throw error;
  }
}

export async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await Bun.sleep(ms);
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function abortErrorFrom(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(
    typeof signal.reason === 'string' && signal.reason.trim() !== ''
      ? signal.reason
      : 'Native bootstrap cancelled',
  );
  err.name = 'AbortError';
  return err;
}

async function rollbackPending(
  m: MachineConfig,
  pending: PendingSession,
  error: string | Error,
): Promise<never> {
  const err = error instanceof Error ? error : new Error(error);
  const provisional = SessionSchema.parse({
    ...pending.session,
    uuid: pending.generation,
    registrationGeneration: pending.generation,
  });
  const fork =
    pending.operation.kind === 'fork' ? readNativeForkIntent(m, provisional) : null;
  // Provider fork has no idempotency key. Preserve its reserved registration after uncertain admission.
  if (fork !== null && fork.state !== 'reserved') throw err;
  await stopSessionHostIfGeneration(m, pending.session.name, pending.generation);
  await removePendingSession(m, pending.generation);
  await removeSessionIfGeneration(m, pending.session.name, pending.generation);
  await clearLifecycleBlockIfGeneration(m, pending.session.name, pending.generation);
  await clearUnownedChatCredential(m, pending.session.name);
  clearProvisionalSessionOverlays(m, provisional);
  throw err;
}

async function preflightCreateSandboxAndInference(
  m: MachineConfig,
  input: CreateManagedInput,
  runtime: RuntimeMode | undefined,
  preflightedSandbox?: ProcessSandboxProbeResult,
): Promise<void> {
  const needsSandbox =
    input.sandbox !== undefined ||
    (input.agent === 'antigravity' && input.delegation !== undefined);
  const probeSandbox =
    needsSandbox ||
    (input.agent === 'antigravity' && input.initialization === 'no-inference');
  const verdict = probeSandbox
    ? (preflightedSandbox ?? (await probeHostProcessSandbox(m)))
    : undefined;
  if (needsSandbox && verdict !== undefined && !verdict.available) {
    assertSandboxProbeAvailable(verdict);
  }
  assertInferenceFreeCreate(
    { ...input, runtime },
    verdict === undefined ? {} : { processSandboxAvailable: verdict.available },
  );
}

export async function createNativeBootstrap(
  m: MachineConfig,
  input: CreateManagedInput,
  operation: NativeBootstrapOperation,
  opts: {
    preflighted?: boolean;
    preflightedSandbox?: ProcessSandboxProbeResult;
    signal?: AbortSignal | undefined;
    timeoutMs?: number | undefined;
    chatEnabled?: boolean | undefined;
    appNamespace?: string | undefined;
    sandbox?: SandboxPolicy | undefined;
    resourceLimits?: SessionResourceLimits | undefined;
  } = {},
): Promise<Session> {
  opts.signal?.throwIfAborted();
  const mergedInput: CreateManagedInput = {
    ...input,
    ...(opts.chatEnabled === undefined ? {} : { chatEnabled: opts.chatEnabled }),
    ...(opts.appNamespace === undefined ? {} : { appNamespace: opts.appNamespace }),
    ...(opts.sandbox === undefined ? {} : { sandbox: opts.sandbox }),
    ...(opts.resourceLimits === undefined ? {} : { resourceLimits: opts.resourceLimits }),
  };
  if (!opts.preflighted) {
    verifySessionProfile(m, mergedInput);
    const runtime = storedRuntime(mergedInput);
    await preflightCreateSandboxAndInference(
      m,
      mergedInput,
      runtime,
      opts.preflightedSandbox,
    );
    opts.signal?.throwIfAborted();
    verifyCreatePolicy(m, mergedInput);
    verifyDelegatedSession(
      SessionSchema.parse({
        ...sessionFields(mergedInput),
        uuid: mergedInput.registrationGeneration ?? randomUUID(),
      }),
    );
    await nativeDriver(sessionFields(mergedInput))?.preflight(
      m,
      mergedInput.flags,
      mergedInput.profile,
    );
    opts.signal?.throwIfAborted();
    await getProvider(mergedInput.agent).preflight(m, mergedInput.profile);
    opts.signal?.throwIfAborted();
  }
  if (
    findSession(loadSessions(m), mergedInput.name) ||
    loadPendingSessions(m).some((item) => item.session.name === mergedInput.name)
  ) {
    throw new Error(`'${mergedInput.name}' already exists`);
  }
  const generation = mergedInput.registrationGeneration ?? randomUUID();
  const pending = PendingSessionSchema.parse({
    generation,
    marker: `stitchmux_${generation}`,
    operation,
    session: sessionFields(mergedInput),
    createdAt: new Date().toISOString(),
    status: 'pending',
  });
  await reservePendingSession(m, pending);
  if (opts.signal?.aborted) {
    return rollbackPending(m, pending, abortErrorFrom(opts.signal));
  }
  try {
    await startBootstrapSession(m, pending);
  } catch (error) {
    const abortErr =
      error instanceof Error && error.name === 'AbortError'
        ? error
        : opts.signal?.aborted
          ? abortErrorFrom(opts.signal)
          : null;
    if (abortErr !== null) return rollbackPending(m, pending, abortErr);
    return rollbackPending(
      m,
      pending,
      new Error(`Native ${operation.kind} bootstrap could not start: ${String(error)}`, {
        cause: error,
      }),
    );
  }
  const waitMs =
    opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : m.codexCorrelationTimeoutMs + 1_000;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const ready = findSession(loadSessions(m), pending.session.name);
    if (ready?.registrationGeneration === generation) return ready;
    if (ready)
      return rollbackPending(
        m,
        pending,
        'Session name was claimed by another create transaction',
      );
    if (opts.signal?.aborted)
      return rollbackPending(m, pending, abortErrorFrom(opts.signal));
    const current = loadPendingSessions(m).find((item) => item.generation === generation);
    if (!current) {
      const rebound = findSession(loadSessions(m), pending.session.name);
      if (rebound?.registrationGeneration === generation) return rebound;
      if (rebound)
        return rollbackPending(
          m,
          pending,
          'Session name was claimed by another create transaction',
        );
      const block = readLifecycleBlock(m, pending.session.name);
      const error =
        block?.generation === generation
          ? block.error
          : `Native ${operation.kind} bootstrap disappeared before promotion`;
      return rollbackPending(m, pending, error);
    }
    if (current.status === 'blocked')
      return rollbackPending(m, pending, current.error ?? 'Native bootstrap blocked');
    const remaining = Math.max(0, deadline - Date.now());
    await sleepWithSignal(Math.min(50, remaining), opts.signal);
  }
  const lateReady = findSession(loadSessions(m), pending.session.name);
  if (lateReady?.registrationGeneration === generation) return lateReady;
  if (opts.signal?.aborted)
    return rollbackPending(m, pending, abortErrorFrom(opts.signal));
  return rollbackPending(m, pending, `Native ${operation.kind} correlation timed out`);
}

function externalCodexName(
  m: MachineConfig,
  dir: string,
  threadId: string,
  wantName?: string,
): string {
  const sessions = loadSessions(m);
  const base = wantName ?? `cc-${basename(dir)}`;
  if (
    !findSession(sessions, base) &&
    !loadPendingSessions(m).some((item) => item.session.name === base)
  )
    return base;
  return `${base}-${threadId.slice(0, 4)}`;
}

export async function adoptCodexThread(
  m: MachineConfig,
  dir: string,
  threadId: string,
  wantName?: string,
): Promise<Session> {
  return createNativeBootstrap(
    m,
    {
      name: externalCodexName(m, dir, threadId, wantName),
      dir,
      agent: 'codex',
      flags: [],
      router: false,
    },
    { kind: 'adopt', sourceThreadId: threadId },
  );
}

export async function forkCodexThread(
  m: MachineConfig,
  dir: string,
  sourceThreadId: string,
  wantName?: string,
): Promise<Session> {
  return createNativeBootstrap(
    m,
    {
      name: externalCodexName(m, dir, sourceThreadId, wantName),
      dir,
      agent: 'codex',
      flags: [],
      router: false,
    },
    { kind: 'fork', sourceThreadId },
  );
}

/** Shared transactional create path for CLI and TUI. */
export async function createManagedSession(
  m: MachineConfig,
  input: CreateManagedInput,
  opts: { preflightedSandbox?: ProcessSandboxProbeResult } = {},
): Promise<Session> {
  verifySessionProfile(m, input);
  const runtime = storedRuntime(input);
  await preflightCreateSandboxAndInference(m, input, runtime, opts.preflightedSandbox);
  verifyCreatePolicy(m, input);
  verifyDelegatedSession(
    SessionSchema.parse({
      ...sessionFields(input),
      uuid: input.registrationGeneration ?? randomUUID(),
    }),
  );
  const fields = sessionFields(input);
  if (
    fields.sandbox !== undefined &&
    (!hasNativeRuntime(fields) || fields.agent === 'custom')
  ) {
    throw refusals.errors.PRECONDITION_FAILED({
      message:
        fields.agent === 'custom'
          ? 'OS process sandbox is not supported for the custom runtime'
          : 'OS process sandbox requires a native runtime',
    });
  }
  if (fields.runtime !== undefined && !runtimeModeIsValid(fields.agent, fields.runtime))
    throw new Error(`${fields.agent} has no ${fields.runtime} runtime`);
  // Asked of the host, not derived from the agent's name: whether a mode is enabled here is what
  // `runtimeAvailability` answers, and it distinguishes "not enabled" from "not installed".
  if (
    fields.runtime !== undefined &&
    (await runtimeAvailability(m, fields.agent, fields.runtime)).reason ===
      'runtime-not-enabled'
  )
    throw refusals.errors.PRECONDITION_FAILED({
      message: 'The native Claude runtime is not enabled on this host',
    });
  if (fields.runtime === undefined && runtimeModes[fields.agent].interactive === null)
    throw new Error('This provider requires a native runtime');
  if (!hasNativeRuntime(fields) && usesDirectHost(m)) {
    throw refusals.errors.PRECONDITION_FAILED({
      message:
        'Interactive terminal sessions require tmux (tmux-not-configured); choose a native runtime or configure tmuxBin',
    });
  }
  await nativeDriver(fields)?.preflight(m, input.flags, input.profile);
  if (fields.agent === 'custom')
    customModel(prepareCustomHost(m, fields).config, fields.modelSelection);
  await getProvider(input.agent).preflight(m, input.profile);
  if (
    findSession(loadSessions(m), input.name) ||
    loadPendingSessions(m).some((item) => item.session.name === input.name)
  ) {
    throw new Error(`'${input.name}' already exists`);
  }
  // Everything except an interactive Claude session comes up through the native bootstrap, which
  // pins a provider continuation before the session is registered. Stated as the one exception it
  // is, rather than as a list of the agents that are not it.
  return fields.agent === 'claude' && !hasNativeRuntime(fields)
    ? createClaude(m, input)
    : createNativeBootstrap(m, input, { kind: 'create' }, { preflighted: true });
}
