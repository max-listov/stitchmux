import { hasNoComposer } from '../runtime/modes.ts';
import type { ChatMessage, Session } from '../types.ts';

/**
 * Whether `msg` is application-attested direct human input addressed to a headless native session.
 *
 * A headless native session (`hasNoComposer`) has no terminal composer a person can type into: its
 * only human input path is `message.send` with an admitted `application-attested` human origin
 * (such as an external UI or the built-in `stitchmux-terminal` client). Disabling inter-agent chat
 * silences peer agent mail without cutting off the human's direct conversation with that session.
 */
export function isHeadlessHumanMessage(
  session: Pick<Session, 'agent' | 'runtime'>,
  msg: Pick<ChatMessage, 'origin'>,
): boolean {
  return (
    hasNoComposer(session) &&
    msg.origin?.actor === 'human' &&
    msg.origin.assurance === 'application-attested' &&
    msg.origin.application !== null
  );
}
