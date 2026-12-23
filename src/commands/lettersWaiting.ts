import { targetLabel } from '../chat/identity.ts';
import type { createControlClient } from '../control/transport/client.ts';
import type { ChatMessage, ManagedPeer } from '../types.ts';

export type ControlClient = ReturnType<typeof createControlClient>;
export type LetterToSession = ChatMessage & { to: ManagedPeer };

export const toSession = (message: ChatMessage): message is LetterToSession =>
  message.to.kind === 'managed';

/** The letters a session has not been given, by the word of the machine it lives on. */
export const waitingAt = async (
  client: ControlClient,
  target: ManagedPeer,
): Promise<ReadonlySet<string>> =>
  new Set(
    (await client['message.pending']({ target })).items.map((item) => item.messageId),
  );

/** Which of these letters still wait, and the recipients whose machine did not say. */
export async function stillWaiting(
  client: ControlClient,
  letters: readonly LetterToSession[],
): Promise<{
  waiting: LetterToSession[];
  unknown: Array<{ to: string; reason: string }>;
}> {
  const groups = [...Map.groupBy(letters, (letter) => targetLabel(letter.to))];
  const answers = await Promise.all(
    groups.map(async ([to, group]) => {
      try {
        const [first] = group;
        const ids =
          first === undefined ? new Set<string>() : await waitingAt(client, first.to);
        return { waiting: group.filter((letter) => ids.has(letter.id)), unknown: [] };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { waiting: [], unknown: [{ to, reason }] };
      }
    }),
  );
  return {
    waiting: answers.flatMap(({ waiting }) => waiting),
    unknown: answers.flatMap(({ unknown }) => unknown),
  };
}
