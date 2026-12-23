import { AppError } from 'stitchkit';
import type {
  CodexControlConnection,
  CodexTurnInputPart,
} from 'stitchkit/agent-executor/codex';
import { stageCodexImages } from '../agent/codex/owned/images.ts';
import { isOwnedCodex } from '../agent/codex/owned/paths.ts';
import {
  type CodexControlConnectOptions,
  connectOwnedCodex,
} from '../agent/codex/owned/rpc.ts';
import { inspectNativeCodexInput } from '../agent/codex/pane.ts';
import { resolveMessageAttachments, withPinnedAttachments } from '../attachments/pins.ts';
import { requireCommunicationAuthorization } from '../chat/communicationAuthorization.ts';
import { formatChatInjection } from '../chat/format.ts';
import { chatPrincipalKey } from '../chat/identity.ts';
import { admitMessageOrigin } from '../chat/origin.ts';
import { refusals } from '../control/schema/refusals.ts';
import { requireApplicationInput } from '../delegation/application.ts';
import { withNativeAdmission } from '../runtime/admission.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { requestRuntimeSteer } from '../runtime/steer.ts';
import { usesDirectSessionHost } from '../session/hostKind.ts';
import { withSessionRegistryLock } from '../session/registryLock.ts';
import {
  capturePaneStyled,
  clientTypingRecently,
  setPaneInputEnabled,
} from '../tmux/tmux.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { probeAntigravitySteeringTurn, submitAntigravitySteer } from './antigravity.ts';
import { probeClaudeSteeringTurn, submitClaudeSteer } from './claude.ts';
import {
  requireNativeSteeringTurn,
  requireSteeringTurn,
  steeringTarget,
  validateSteeringImages,
} from './preflight.ts';
import {
  advanceSteeringOperation,
  isSteeringTerminal,
  priorSteering,
  probeSteeringTurn,
  type SteeringProbeOutcome,
} from './receipt.ts';
import {
  STEERING_LIMITS,
  type SteeringInput,
  SteeringInputSchema,
  type SteeringOperation,
  type SteeringReceipt,
  SteeringReceiptSchema,
  type SteeringSelector,
  SteeringSelectorSchema,
} from './schema.ts';
import {
  readSteeringJournal,
  steeringFailure,
  steeringFingerprint,
  writeSteeringJournal,
} from './store.ts';

export type SteeringCodexClient = Pick<
  CodexControlConnection,
  'readThread' | 'steerTurn' | 'listTurns' | 'close'
>;

export interface SteeringDependencies {
  connect: (
    m: MachineConfig,
    s: Pick<Session, 'name' | 'dir' | 'envFile'>,
    options?: CodexControlConnectOptions,
  ) => Promise<SteeringCodexClient>;
  readStatus: typeof readManagedRuntimeStatus;
  requestSteer?: typeof requestRuntimeSteer;
  typing: typeof clientTypingRecently;
  gate: typeof setPaneInputEnabled;
  capture: typeof capturePaneStyled;
  images: typeof validateSteeringImages;
  /** Asked under the locks, right before the turn is touched. Throws to refuse. */
  admit?: () => void;
}

export const steeringDependencies: SteeringDependencies = {
  connect: connectOwnedCodex,
  readStatus: readManagedRuntimeStatus,
  requestSteer: requestRuntimeSteer,
  typing: clientTypingRecently,
  gate: setPaneInputEnabled,
  capture: capturePaneStyled,
  images: validateSteeringImages,
};

async function safeSteering<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppError) throw error;
    return steeringFailure('STEERING_UNAVAILABLE');
  }
}

/**
 * Reconciles a non-terminal steering operation by probing the provider turn history OUTSIDE
 * `withSessionRegistryLock` and `withNativeAdmission`, then acquiring native admission only for
 * the short durable journal commit when facts actually advanced.
 */
async function reconcileUnlocked(
  m: MachineConfig,
  session: Session,
  principal: ChatPrincipal,
  selector: SteeringSelector,
  prior: SteeringOperation,
  signal: AbortSignal,
  deps: SteeringDependencies,
): Promise<SteeringReceipt> {
  if (isSteeringTerminal(prior.receipt)) return prior.receipt;
  let controls: SteeringCodexClient | null = null;
  let outcome: SteeringProbeOutcome | null = null;
  if (isOwnedCodex(session)) {
    try {
      controls = await deps.connect(m, session, { signal });
      outcome = await probeSteeringTurn(
        controls,
        session.uuid,
        prior.receipt.turnId,
        prior.receipt.clientUserMessageId,
        signal,
      );
    } catch {
      /* An absent or unreachable proof retains prior state; nothing is reinjected. */
    } finally {
      await controls?.close().catch(() => {
        // the connection is finished with; one that is already closed changes nothing
      });
    }
  } else if (session.agent === 'antigravity') {
    outcome = probeAntigravitySteeringTurn(m, session, prior, deps.readStatus);
  } else if (session.agent === 'claude') {
    outcome = await probeClaudeSteeringTurn(m, session, prior, deps.readStatus);
  }
  const nowIso = new Date().toISOString();
  const preview = advanceSteeringOperation(prior, outcome, nowIso);
  if (!preview.changed) return prior.receipt;
  return withNativeAdmission(m, session, async () => {
    const live = steeringTarget(m, selector, false);
    const journal = readSteeringJournal(m, live);
    const latest = priorSteering(journal, principal, selector.operationId);
    if (latest === null) return preview.operation.receipt;
    const applied = advanceSteeringOperation(latest, outcome, nowIso);
    if (!applied.changed) return latest.receipt;
    Object.assign(latest, applied.operation);
    writeSteeringJournal(m, live, journal);
    return latest.receipt;
  });
}

export async function steerNativeTurn(
  m: MachineConfig,
  principal: ChatPrincipal,
  raw: SteeringInput,
  callerSignal: AbortSignal,
  deps: SteeringDependencies = steeringDependencies,
): Promise<SteeringReceipt> {
  const input = SteeringInputSchema.parse(raw);
  if (Buffer.byteLength(JSON.stringify(input)) > STEERING_LIMITS.requestBytes)
    return steeringFailure('TOO_LARGE');
  const signal = AbortSignal.any([
    callerSignal,
    AbortSignal.timeout(STEERING_LIMITS.deadlineMs),
  ]);
  const session = steeringTarget(m, input, false);
  return safeSteering(async () => {
    const outcome = await withNativeAdmission(m, session, () =>
      withSessionRegistryLock(m, async () => {
        signal.throwIfAborted();
        const live = steeringTarget(m, input, false);
        const attested = input.attribution;
        const authority = live.delegation?.applicationAuthority;
        if (authority && !attested)
          throw refusals.errors.DELEGATION_REFUSED({
            message: 'Application child input requires its attested message route',
          });
        let body = input.body;
        if (attested) {
          const origin = admitMessageOrigin(
            m,
            principal,
            attested.origin,
            'conversation',
          );
          if (origin.actor !== 'human')
            throw refusals.errors.ORIGIN_REFUSED({
              message: 'Steering requires human input',
            });
          requireCommunicationAuthorization(
            principal,
            origin,
            attested.communicationAuthorization,
          );
          if (authority)
            requireApplicationInput(
              m,
              principal,
              authority,
              attested.origin,
              attested.communicationAuthorization,
            );
          body = formatChatInjection({
            id: input.operationId,
            body,
            from: principal,
            origin,
            task: null,
            onBehalfOf: null,
          });
        }
        const journal = readSteeringJournal(m, live);
        const fingerprint = steeringFingerprint(principal, input);
        const prior = priorSteering(journal, principal, input.operationId, fingerprint);
        if (prior) return { kind: 'prior' as const, session: live, prior };
        if (journal.operations.length >= STEERING_LIMITS.operations)
          return steeringFailure('JOURNAL_CAPACITY');
        deps.admit?.();
        requireSteeringTurn(m, live, input, deps.readStatus);
        await deps.images(m, live, input, signal);
        const hasTerminal = isOwnedCodex(live) && !usesDirectSessionHost(m, live);
        if (hasTerminal && (await deps.typing(m, live.name, 3)))
          return steeringFailure('NOT_IDLE');
        const receipt = isOwnedCodex(live)
          ? await submit(
              m,
              live,
              principal,
              { ...input, body },
              signal,
              deps,
              journal,
              fingerprint,
            )
          : live.agent === 'claude'
            ? await submitClaudeSteer(
                m,
                live,
                principal,
                { ...input, body },
                signal,
                deps.readStatus,
                journal,
                fingerprint,
                deps.requestSteer ?? requestRuntimeSteer,
              )
            : live.agent === 'antigravity'
              ? await submitAntigravitySteer(
                  m,
                  live,
                  principal,
                  { ...input, body },
                  signal,
                  deps.readStatus,
                  journal,
                  fingerprint,
                  deps.requestSteer ?? requestRuntimeSteer,
                )
              : steeringFailure('UNSUPPORTED');
        return { kind: 'submitted' as const, receipt };
      }),
    );
    if (outcome.kind === 'submitted') return outcome.receipt;
    return reconcileUnlocked(
      m,
      outcome.session,
      principal,
      input,
      outcome.prior,
      signal,
      deps,
    );
  });
}

async function submit(
  m: MachineConfig,
  session: Session,
  principal: ChatPrincipal,
  input: SteeringInput,
  signal: AbortSignal,
  deps: SteeringDependencies,
  journal: ReturnType<typeof readSteeringJournal>,
  fingerprint: string,
) {
  let gated = false;
  const hasTerminal = !usesDirectSessionHost(m, session);
  const controls = await deps.connect(m, session, { signal });
  try {
    if (hasTerminal) {
      gated = await deps.gate(m, session.name, false);
      if (
        !gated ||
        inspectNativeCodexInput(await deps.capture(m, session.name, 40)).state !==
          'deliverable'
      )
        return steeringFailure('NOT_IDLE');
    }
    await requireNativeSteeringTurn(controls, input);
    await withPinnedAttachments(
      m,
      principal,
      input.target,
      input.operationId,
      input.images,
      async () => undefined,
      signal,
    );
    const attachments = await resolveMessageAttachments(
      m,
      session,
      input.operationId,
      input.images,
      signal,
    );
    const steerParts: CodexTurnInputPart[] = [];
    if (input.body.length > 0) steerParts.push({ type: 'text', text: input.body });
    for (const path of await stageCodexImages(session, attachments))
      steerParts.push({ type: 'localImage', path });
    requireSteeringTurn(m, session, input, deps.readStatus);
    signal.throwIfAborted();
    const operation: SteeringOperation = {
      fingerprint,
      principal: chatPrincipalKey(principal),
      phase: 'intent',
      reason: null,
      receipt: SteeringReceiptSchema.parse({
        protocol: 1,
        operationId: input.operationId,
        target: input.target,
        registrationGeneration: input.registrationGeneration,
        generation: input.generation,
        turnId: input.expectedTurnId,
        clientUserMessageId: `steer:${input.operationId}`,
        state: 'uncertain',
        recorded: false,
        recordedAt: null,
        turnSettled: false,
        observedAt: new Date().toISOString(),
      }),
    };
    journal.operations.push(operation);
    writeSteeringJournal(m, session, journal);
    try {
      const response = await controls.steerTurn({
        threadId: session.uuid,
        expectedTurnId: input.expectedTurnId,
        clientId: operation.receipt.clientUserMessageId,
        input: steerParts,
      });
      if (response.turnId !== input.expectedTurnId)
        throw new Error('native-turn-mismatch');
      operation.phase = 'submitted';
    } catch {
      operation.phase = 'uncertain';
      operation.reason = 'native-acceptance-unresolved';
    }
    operation.receipt = {
      ...operation.receipt,
      state: operation.phase,
      recorded: false,
      recordedAt: null,
      turnSettled: false,
      observedAt: new Date().toISOString(),
    };
    writeSteeringJournal(m, session, journal);
    return operation.receipt;
  } catch (error) {
    if (error instanceof AppError) throw error;
    return steeringFailure('STEERING_UNAVAILABLE');
  } finally {
    try {
      if (gated) await deps.gate(m, session.name, true);
    } finally {
      await controls.close().catch(() => {
        // the connection is finished with; one that is already closed changes nothing
      });
    }
  }
}

export async function readNativeSteering(
  m: MachineConfig,
  principal: ChatPrincipal,
  raw: SteeringSelector,
  callerSignal: AbortSignal,
  deps: SteeringDependencies = steeringDependencies,
): Promise<{ operation: SteeringReceipt | null }> {
  const input = SteeringSelectorSchema.parse(raw);
  const signal = AbortSignal.any([
    callerSignal,
    AbortSignal.timeout(STEERING_LIMITS.deadlineMs),
  ]);
  return safeSteering(async () => {
    signal.throwIfAborted();
    const session = steeringTarget(m, input, false);
    const journal = readSteeringJournal(m, session);
    const prior = priorSteering(journal, principal, input.operationId);
    if (prior === null) return { operation: null };
    return {
      operation: await reconcileUnlocked(
        m,
        session,
        principal,
        input,
        prior,
        signal,
        deps,
      ),
    };
  });
}
