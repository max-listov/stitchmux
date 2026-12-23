import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { managedPeer } from '../chat/identity.ts';
import { SelectionUpdateSchema } from '../control/schema/selection.ts';
import { currentSelection, updateControlSelection } from '../control/selection.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import {
  type AcceptedTurnOptions,
  modelSelectionLabel,
  type NativeTurnOptions,
  NativeTurnOptionsSchema,
} from '../runtime/selectionSchema.ts';
import type { MachineConfig, Session } from '../types.ts';

/** What `restart --model/--effort` asks to change in the session's turn defaults. */
export interface TurnDefaultsChange {
  readonly model?: string;
  readonly effort?: string;
}

/**
 * The turn defaults after the change. A new model drops the old effort and variant — both are a
 * property of the model, and the old model's level is not a level the new one offers — unless the
 * caller names an effort for the new model; the provider stays the session's own.
 */
export function changedTurnOptions(
  current: NativeTurnOptions,
  change: TurnDefaultsChange,
): NativeTurnOptions {
  const next: Record<string, unknown> = { ...current };
  if (change.model !== undefined) {
    next.model = { provider: current.model.provider, model: change.model };
    delete next.effort;
    delete next.variant;
  }
  if (change.effort !== undefined) next.effort = change.effort;
  const parsed = NativeTurnOptionsSchema.safeParse(next);
  if (!parsed.success)
    throw new Error(
      `these turn options do not fit a ${current.runtime} session: ${z.prettifyError(parsed.error)}`,
    );
  return parsed.data;
}

/**
 * Change a session's turn defaults through `selection.update`, the one write path: between turns of
 * a live session, or with no owner running at all — which is how a session whose remembered model
 * its provider retired gets a model it can open with.
 */
export async function changeTurnDefaults(
  m: MachineConfig,
  session: Session,
  change: TurnDefaultsChange,
  signal: AbortSignal,
): Promise<{ before: AcceptedTurnOptions; after: AcceptedTurnOptions }> {
  if (!hasNativeRuntime(session) || session.registrationGeneration === undefined)
    throw new Error('--model and --effort change a managed native session only');
  const before = await currentSelection(m, session, signal);
  const result = await updateControlSelection(
    m,
    SelectionUpdateSchema.parse({
      target: managedPeer(m.rcPrefix, session),
      registrationGeneration: session.registrationGeneration,
      operationId: randomUUID(),
      expectedRevision: before.revision,
      options: changedTurnOptions(before.options, change),
    }),
    signal,
  );
  return { before, after: result.current };
}

/** One line naming what changed, e.g. `model antigravity/a → antigravity/b, effort high`. */
export function describeTurnDefaultsChange(
  before: AcceptedTurnOptions,
  after: AcceptedTurnOptions,
): string {
  const effortOf = (options: NativeTurnOptions) =>
    'effort' in options && options.effort !== undefined
      ? options.effort
      : 'model default';
  return `model ${modelSelectionLabel(before.options.model)} → ${modelSelectionLabel(after.options.model)}, effort ${effortOf(before.options)} → ${effortOf(after.options)}`;
}
