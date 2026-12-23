import { stableJson } from '../agent/launch/launchInputs.ts';
import { blockingInbound } from '../chat/inboundHold.ts';
import { verifyManagedLaunchRecipe } from '../config/launchRecipes.ts';
import { validateModelSelection } from '../config/modelSelection.ts';
import { modelSelectionFlags } from '../config/modelSelectionFlags.ts';
import { NativeForkSourceSchema } from '../context/fork.ts';
import { type NativeForkRequest, NativeForkRequestSchema } from '../context/schema.ts';
import { assertNoContextMutation, nativeId } from '../context/store.ts';
import { verifyApplicationPolicy } from '../policy/resolve.ts';
import { withNativeAdmission } from '../runtime/admission.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { throwIfInactiveNativeSession } from '../runtime/inactiveRefusal.ts';
import { readRuntimeInput } from '../runtime/input.ts';
import { readSelection } from '../runtime/selection.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { type createManagedSession, createNativeBootstrap } from '../session/create.ts';
import type { ChatPrincipal, MachineConfig } from '../types.ts';
import { loadCreateReceipts, normalizeWorkspace } from './createReceipts.ts';
import { createControlSession } from './lifecycle.ts';
import { refusals } from './schema/refusals.ts';
import { controlTarget } from './target.ts';

/** One create journal reserves the destination before its own native server forks the source. */
export async function forkControlSession(
  m: MachineConfig,
  raw: NativeForkRequest,
  signal: AbortSignal,
  principal?: ChatPrincipal,
  create?: typeof createManagedSession,
  validateSelection: typeof validateModelSelection = validateModelSelection,
) {
  const input = NativeForkRequestSchema.parse(raw);
  const sourceTarget = input.target;
  const source = controlTarget(m, sourceTarget, principal);
  if (source.delegation !== undefined)
    throw refusals.errors.DELEGATION_REFUSED({
      message: 'Delegated children must use narrowed create',
    });
  return withNativeAdmission(m, source, async () => {
    const current = controlTarget(m, sourceTarget);
    const targetWorkspace =
      input.workspace === undefined ? current.dir : normalizeWorkspace(input.workspace);
    const accepted = loadCreateReceipts(m).find(
      (row) => row.requestId === input.requestId,
    );
    if (
      accepted !== undefined &&
      (accepted.forkSource === undefined ||
        accepted.forkSource.registration !== current.registrationGeneration ||
        accepted.forkSource.registration !== input.registrationGeneration ||
        accepted.forkSource.generation !== input.generation ||
        accepted.name !== input.name ||
        accepted.workspace !== targetWorkspace ||
        stableJson(accepted.forkSource.target) !== stableJson(sourceTarget))
    )
      throw refusals.errors.IDEMPOTENCY_CONFLICT({
        message: 'Native fork source changed',
      });
    if (accepted === undefined) assertNoContextMutation(m, current);
    const status = readManagedRuntimeStatus(m, current);
    if (accepted === undefined) {
      if (current.registrationGeneration !== input.registrationGeneration)
        throw refusals.errors.IDENTITY_MISMATCH({
          message: 'Native fork source generation changed',
        });
      throwIfInactiveNativeSession(m, current, status);
      if (status.snapshot?.generation !== input.generation)
        throw refusals.errors.IDENTITY_MISMATCH({
          message: 'Native fork source generation changed',
        });
      if (
        !current.registrationGeneration ||
        !nativeId(current) ||
        status.status !== 'live' ||
        !status.snapshot ||
        status.snapshot.state !== 'idle' ||
        status.snapshot.turn?.status === 'inProgress' ||
        status.snapshot.pendingRequests.length !== 0
      )
        throw refusals.errors.FORK_BUSY({
          message: 'Native source must be idle before fork',
        });
    }
    const pendingInput = readRuntimeInput(m, current);
    if (
      accepted === undefined &&
      (blockingInbound(m, current, Date.now()).length !== 0 ||
        (pendingInput !== null && pendingInput.phase !== 'accepted'))
    )
      throw refusals.errors.FORK_BUSY({
        message: 'Native source has accepted input pending',
      });
    // Asked of the declared capability, not of a list of runtime names: the capability is what the
    // control plane answers `runtime.list` with, and a name list beside it is a second answer that
    // goes stale the moment a runtime gains the operation.
    const caps = runtimeCapabilities(current);
    if (!caps.fork)
      throw refusals.errors.UNSUPPORTED({
        message:
          current.agent === 'opencode' && current.sandbox !== undefined
            ? 'Native fork is unavailable for sandboxed OpenCode sessions'
            : 'Native fork is unavailable for this runtime',
      });
    if (targetWorkspace !== current.dir && !caps.forkWorkspace)
      throw refusals.errors.UNSUPPORTED({
        message: 'Native fork into a different workspace is unavailable for this runtime',
      });
    const sourceIdentity =
      accepted?.forkSource ??
      NativeForkSourceSchema.parse({
        target: sourceTarget,
        registration: current.registrationGeneration,
        generation: status.snapshot?.generation,
        nativeId: nativeId(current),
        turnId: status.snapshot?.turn?.id ?? null,
        // The retained store holds only a selection somebody CHANGED; a session running its
        // admission default has none there, and reading only that store called every such session
        // unforkable. The snapshot's own selection is what the session is actually running.
        selection:
          readSelection(m, current)?.options ?? status.snapshot?.nativeSelection?.options,
      });
    if (sourceIdentity.selection === undefined)
      throw refusals.errors.FORK_UNAVAILABLE({
        message: 'Native source selection is unavailable',
      });
    const sourceLaunch = accepted ?? current;
    const modelFlags = modelSelectionFlags(sourceLaunch.modelSelection);
    const flags =
      modelFlags.length > 0 &&
      stableJson(sourceLaunch.flags.slice(-modelFlags.length)) === stableJson(modelFlags)
        ? sourceLaunch.flags.slice(0, -modelFlags.length)
        : [...sourceLaunch.flags];
    const launch = {
      flags,
      ...(sourceLaunch.envFile === undefined ? {} : { envFile: sourceLaunch.envFile }),
      ...(sourceLaunch.profile === undefined ? {} : { profile: sourceLaunch.profile }),
      ...(sourceLaunch.launchRecipe === undefined
        ? {}
        : { launchRecipe: sourceLaunch.launchRecipe }),
      ...(sourceLaunch.sandbox === undefined ? {} : { sandbox: sourceLaunch.sandbox }),
      ...(sourceLaunch.sandboxUnixSockets === undefined
        ? {}
        : { sandboxUnixSockets: sourceLaunch.sandboxUnixSockets }),
      ...(sourceLaunch.resourceLimits === undefined
        ? {}
        : { resourceLimits: sourceLaunch.resourceLimits }),
      ...(sourceLaunch.applicationPolicy === undefined
        ? {}
        : { applicationPolicy: sourceLaunch.applicationPolicy }),
    };
    const policySession = {
      ...current,
      ...launch,
      dir: targetWorkspace,
      flags: sourceLaunch.flags,
      ...(sourceLaunch.modelSelection === undefined
        ? {}
        : { modelSelection: sourceLaunch.modelSelection }),
    };
    verifyManagedLaunchRecipe(m, policySession);
    if (launch.applicationPolicy !== undefined)
      verifyApplicationPolicy(m, current.agent, launch.applicationPolicy);
    const forkSelection = sourceIdentity.selection;
    const forkEffort = 'effort' in forkSelection ? forkSelection.effort : undefined;
    const forkModelSelection = accepted?.modelSelection ?? {
      ...forkSelection.model,
      ...(forkEffort === undefined ? {} : { effort: forkEffort }),
    };
    return createControlSession(
      m,
      {
        requestId: input.requestId,
        name: input.name,
        workspace: accepted?.workspace ?? targetWorkspace,
        runtime: current.agent,
        // The destination must run the SAME execution mode as its source: a fork of a native
        // conversation created as an interactive session would point a pane at a conversation
        // nothing is writing.
        ...(current.agent === 'claude' &&
        (current.runtime === 'native' || current.runtime === 'tui')
          ? { mode: current.runtime }
          : {}),
        flags: [],
        modelSelection: forkModelSelection,
        ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
        ...(principal?.kind === 'app-grant'
          ? { appNamespace: principal.appNamespace }
          : current.appNamespace === undefined
            ? {}
            : { appNamespace: current.appNamespace }),
      },
      signal,
      create ??
        ((machine, destination, opts) =>
          createNativeBootstrap(
            machine,
            destination,
            { kind: 'fork', sourceThreadId: current.uuid },
            opts,
          )),
      validateSelection,
      { source: sourceIdentity, launch },
      principal,
    );
  });
}
