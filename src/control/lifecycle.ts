import { dirname } from 'node:path';
import { selectAntigravityProfile } from '../agent/antigravity/namedProfiles.ts';
import { selectClaudeProfile } from '../agent/claude/namedProfiles.ts';
import { customModel, prepareCustomHost } from '../agent/custom/host.ts';
import { preflightOpenCode } from '../agent/opencode/server.ts';
import {
  OpenCodeVersionError,
  openCodeVersionRefusal,
} from '../agent/opencode/version.ts';
import { inheritAttachmentPins } from '../attachments/pins.ts';
import { managedPeer } from '../chat/identity.ts';
import { keptProfileName } from '../config/claudeProfileSchema.ts';
import { resolveControlLaunchRecipe } from '../config/launchRecipes.ts';
import { validateModelSelection } from '../config/modelSelection.ts';
import { modelSelectionFlags } from '../config/modelSelectionFlags.ts';
import { prepareNativeFork } from '../context/fork.ts';
import { requireApplicationAuthority } from '../delegation/application.ts';
import { readDelegationEvidence } from '../delegation/evidence.ts';
import { resolveDelegation } from '../delegation/resolve.ts';
import { stopDelegationRequest } from '../delegation/stopRecord.ts';
import { sessionApplicationPolicy } from '../policy/projection.ts';
import { resolveApplicationPolicy } from '../policy/resolve.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { recordRuntimeDiagnostic } from '../runtime/diagnostics.ts';
import {
  envOverlayFingerprint,
  migrateEnvOverlay,
  writeEnvOverlay,
} from '../runtime/envOverlay.ts';
import {
  mcpOverlayFingerprint,
  migrateMcpOverlay,
  writeMcpOverlay,
} from '../runtime/mcpOverlay.ts';
import { resolveRuntimeMode } from '../runtime/modes.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { privateRuntimeDirectory } from '../runtime/store.ts';
import { createManagedSession } from '../session/create.ts';
import { loadPendingSessions } from '../session/pending.ts';
import { clearProvisionalSessionOverlays } from '../session/registrationState.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import type { ChatPrincipal, MachineConfig } from '../types.ts';
import { LOCK_TIMEOUT_MS, withLock } from '../util/lock.ts';
import { log } from '../util/log.ts';
import {
  assertCreateSessionMatchesReceipt,
  type CreateInput,
  type CreateRow,
  CreateRowSchema,
  evictFailedReceiptForCapacity,
  type ForkAdmission,
  fingerprint,
  loadCreateReceipts,
  MAX_CREATE_RECEIPTS,
  matchingSession,
  normalizeWorkspace,
  preflightCreateInference,
  requestLockPath,
  resolveCreateExecutionPolicy,
  saveCreateReceipts,
  storeLockPath,
  updateCreateReceipt,
} from './createReceipts.ts';
import {
  requireActiveAppGrant,
  resolveAppNamespaceForCreate,
  resolveGrantExecutionPolicy,
  sessionVisibleToGrant,
} from './grants/policy.ts';
import { validateCreateModelSelection } from './modelPreflight.ts';
import { parseAndAuthorizeSessionOverlays } from './overlayAdmission.ts';
import { refusals } from './schema/refusals.ts';
import { controlTarget } from './target.ts';

/**
 * Name a duplicate-session conflict only when the caller can already observe the existing session.
 * Out-of-scope App Grant sessions stay behind the generic refusal message (zero existence oracle).
 */
function visibleDuplicateSessionMessage(
  m: MachineConfig,
  name: string,
  principal?: ChatPrincipal,
): string | null {
  const existing = findSession(loadSessions(m), name);
  if (existing === undefined) return null;
  if (principal?.kind === 'app-grant') {
    const grant = requireActiveAppGrant(m, principal);
    if (grant !== null && !sessionVisibleToGrant(grant, existing)) return null;
  }
  return `Session '${name}' already exists`;
}

function isDuplicateNameError(error: unknown, name: string): boolean {
  return error instanceof Error && error.message === `'${name}' already exists`;
}

export async function createControlSession(
  m: MachineConfig,
  input: CreateInput,
  signal: AbortSignal,
  create: typeof createManagedSession = createManagedSession,
  validateSelection: typeof validateModelSelection = validateModelSelection,
  fork?: ForkAdmission,
  principal?: ChatPrincipal,
) {
  const runtime = input.runtime ?? 'codex';
  // The execution mode this create will actually use, resolved once so the capability checks below
  // ask about the session that will exist rather than about the agent family in general.
  const mode = resolveRuntimeMode(runtime, input.mode);
  const preflightedSandbox = await preflightCreateInference({
    m,
    agent: runtime,
    mode,
    initialization: input.initialization,
    delegation: input.delegation,
    modelSelection: input.modelSelection,
    signal,
  });
  const workspace = normalizeWorkspace(input.workspace);
  if (runtime !== 'codex' && (input.flags?.length ?? 0) > 0)
    throw refusals.errors.INVALID_INPUT({
      message: 'This runtime requires typed configuration without caller flags',
    });
  if (input.modelSelection !== undefined && (input.flags?.length ?? 0) > 0)
    throw refusals.errors.INVALID_INPUT({
      message: 'Typed model selection cannot carry caller flags',
    });
  const resolved =
    fork?.launch ??
    resolveControlLaunchRecipe(
      m,
      workspace,
      input.launchRecipe,
      input.flags ?? [],
      runtime,
    );
  const grantPolicy = resolveGrantExecutionPolicy(m, principal);
  const managedParent =
    input.delegation?.parent.target.kind === 'managed'
      ? findSession(loadSessions(m), input.delegation.parent.target.session)
      : undefined;
  const execPolicy = await resolveCreateExecutionPolicy({
    m,
    agent: runtime,
    mode,
    delegated: input.delegation !== undefined,
    recipeSandbox: resolved.sandbox,
    recipeUnixSockets: resolved.sandboxUnixSockets,
    recipeLimits: resolved.resourceLimits,
    grantSandbox: grantPolicy.sandbox,
    grantLimits: grantPolicy.resourceLimits,
    parentSandbox: managedParent?.sandbox,
    parentLimits: managedParent?.resourceLimits,
    preflightedSandbox,
    signal,
  });
  if (
    input.modelSelection !== undefined &&
    !runtimeCapabilities({ agent: runtime, runtime: mode }).modelSelection
  )
    throw refusals.errors.UNSUPPORTED({
      message: 'Model selection is provider-owned for this runtime',
    });
  if (
    input.modelSelection?.effort !== undefined &&
    runtime !== 'antigravity' &&
    runtime !== 'claude' &&
    runtime !== 'codex'
  )
    throw refusals.errors.UNSUPPORTED({
      message: 'Model effort selection is unavailable for this runtime',
    });
  const { mcpServers, environment } = parseAndAuthorizeSessionOverlays(
    m,
    { agent: runtime, runtime: mode, delegation: input.delegation },
    principal,
    { mcpServers: input.mcpServers, environment: input.environment },
  );
  let modelSelection = input.modelSelection;
  // Pin the provider's published default alias for a new delegated Claude conversation.
  // An unspecified native choice cannot supply the typed selection needed by its first input.
  if (
    runtime === 'claude' &&
    input.delegation !== undefined &&
    modelSelection === undefined
  )
    modelSelection = { provider: 'claude', model: 'default' };
  if (runtime === 'custom') {
    if (input.applicationPolicy !== undefined)
      throw refusals.errors.UNSUPPORTED({
        message: 'Custom composition is owned by its launch recipe',
      });
    try {
      const host = prepareCustomHost(m, { dir: workspace, ...resolved });
      modelSelection = customModel(host.config, input.modelSelection).selection;
    } catch (error) {
      await recordRuntimeDiagnostic(m, null, 'custom-create-preflight', error);
      throw refusals.errors.LAUNCH_RECIPE_UNAVAILABLE({
        message: 'Launch recipe is unavailable',
      });
    }
  }
  const applicationPolicy =
    fork?.launch.applicationPolicy ??
    (input.applicationPolicy === undefined
      ? undefined
      : resolveApplicationPolicy(m, runtime, input.applicationPolicy).metadata);
  if (input.delegation?.parent.target.kind === 'application')
    requireApplicationAuthority(m, principal, {
      ...input.delegation.parent,
      target: input.delegation.parent.target,
    });
  const priorCreate = loadCreateReceipts(m).find(
    (row) => row.requestId === input.requestId,
  );
  const delegation =
    input.delegation === undefined
      ? undefined
      : (priorCreate?.delegation ??
        resolveDelegation(
          m,
          runtime,
          mode,
          workspace,
          input.requestId,
          input.delegation,
          principal,
        ));
  if (delegation?.applicationAuthority !== undefined && principal?.kind !== 'managed')
    requireApplicationAuthority(m, principal, delegation.applicationAuthority);
  if (
    delegation !== undefined &&
    (input.launchRecipe !== undefined ||
      input.profile !== undefined ||
      input.flags?.length ||
      input.applicationPolicy !== undefined)
  )
    throw refusals.errors.DELEGATION_REFUSED({
      message:
        'Delegated create requires typed execution policy without launch overrides',
    });
  const profileName =
    input.profile === undefined
      ? fork?.launch.profile?.name
      : keptProfileName(m, runtime, input.profile);
  const appNamespace = resolveAppNamespaceForCreate(
    m,
    principal,
    input.appNamespace,
    workspace,
    runtime,
    profileName,
  );
  if (priorCreate !== undefined && priorCreate.profile?.name !== profileName)
    throw refusals.errors.IDEMPOTENCY_CONFLICT({
      message: 'Create request profile changed',
    });
  if (profileName !== undefined && runtime !== 'claude' && runtime !== 'antigravity')
    throw refusals.errors.UNSUPPORTED({
      message: 'Named profiles are available for Claude and Antigravity only',
    });
  let profile = priorCreate?.profile ?? fork?.launch.profile;
  if (profileName !== undefined && profile === undefined) {
    try {
      profile =
        runtime === 'antigravity'
          ? selectAntigravityProfile(m, profileName)
          : selectClaudeProfile(m, runtime, profileName);
    } catch (error) {
      await recordRuntimeDiagnostic(
        m,
        null,
        runtime === 'antigravity'
          ? 'antigravity-profile-selection'
          : 'claude-profile-selection',
        error,
      );
      // The cause is in the runtime diagnostic just recorded; the refusal names the code only.
      throw refusals.errors.PROFILE_UNAVAILABLE({
        message: `The selected ${runtime === 'antigravity' ? 'Antigravity' : 'Claude'} profile is unavailable on this host`,
      });
    }
  }
  const canonical = {
    ...(delegation === undefined
      ? {}
      : { delegation, delegationRequest: input.delegation }),
    ...(input.initialization === 'no-inference'
      ? { initialization: input.initialization }
      : {}),
    name: input.name,
    workspace,
    flags: [
      ...resolved.flags,
      ...(runtime === 'codex' ? modelSelectionFlags(input.modelSelection) : []),
    ],
    // Codex omits `runtime` in the canonical request so omitted-runtime and explicit-codex retries
    // share the same idempotency fingerprint as existing rows in `create-requests.json`.
    ...(runtime === 'codex' ? {} : { runtime }),
    ...(resolved.envFile === undefined ? {} : { envFile: resolved.envFile }),
    ...(profile === undefined ? {} : { profile }),
    ...(resolved.launchRecipe === undefined
      ? {}
      : { launchRecipe: resolved.launchRecipe }),
    ...(modelSelection === undefined ? {} : { modelSelection }),
    ...(applicationPolicy === undefined ? {} : { applicationPolicy }),
    // Part of the canonical request, so an identical retry matches and a request for a DIFFERENT
    // mode is a different request rather than a silent reuse of the accepted one.
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    ...(appNamespace === undefined ? {} : { appNamespace }),
    ...(execPolicy.sandbox === undefined ? {} : { sandbox: execPolicy.sandbox }),
    ...(execPolicy.sandboxUnixSockets === undefined
      ? {}
      : { sandboxUnixSockets: execPolicy.sandboxUnixSockets }),
    ...(execPolicy.resourceLimits === undefined
      ? {}
      : { resourceLimits: execPolicy.resourceLimits }),
    ...(fork === undefined ? {} : { forkSource: fork.source }),
  };
  const fingerprintInput = {
    ...canonical,
    ...(mcpServers === undefined
      ? {}
      : { mcpOverlayDigest: mcpOverlayFingerprint(mcpServers) }),
    ...(environment === undefined
      ? {}
      : { envOverlayDigest: envOverlayFingerprint(environment) }),
  };
  const digest = fingerprint(fingerprintInput);
  const accepted = loadCreateReceipts(m).find((row) => row.requestId === input.requestId);
  if (accepted !== undefined && accepted.fingerprint !== digest)
    throw refusals.errors.IDEMPOTENCY_CONFLICT({
      message: 'Create request payload changed',
    });
  if (
    accepted === undefined &&
    runtime === 'opencode' &&
    create === createManagedSession &&
    m.opencodeBin !== undefined
  ) {
    try {
      preflightOpenCode(m);
    } catch (error) {
      if (error instanceof OpenCodeVersionError) {
        throw openCodeVersionRefusal(error);
      }
      throw error;
    }
  }
  if (accepted === undefined && modelSelection !== undefined) {
    await validateCreateModelSelection(m, {
      runtime,
      workspace,
      modelSelection,
      resolved,
      profile,
      environment,
      sandbox: execPolicy.sandbox,
      sandboxUnixSockets: execPolicy.sandboxUnixSockets,
      validateCodexSelection: validateSelection,
      signal,
    });
  }
  privateRuntimeDirectory(dirname(storeLockPath(m)));
  return withLock(
    requestLockPath(m, input.requestId),
    async () => {
      let row!: CreateRow;
      let duplicate = false;
      await withLock(
        storeLockPath(m),
        async () => {
          const nowMs = Date.now();
          const rows = loadCreateReceipts(m, nowMs);
          const found = rows.find((item) => item.requestId === input.requestId);
          if (found) {
            if (found.fingerprint !== digest)
              throw refusals.errors.IDEMPOTENCY_CONFLICT({
                message: 'Create request payload changed',
              });
            row = found;
            duplicate = true;
            return;
          }
          const available = evictFailedReceiptForCapacity(rows);
          if (available.length >= MAX_CREATE_RECEIPTS)
            throw refusals.errors.CREATE_CAPACITY({
              message: 'Managed create receipt capacity reached',
            });
          const now = new Date(nowMs).toISOString();
          row = CreateRowSchema.parse({
            requestId: input.requestId,
            fingerprint: digest,
            generation: crypto.randomUUID(),
            ...canonical,
            status: 'pending',
            threadId: null,
            error: null,
            createdAt: now,
            updatedAt: now,
          });
          await saveCreateReceipts(m, [...available, row]);
        },
        'control create receipt',
        LOCK_TIMEOUT_MS,
        signal,
      );
      signal.throwIfAborted();
      if (row.status === 'failed') {
        const duplicateMessage =
          row.error === `Error: '${row.name}' already exists` ||
          row.error === `'${row.name}' already exists`
            ? visibleDuplicateSessionMessage(m, row.name, principal)
            : null;
        throw refusals.errors.CREATE_FAILED({
          message: duplicateMessage ?? 'Managed session create failed',
        });
      }
      let session = matchingSession(m, row);
      if (row.status === 'complete' && session === null)
        throw refusals.errors.IDENTITY_MISMATCH({
          message: 'The accepted managed registration no longer exists',
        });
      if (session === null) {
        const pending = loadPendingSessions(m).some(
          (item) => item.generation === row.generation,
        );
        if (!pending) {
          try {
            const agent = row.runtime ?? 'codex';
            const provisionalOverlay = {
              name: row.name,
              uuid: row.generation,
              registrationGeneration: row.generation,
            };
            if (mcpServers !== undefined)
              await writeMcpOverlay(m, provisionalOverlay, mcpServers);
            if (environment !== undefined)
              await writeEnvOverlay(m, provisionalOverlay, environment);
            if (row.forkSource !== undefined)
              await prepareNativeFork(m, row.generation, row.forkSource);
            const abortDelegatedCreate = () => {
              if (row.delegation !== undefined)
                stopDelegationRequest(m, row.requestId, row.requestId, 'create-aborted');
            };
            signal.addEventListener('abort', abortDelegatedCreate, { once: true });
            try {
              if (signal.aborted) abortDelegatedCreate();
              const preflightedCreateSandbox =
                execPolicy.sandboxVerdict ?? preflightedSandbox;
              session = await create(
                m,
                {
                  name: row.name,
                  dir: row.workspace,
                  agent,
                  flags: row.flags,
                  ...(row.delegation === undefined ? {} : { delegation: row.delegation }),
                  router: false,
                  ...(row.initialization === undefined
                    ? {}
                    : { initialization: row.initialization }),
                  // Claude is the only agent with a choice here; everything else has one mode, and an
                  // omitted request keeps the mode each agent has always been created with.
                  runtime: resolveRuntimeMode(agent, row.mode),
                  registrationGeneration: row.generation,
                  chatEnabled: true,
                  ...(row.envFile === undefined ? {} : { envFile: row.envFile }),
                  ...(row.profile === undefined ? {} : { profile: row.profile }),
                  ...(row.launchRecipe === undefined
                    ? {}
                    : { launchRecipe: row.launchRecipe }),
                  ...(row.modelSelection === undefined
                    ? {}
                    : { modelSelection: row.modelSelection }),
                  ...(row.appNamespace === undefined
                    ? {}
                    : { appNamespace: row.appNamespace }),
                  ...(row.sandbox === undefined ? {} : { sandbox: row.sandbox }),
                  ...(row.sandboxUnixSockets === undefined
                    ? {}
                    : { sandboxUnixSockets: row.sandboxUnixSockets }),
                  ...(row.resourceLimits === undefined
                    ? {}
                    : { resourceLimits: row.resourceLimits }),
                  ...(row.applicationPolicy === undefined
                    ? {}
                    : { applicationPolicy: row.applicationPolicy }),
                },
                preflightedCreateSandbox === undefined
                  ? undefined
                  : { preflightedSandbox: preflightedCreateSandbox },
              );
            } finally {
              signal.removeEventListener('abort', abortDelegatedCreate);
            }
          } catch (error) {
            session = matchingSession(m, row);
            if (session === null) {
              const message = String(error).slice(0, 512);
              if (error instanceof OpenCodeVersionError) {
                clearProvisionalSessionOverlays(m, {
                  name: row.name,
                  uuid: row.generation,
                  agent: row.runtime ?? runtime,
                  sandbox: row.sandbox,
                });
                await updateCreateReceipt(m, row.requestId, {
                  status: 'failed',
                  error: error.message,
                });
                log.error({
                  msg: 'managed control create refused for OpenCode preflight failure',
                  requestId: row.requestId,
                  reason: error.reason,
                  error: error.message,
                });
                throw openCodeVersionRefusal(error);
              }
              if (row.forkSource !== undefined) {
                log.error({
                  msg: 'managed native fork remains unresolved',
                  requestId: row.requestId,
                  error: message,
                });
                throw refusals.errors.FORK_PENDING({
                  message: 'Native fork is unresolved; retry the same request',
                });
              }
              clearProvisionalSessionOverlays(m, {
                name: row.name,
                uuid: row.generation,
                agent: row.runtime ?? runtime,
                sandbox: row.sandbox,
              });
              await updateCreateReceipt(m, row.requestId, {
                status: 'failed',
                error: message,
              });
              log.error({
                msg: 'managed control create failed',
                requestId: row.requestId,
                recipeId: row.launchRecipe?.id ?? null,
                error: message,
              });
              const duplicateMessage = isDuplicateNameError(error, row.name)
                ? visibleDuplicateSessionMessage(m, row.name, principal)
                : null;
              throw refusals.errors.CREATE_FAILED({
                message: duplicateMessage ?? 'Managed session create failed',
              });
            }
          }
        }
      }
      const deadline = Date.now() + m.codexCorrelationTimeoutMs + 1_000;
      while (session === null && Date.now() < deadline) {
        signal.throwIfAborted();
        await Bun.sleep(50);
        session = matchingSession(m, row);
      }
      if (session === null)
        throw refusals.errors.CREATE_PENDING({
          message: 'Create is still reconciling; retry the same request',
        });
      assertCreateSessionMatchesReceipt(session, row);
      signal.throwIfAborted();
      const ready = session;
      if (mcpServers !== undefined && ready.uuid !== row.generation) {
        await migrateMcpOverlay(
          m,
          {
            name: row.name,
            uuid: row.generation,
            registrationGeneration: row.generation,
          },
          ready,
        );
      }
      if (environment !== undefined && ready.uuid !== row.generation) {
        await migrateEnvOverlay(
          m,
          {
            name: row.name,
            uuid: row.generation,
            registrationGeneration: row.generation,
          },
          ready,
        );
      }
      if (row.forkSource !== undefined) {
        const source = controlTarget(m, row.forkSource.target);
        if (source.registrationGeneration !== row.forkSource.registration)
          throw refusals.errors.IDENTITY_MISMATCH({
            message: 'Native fork source registration changed',
          });
        await inheritAttachmentPins(m, source, ready, signal);
      }
      await updateCreateReceipt(m, row.requestId, {
        status: 'complete',
        threadId: ready.uuid,
      });
      const native =
        row.applicationPolicy === undefined ? null : readManagedRuntimeStatus(m, ready);
      return {
        ...(row.delegation === undefined
          ? {}
          : { delegation: readDelegationEvidence(m, session) }),
        requestId: row.requestId,
        target: managedPeer(m.rcPrefix, session),
        workspace: row.workspace,
        duplicate,
        registrationGeneration: row.generation,
        ...(row.profile === undefined ? {} : { profile: row.profile.name }),
        ...(row.launchRecipe === undefined ? {} : { launchRecipe: row.launchRecipe }),
        ...(row.modelSelection === undefined
          ? {}
          : { modelSelection: row.modelSelection }),
        ...sessionApplicationPolicy(m, session, row.applicationPolicy, native),
        ...(session.nativeSession === undefined
          ? {}
          : { nativeSession: session.nativeSession }),
        driverCapabilities: runtimeCapabilities(session),
        ...(row.appNamespace === undefined ? {} : { appNamespace: row.appNamespace }),
        ...(row.sandbox === undefined ? {} : { sandbox: row.sandbox }),
        ...(row.resourceLimits === undefined
          ? {}
          : { resourceLimits: row.resourceLimits }),
      };
    },
    'control create request',
    // The caller's deadline bounds the wait for both locks a create takes before it acts; the
    // receipt it writes after the session exists is not withdrawn by it, or a created session
    // would be left with a pending receipt.
    LOCK_TIMEOUT_MS,
    signal,
  );
}
