import { parseTranscriptMessageEnvelope } from '../../chat/envelope.ts';
import { isRecord } from '../../util/record.ts';
import { str } from '../transcript/normalize.ts';
import type { Steers, TurnRule } from '../transcript/turns.ts';
import { contentItems } from './content.ts';

/** Words a `user` entry holds that nobody said to begin a turn: they come in the middle of one. */
const IN_A_TURN = /^\s*(?:<task-notification>|\[Request interrupted by user)/;

export interface ClaudeTurnMark {
  readonly kind: 'start' | 'steer';
  readonly turnId: string;
  readonly uuid: string | null;
  /** The letter it was, by the id of its envelope. */
  readonly messageId: string | null;
  /** Other sends the client joined into this entry. */
  readonly merged: readonly string[];
}

/** The turn a `user` entry begins, or the running one it joins; null for an entry that does neither. */
export function claudeTurnMark(
  entry: Record<string, unknown>,
  line: number,
  steers: Steers | undefined,
): ClaudeTurnMark | null {
  if (entry.type !== 'user' || entry.isMeta === true || entry.isCompactSummary === true)
    return null;
  const said = contentItems(entry).filter(
    (raw) => isRecord(raw) && raw.type !== 'tool_result',
  );
  if (said.length === 0) return null;
  const text = said
    .map((raw) => (isRecord(raw) && raw.type === 'text' ? (str(raw.text) ?? '') : ''))
    .join('\n')
    .trim();
  if (IN_A_TURN.test(text)) return null;
  const messageId =
    text === '' ? null : (parseTranscriptMessageEnvelope(text)?.messageId ?? null);
  const uuid = str(entry.uuid);
  const merged = Array.isArray(entry.mergedSendUuids)
    ? entry.mergedSendUuids.filter((id): id is string => typeof id === 'string')
    : [];
  const steered = [uuid, messageId, ...merged]
    .map((id) => (id === null ? undefined : steers?.get(id)))
    .find((turn) => turn !== undefined);
  return {
    kind: steered === undefined ? 'start' : 'steer',
    turnId: steered ?? uuid ?? messageId ?? `claude-turn-${line}`,
    uuid,
    messageId,
    merged,
  };
}

export const claudeTurns: TurnRule = {
  mayTell: (line) => line.includes('"type":"user"') && !line.includes('"tool_use_id":'),
  told(entry, line, steers) {
    const mark = claudeTurnMark(entry, line, steers);
    return mark === null ? null : { turnId: mark.turnId };
  },
  tellsModel: false,
};
