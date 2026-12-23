import { parseTranscriptMessageEnvelope } from '../../chat/envelope.ts';
import { str } from '../transcript/normalize.ts';
import type { Steers, TurnRule } from '../transcript/turns.ts';
import { optionalNumber } from './compactionMetrics.ts';
import { unwrapAntigravityUserInput } from './userInput.ts';

export interface AntigravityTurnMark {
  readonly kind: 'start' | 'steer';
  readonly turnId: string;
  readonly messageId: string | null;
}

/** The turn what was said begins, or the running one it joins; null when nothing was said. */
export function antigravityTurnMark(
  content: string | null,
  step: number,
  steers: Steers | undefined,
): AntigravityTurnMark | null {
  const said = content === null ? '' : unwrapAntigravityUserInput(content);
  if (said === '') return null;
  const messageId = parseTranscriptMessageEnvelope(said)?.messageId ?? null;
  const steered = messageId === null ? undefined : steers?.get(messageId);
  return {
    kind: steered === undefined ? 'start' : 'steer',
    turnId: steered ?? messageId ?? `agy-turn-${step}`,
    messageId,
  };
}

export const antigravityTurns: TurnRule = {
  mayTell: (line) => line.includes('"USER_INPUT"'),
  told(entry, line, steers) {
    if (entry.type !== 'USER_INPUT') return null;
    // The header a letter is known by is at its beginning, which a cut content still has.
    const mark = antigravityTurnMark(
      str(entry.content),
      optionalNumber(entry.step_index) ?? line,
      steers,
    );
    return mark === null ? null : { turnId: mark.turnId };
  },
  tellsModel: false,
};
