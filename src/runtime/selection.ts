import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { refusals } from '../control/schema/refusals.ts';
import { loadPendingRows } from '../session/pendingStore.ts';
import { loadReadyRows } from '../session/readyStore.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { log } from '../util/log.ts';
import { withNativeAdmission } from './admission.ts';
import {
  type AcceptedTurnOptions,
  AcceptedTurnOptionsSchema,
  type NativeTurnOptions,
} from './selectionSchema.ts';
import { managedRuntimeRoot } from './status.ts';
import {
  privateRuntimeDirectory,
  readPrivateJsonGeneration,
  readPrivateJsonState,
  removePrivateJsonIf,
} from './store.ts';

const ReceiptSchema = z
  .object({
    operationId: z.uuid(),
    fingerprint: z.string().length(64),
    result: AcceptedTurnOptionsSchema,
  })
  .strict();
const SelectionStoreSchema = z
  .object({
    registrationGeneration: z.uuid(),
    current: AcceptedTurnOptionsSchema,
    receipts: z.array(ReceiptSchema).max(256),
  })
  .strict();
const SELECTION_MAX_BYTES = 256 * 1024;
const selectionPath = (m: MachineConfig, s: Session) =>
  join(managedRuntimeRoot(m, s), 'selection.json');

type SelectionStore = z.infer<typeof SelectionStoreSchema>;

type SelectionStoreInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'current'; readonly store: SelectionStore }
  | { readonly kind: 'stale'; readonly store: SelectionStore }
  | { readonly kind: 'mismatch'; readonly store: SelectionStore }
  | { readonly kind: 'corrupt'; readonly error: Error };

function inspectSelectionStore(m: MachineConfig, s: Session): SelectionStoreInspection {
  const result = readPrivateJsonState(
    selectionPath(m, s),
    SelectionStoreSchema,
    SELECTION_MAX_BYTES,
  );
  if (result.status === 'missing') return { kind: 'missing' };
  if (result.status === 'invalid') {
    return {
      kind: 'corrupt',
      error: refusals.errors.SELECTION_UNAVAILABLE({
        message: 'Session selection is unavailable',
      }),
    };
  }
  const row = result.value;
  if (s.registrationGeneration === undefined) {
    return { kind: 'mismatch', store: row };
  }
  if (row.registrationGeneration !== s.registrationGeneration) {
    return { kind: 'stale', store: row };
  }
  if (row.current.options.runtime !== s.agent) {
    return { kind: 'mismatch', store: row };
  }
  return { kind: 'current', store: row };
}

/** Create-time model/flags remain immutable; this register only describes future StitchMux turns. */
function readStore(m: MachineConfig, s: Session): SelectionStore | null {
  const state = inspectSelectionStore(m, s);
  if (state.kind === 'missing') return null;
  if (state.kind === 'current') return state.store;
  if (state.kind === 'stale' || state.kind === 'mismatch') {
    throw refusals.errors.IDENTITY_MISMATCH({
      message: 'Session selection belongs to another registration',
    });
  }
  throw state.error;
}

export const readSelection = (m: MachineConfig, s: Session): AcceptedTurnOptions | null =>
  readStore(m, s)?.current ?? null;

/**
 * Fault-isolated read for multi-session snapshots (e.g. `ControlPublisher`): one stale or corrupt
 * `selection.json` never aborts publication for sibling sessions.
 */
export function readSelectionSafe(
  m: MachineConfig,
  s: Session,
): AcceptedTurnOptions | null {
  const state = inspectSelectionStore(m, s);
  if (state.kind === 'current') return state.store.current;
  if (state.kind === 'corrupt') {
    log.warn({
      msg: 'ignoring unreadable selection store',
      name: s.name,
      err: String(state.error),
    });
  } else if (state.kind === 'mismatch') {
    log.warn({
      msg: 'ignoring unreadable selection store',
      name: s.name,
      err: String(
        refusals.errors.IDENTITY_MISMATCH({
          message: 'Session selection belongs to another registration',
        }),
      ),
    });
  }
  return null;
}

function isActiveOrPendingRegistration(m: MachineConfig, s: Session): boolean {
  if (s.registrationGeneration === undefined) return false;
  if (
    loadReadyRows(m).some(
      (row) =>
        !row.archived &&
        row.name === s.name &&
        row.uuid === s.uuid &&
        row.registrationGeneration === s.registrationGeneration,
    )
  ) {
    return true;
  }
  return loadPendingRows(m).some(
    (row) =>
      row.session.name === s.name &&
      row.generation === s.registrationGeneration &&
      row.status !== 'blocked',
  );
}

export function hasStaleSelectionState(m: MachineConfig, s: Session): boolean {
  if (s.registrationGeneration === undefined) return false;
  const state = readPrivateJsonGeneration(
    selectionPath(m, s),
    SelectionStoreSchema,
    SELECTION_MAX_BYTES,
    (row) => row.registrationGeneration,
  );
  return (
    state.status === 'value' &&
    state.generation !== null &&
    state.generation !== s.registrationGeneration
  );
}

export function clearSelectionState(m: MachineConfig, s: Session): void {
  rmSync(selectionPath(m, s), { force: true });
}

/** Remove `selection.json` only when it parses as valid state belonging to another registration. */
export function clearStaleSelectionState(m: MachineConfig, s: Session): boolean {
  const currentGeneration = s.registrationGeneration;
  if (currentGeneration === undefined || !hasStaleSelectionState(m, s)) return false;
  return removePrivateJsonIf(
    selectionPath(m, s),
    SelectionStoreSchema,
    SELECTION_MAX_BYTES,
    (row) => row.registrationGeneration !== currentGeneration,
  ).removed;
}
/** Replay an operation only when its canonical request fingerprint matches. */
export function selectionReceipt(
  m: MachineConfig,
  s: Session,
  operationId: string,
  fingerprint: string,
): AcceptedTurnOptions | null {
  const store = readStore(m, s);
  const prior = store?.receipts.find((row) => row.operationId === operationId);
  if (prior !== undefined) {
    if (fingerprint !== prior.fingerprint)
      throw refusals.errors.IDEMPOTENCY_CONFLICT({
        message: 'Selection request changed',
      });
    return prior.result;
  }
  if ((store?.receipts.length ?? 0) >= 256)
    throw refusals.errors.JOURNAL_CAPACITY({
      message: 'Selection journal capacity reached',
    });
  return null;
}

/** Caller holds the shared native admission lock and has validated the catalog and live state. */
export async function writeSelection(
  m: MachineConfig,
  s: Session,
  value: AcceptedTurnOptions,
  operationId: string,
  fingerprint: string,
): Promise<void> {
  if (s.registrationGeneration === undefined)
    throw refusals.errors.UNSUPPORTED({ message: 'Managed registration is required' });
  const prior = readStore(m, s);
  const row = SelectionStoreSchema.parse({
    current: value,
    registrationGeneration: s.registrationGeneration,
    receipts: [...(prior?.receipts ?? []), { operationId, fingerprint, result: value }],
  });
  privateRuntimeDirectory(managedRuntimeRoot(m, s));
  await atomicWrite(selectionPath(m, s), JSON.stringify(row), 0o600);
}

/** The native admission response, not a catalog default, supplies the initial selection. */
export async function seedNativeSelection(
  m: MachineConfig,
  s: Session,
  options: NativeTurnOptions,
): Promise<void> {
  await withNativeAdmission(m, s, async () => {
    if (isActiveOrPendingRegistration(m, s)) {
      clearStaleSelectionState(m, s);
    }
    if (readStore(m, s) !== null) return;
    const row = SelectionStoreSchema.parse({
      registrationGeneration: s.registrationGeneration,
      current: { revision: 0, options },
      receipts: [],
    });
    privateRuntimeDirectory(managedRuntimeRoot(m, s));
    await atomicWrite(selectionPath(m, s), JSON.stringify(row), 0o600);
  });
}

/**
 * The turn options a session starts with before any turn has chosen its own: the model it was
 * created with (plus any create-time effort the caller explicitly requested) and, for Codex, the
 * collaboration mode its launch recipe names.
 *
 * Every native runtime has one — without Claude's, every control-plane message to a native Claude
 * session was refused before it reached the ledger, since `message.send` reads the current
 * selection first. When the caller did not specify `effort` at create time, none is invented here:
 * inventing one would apply a thinking budget nobody asked for to every turn.
 */
export function initialTurnOptions(
  s: Session,
  selection: NonNullable<Session['modelSelection']>,
): NativeTurnOptions {
  const model = { provider: selection.provider, model: selection.model };
  const effort = selection.effort === undefined ? {} : { effort: selection.effort };
  switch (s.agent) {
    case 'codex':
      return {
        runtime: 'codex',
        model,
        mode: s.launchRecipe?.collaborationMode ?? 'default',
        ...effort,
      };
    case 'opencode':
      return { runtime: 'opencode', model };
    case 'custom':
      return { runtime: 'custom', model };
    case 'claude':
      return { runtime: 'claude', model, ...effort };
    case 'antigravity':
      return { runtime: 'antigravity', model, ...effort };
  }
}
