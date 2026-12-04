import { createHash } from 'node:crypto';
import { ExclusiveLockError } from 'stitchkit/files';
import type { z } from 'zod';
import { stableJson } from '../agent/launch/launchInputs.ts';
import { preparedOpenCodeChoices } from '../agent/opencode/catalog.ts';
import { managedPeer } from '../chat/identity.ts';
import { blockingInbound } from '../chat/inboundHold.ts';
import { assertNoContextMutation } from '../context/store.ts';
import { policyUnavailable } from '../policy/errors.ts';
import { verifyApplicationPolicy } from '../policy/resolve.ts';
import { withNativeAdmission } from '../runtime/admission.ts';
import { requireLiveNativeRuntime } from '../runtime/inactiveRefusal.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';

import {
  initialTurnOptions,
  readSelection,
  selectionReceipt,
  writeSelection,
} from '../runtime/selection.ts';
import {
  type AcceptedTurnOptions,
  modelSelectionLabel,
  type NativeTurnOptions,
} from '../runtime/selectionSchema.ts';
import {
  managedRuntimeRoot,
  nativeOwnerLockPath,
  readManagedRuntimeStatus,
} from '../runtime/status.ts';
import { privateRuntimeDirectory } from '../runtime/store.ts';
import type { MachineConfig, Session } from '../types.ts';
import { withLock } from '../util/lock.ts';
import { readControlModels } from './models.ts';
import { type ControlModel, ControlModelsReadSchema } from './schema/model.ts';
import { refusals } from './schema/refusals.ts';
import {
  type SelectionReadSchema,
  SelectionResultSchema,
  type SelectionUpdateSchema,
} from './schema/selection.ts';
import { controlTarget } from './target.ts';

/** Which catalog validates a selection: the live session's own, or its runtime's host catalog. */
type CatalogSource = 'session' | 'host';

export function exactNativeTarget(
  m: MachineConfig,
  input: z.output<typeof SelectionReadSchema>,
): Session {
  const session = controlTarget(m, input.target);
  if (!hasNativeRuntime(session) || session.archived)
    throw refusals.errors.UNSUPPORTED({
      message: 'An active managed native registration is required',
    });
  if (session.registrationGeneration !== input.registrationGeneration)
    throw refusals.errors.IDENTITY_MISMATCH({ message: 'Managed registration changed' });
  return session;
}

async function catalog(
  m: MachineConfig,
  s: Session,
  signal: AbortSignal,
  source: CatalogSource,
): Promise<ControlModel[]> {
  const rows: ControlModel[] = [];
  let cursor: string | null = null;
  // A stopped session has no live catalog of its own; the host catalog of its runtime and profile
  // lists what its next owner can open with.
  const profile =
    source === 'host' && (s.agent === 'claude' || s.agent === 'antigravity')
      ? s.profile?.name
      : undefined;
  for (let page = 0; page < 16; page++) {
    const result = await readControlModels(
      m,
      ControlModelsReadSchema.parse(
        source === 'session'
          ? { target: managedPeer(m.rcPrefix, s), cursor }
          : { runtime: s.agent, ...(profile === undefined ? {} : { profile }), cursor },
      ),
      signal,
    );
    rows.push(...result.data);
    if (result.nextCursor === null) return rows;
    if (result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  throw refusals.errors.PRECONDITION_FAILED({
    message: 'Model catalog exceeds the bounded selection window',
  });
}

export async function currentSelection(
  m: MachineConfig,
  s: Session,
  signal: AbortSignal,
): Promise<AcceptedTurnOptions> {
  signal.throwIfAborted();
  const retained = readSelection(m, s);
  if (retained !== null) return retained;
  const model = s.modelSelection;
  if (model === undefined)
    throw refusals.errors.PRECONDITION_FAILED({
      message: 'Initial native selection has not been observed',
    });
  return { revision: 0, options: initialTurnOptions(s, model) };
}

/**
 * Whether the catalog row offers the requested effort.
 *
 * Keyed on the field, not on a runtime: written as a `runtime === 'codex'` branch it let every
 * native Claude turn past, including a level on a model whose own row offers none. A row that lists
 * no efforts accepts no effort — that is what a model without the parameter reports.
 */
export function effortAccepted(
  row: { supportedReasoningEfforts?: readonly { reasoningEffort: string }[] | undefined },
  effort: string | undefined,
): boolean {
  if (effort === undefined) return true;
  return row.supportedReasoningEfforts?.some((item) => item.reasoningEffort === effort) === true;
}

export async function validateTurnOptions(
  m: MachineConfig,
  s: Session,
  options: NativeTurnOptions,
  signal: AbortSignal,
  images = false,
  source: CatalogSource = 'session',
): Promise<void> {
  if (options.runtime !== s.agent)
    throw refusals.errors.UNSUPPORTED({ message: 'Selection runtime differs from its session' });
  if (options.runtime === 'opencode' && s.applicationPolicy !== undefined) {
    const policy = verifyApplicationPolicy(m, 'opencode', s.applicationPolicy);
    if (policy.runtime !== 'opencode')
      policyUnavailable(policy.metadata.id, 'opencode-policy-required');
    if (options.agent !== undefined && options.agent !== policy.agent.name)
      policyUnavailable(policy.metadata.id, 'native-agent-selection-conflicts-with-policy');
  }
  const models = await catalog(m, s, signal, source);
  const row = models.find(
    (item) =>
      (item.model ?? item.id) === options.model.model &&
      (item.provider ?? 'openai') === options.model.provider,
  );
  // Two different answers, told apart: the catalog does not offer this key at all, or it offers it
  // and the row takes no image. One message for both sent a caller checking its request shape when
  // the request was fine and the model was simply the wrong one.
  const label = modelSelectionLabel(options.model);
  if (row === undefined)
    throw refusals.errors.UNSUPPORTED({
      message: `Model ${label} is absent from this runtime's catalog`,
    });
  if (images && !row.inputModalities.includes('image'))
    throw refusals.errors.UNSUPPORTED({ message: `Model ${label} does not accept image input` });
  if (!effortAccepted(row, 'effort' in options ? options.effort : undefined))
    throw refusals.errors.UNSUPPORTED({
      message: `Model ${label} does not offer the requested effort`,
    });
  if (options.runtime === 'opencode') {
    const choices = preparedOpenCodeChoices(m, s);
    if (
      (options.agent !== undefined && !choices.agents.includes(options.agent)) ||
      (options.variant !== undefined && !row.variants?.includes(options.variant))
    )
      throw refusals.errors.UNSUPPORTED({
        message: 'Requested native agent or variant is unavailable',
      });
  }
}

export function requireNativeIdle(m: MachineConfig, s: Session): void {
  assertNoContextMutation(m, s);
  const { snapshot } = requireLiveNativeRuntime(m, s, () =>
    refusals.errors.NOT_IDLE({ message: 'Native session is not between turns' }),
  );
  if (
    snapshot.state !== 'idle' ||
    snapshot.turn?.status === 'inProgress' ||
    snapshot.pendingRequests.length > 0 ||
    blockingInbound(m, s, Date.now()).length > 0
  )
    throw refusals.errors.NOT_IDLE({ message: 'Native session is not between turns' });
}

export async function readControlSelection(
  m: MachineConfig,
  input: z.output<typeof SelectionReadSchema>,
  signal: AbortSignal,
) {
  const session = exactNativeTarget(m, input);
  return SelectionResultSchema.parse({
    protocol: 1,
    registrationGeneration: input.registrationGeneration,
    current: await currentSelection(m, session, signal),
  });
}

export async function updateControlSelection(
  m: MachineConfig,
  input: z.output<typeof SelectionUpdateSchema>,
  signal: AbortSignal,
) {
  const session = exactNativeTarget(m, input);
  if (
    readManagedRuntimeStatus(m, session).status !== 'live' &&
    STOPPED_SELECTION_RUNTIMES.has(session.agent)
  ) {
    // The host catalog depends on no owner, and reading it can start the provider cold (seconds,
    // up to its request timeout). Read under the owner lock, it made an owner starting meanwhile —
    // a heal, `start` — wait longer than the owner waits for its lock and fail as a runtime error.
    // A retry of an applied change replays its receipt and needs no catalog.
    if (selectionReceipt(m, session, input.operationId, selectionFingerprint(input)) === null)
      await validateTurnOptions(m, session, input.options, signal, false, 'host');
    return withOwnerAbsent(m, session, signal, () =>
      applySelectionUpdate(m, input, signal, 'stopped'),
    );
  }
  return applySelectionUpdate(m, input, signal, 'live');
}

const selectionFingerprint = (input: z.output<typeof SelectionUpdateSchema>): string =>
  createHash('sha256').update(stableJson(input)).digest('hex');

/**
 * The runtimes whose selection may change while no owner runs: their owner holds the session's
 * owner lock for its whole life and opens the conversation with the stored selection, and a host
 * catalog describes what that owner can open with. A session whose remembered model the provider
 * retired never becomes live, so between-turns was the one moment its model could not be changed.
 */
const STOPPED_SELECTION_RUNTIMES: ReadonlySet<Session['agent']> = new Set([
  'claude',
  'antigravity',
  'opencode',
]);

/** How long a change waits for an exiting or failing owner to release the session. */
const OWNER_RELEASE_WAIT_MS = 5_000;

/**
 * Run `apply` holding the session's owner lock, taken before admission in the owner's own order. An
 * owner that is running and stays running refuses the change as `NOT_IDLE`: its turn defaults
 * change between turns through the live path, once it is live. `apply` only compares the revision
 * and writes; nothing slow runs under this lock.
 */
async function withOwnerAbsent<T>(
  m: MachineConfig,
  s: Session,
  signal: AbortSignal,
  apply: () => Promise<T>,
): Promise<T> {
  // The owner makes the directory private before it takes the lock; so does this, or the lock file
  // would create it world-readable and every later private read of it would refuse.
  privateRuntimeDirectory(managedRuntimeRoot(m, s));
  try {
    return await withLock(
      nativeOwnerLockPath(m, s),
      apply,
      'native runtime owner',
      OWNER_RELEASE_WAIT_MS,
      signal,
    );
  } catch (error) {
    if (error instanceof ExclusiveLockError && error.code === 'LOCK_TIMEOUT')
      throw refusals.errors.NOT_IDLE({
        message: 'Native session owner is running but not between turns',
      });
    throw error;
  }
}

async function applySelectionUpdate(
  m: MachineConfig,
  input: z.output<typeof SelectionUpdateSchema>,
  signal: AbortSignal,
  state: 'live' | 'stopped',
) {
  const session = exactNativeTarget(m, input);
  return withNativeAdmission(m, session, async () => {
    signal.throwIfAborted();
    exactNativeTarget(m, input);
    const fingerprint = selectionFingerprint(input);
    const prior = selectionReceipt(m, session, input.operationId, fingerprint);
    if (prior !== null) {
      return SelectionResultSchema.parse({
        protocol: 1,
        registrationGeneration: input.registrationGeneration,
        current: prior,
      });
    }
    if (state === 'live') requireNativeIdle(m, session);
    else assertNoContextMutation(m, session);
    const current = await currentSelection(m, session, signal);
    if (current.revision !== input.expectedRevision)
      throw refusals.errors.REVISION_CONFLICT({ message: 'Session selection changed' });
    // A stopped session's options were checked against the host catalog before the owner lock.
    if (state === 'live') await validateTurnOptions(m, session, input.options, signal);
    const result = SelectionResultSchema.parse({
      protocol: 1,
      registrationGeneration: input.registrationGeneration,
      current: { revision: current.revision + 1, options: input.options },
    });
    // Defaults and the retry receipt share one atomic record. No half-applied selection exists.
    await writeSelection(m, session, result.current, input.operationId, fingerprint);
    return result;
  });
}
