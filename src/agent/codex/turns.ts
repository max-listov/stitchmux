import { rec, str } from '../transcript/normalize.ts';
import type { Turn, TurnRule } from '../transcript/turns.ts';

/** A rollout names the turn where it begins, with its settings, and on the records of it. */
export function codexTurn(entry: Record<string, unknown>): Partial<Turn> | null {
  const payload = rec(entry.payload);
  if (!payload) return null;
  const isStart =
    entry.type === 'turn_context' ||
    (entry.type === 'event_msg' && payload.type === 'task_started');
  if (!isStart) return null;
  const turnId = str(payload.turn_id);
  const model = entry.type === 'turn_context' ? str(payload.model) : null;
  return turnId === null && model === null
    ? null
    : { ...(turnId === null ? {} : { turnId }), ...(model === null ? {} : { model }) };
}

/** The turn a record says it is in itself. */
export const codexTurnOf = (payload: Record<string, unknown>): string | null =>
  str(rec(payload.internal_chat_message_metadata_passthrough)?.turn_id);

export const codexTurns: TurnRule = {
  mayTell: (line) => line.includes('"turn_context"') || line.includes('"task_started"'),
  told: codexTurn,
  tellsModel: true,
};
