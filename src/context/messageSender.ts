import { isHarnessText } from '../agent/transcript/messageParts.ts';
import { parseTranscriptMessageEnvelope } from '../chat/envelope.ts';
import { loadLedger } from '../chat/ledger.ts';
import { loadSessions } from '../session/registry.ts';
import { keysDigest, sentKeysOf } from '../session/sentKeys.ts';
import { steeredTurns } from '../steering/store.ts';
import type { MachineConfig, TranscriptMessage } from '../types.ts';
import type { MessageSender } from './messageSenderSchema.ts';

/**
 * Who put a message into the user's side of a managed session's conversation.
 *
 * A provider records everything that enters a conversation from outside the model as a user
 * message: what a person typed, a letter another session sent, a hook's output, the notice that a
 * background task ended. A consumer that acts on a person's words has to know which it is, and the
 * owner of the history is the one that can say: the letters are in stitchmux's own ledger, what joined
 * a running turn in the session's steering journal, the keys stitchmux typed in its own log, and the
 * harness's forms are the forms this parser already reads.
 *
 * The verdict is about who SENT the message, not who wrote its words — pasted text is sent by the
 * one who pasted it.
 */
/** A hook's return, wrapped by the harness around whatever the hook printed — a letter included. */
const HOOK_FEEDBACK = /^\s*Stop hook feedback:\s*/;
const PLAN_MODE_PREFIX = /^\/plan\s+(?=\[(?:chat from |(?:application )?input via ))/;
const LETTER_TAG = /^\[chat from /;
const ROUTED_TAG = /^\[(?:application )?input via /;

/** How long before a message its keys may have been sent: typing, then the turn that takes it. */
const KEYS_BEFORE_MS = 10 * 60 * 1000;
/** The provider stamps a message when it records it, a moment after the keys. */
const KEYS_AFTER_MS = 5_000;

export type SenderJudge = (
  message: Pick<TranscriptMessage, 'role' | 'kind' | 'text' | 'createdAt'>,
) => MessageSender | null;

/**
 * The judge of one session's messages. What it reads — the ledger, the log of sent keys — is read
 * once, on the first message that needs it.
 *
 * `textLimit` is the length the messages were read cut at. A cut text has lost the id a letter
 * carries and no longer has the digest of what was typed, so it is never called a person's: the
 * verdict says it could not be judged, and the whole message is one read away.
 */
export function senderJudge(
  m: MachineConfig,
  session: string,
  textLimit?: number,
): SenderJudge {
  const cut = (text: string): boolean =>
    textLimit !== undefined && text.length > textLimit;
  const notJudged: MessageSender = {
    verdict: 'unverifiable',
    reason:
      'the text was read cut, which hides what tells senders apart: read it whole by its id',
  };
  let letters: Set<string> | null = null;
  let keys: ReturnType<typeof sentKeysOf> | null = null;
  let steered: ReadonlyMap<string, string> | null = null;
  /** The record of what stitchmux delivered under this id, null when there is none. */
  const recordOf = (id: string | undefined): string | null => {
    if (id === undefined) return null;
    letters ??= new Set(
      loadLedger(m).flatMap((slot) => (slot === null ? [] : [slot.id])),
    );
    if (letters.has(id)) return `ledger message ${id}`;
    // What joined a running turn never was mail: it has a journal of its own, beside the session.
    if (steered === null) {
      const row = loadSessions(m).find(({ name }) => name === session);
      steered = row === undefined ? new Map() : steeredTurns(m, row);
    }
    return steered.has(id) ? `steering operation ${id}` : null;
  };
  return (message) => {
    // Only what is recorded as the user's own message has a sender to ask about.
    if (message.role !== 'user' || message.kind !== 'message') return null;
    const text = message.text ?? '';
    const hooked = HOOK_FEEDBACK.test(text);
    const inner = text.replace(HOOK_FEEDBACK, '').replace(PLAN_MODE_PREFIX, '');
    const envelope = parseTranscriptMessageEnvelope(text);
    if (envelope?.kind === 'session-letter' || LETTER_TAG.test(inner)) {
      const id = envelope?.messageId ?? undefined;
      if (id === undefined && cut(text)) return notJudged;
      const record = recordOf(id);
      return record !== null
        ? { verdict: 'session-letter', reason: `delivered by stitchmux: ${record}` }
        : {
            verdict: 'unverifiable',
            reason:
              "reads as a delivered letter, but this machine's ledger holds no such message",
          };
    }
    if (
      envelope?.kind === 'routed-input' ||
      envelope?.kind === 'application-input' ||
      ROUTED_TAG.test(inner)
    ) {
      const id = envelope?.messageId ?? undefined;
      if (id === undefined && cut(text)) return notJudged;
      const record = recordOf(id);
      return record !== null
        ? {
            verdict: 'routed-input',
            reason: `input through a router or application, delivered by stitchmux: ${record}`,
          }
        : {
            verdict: 'unverifiable',
            reason:
              "reads as routed input, but this machine's ledger holds no such message",
          };
    }
    if (hooked)
      return { verdict: 'harness', reason: "a hook's return, written by the harness" };
    if (isHarnessText(text))
      return {
        verdict: 'harness',
        reason: 'a record the harness writes on the user side',
      };
    if (cut(text)) return notJudged;
    const at = message.createdAt === null ? Number.NaN : Date.parse(message.createdAt);
    if (Number.isFinite(at)) {
      keys ??= sentKeysOf(m, session);
      const digest = keysDigest(text);
      const typed = keys.findLast(
        (row) =>
          row.digest === digest &&
          row.at >= at - KEYS_BEFORE_MS &&
          row.at <= at + KEYS_AFTER_MS,
      );
      if (typed !== undefined)
        return {
          verdict: 'stitchmux-keys',
          reason: `typed into the pane by stitchmux send, run by ${typed.by}`,
        };
    }
    return {
      verdict: 'person',
      reason:
        "entered in the provider's client and not typed by stitchmux; keys sent to the pane outside stitchmux are not recorded and would read the same",
    };
  };
}

/** One judge per session of a machine, made when its first message is asked about. */
export type ConversationSenders = (ofSession: string | null) => SenderJudge;

/**
 * The judges of every conversation on this machine, for a reader that walks many of them.
 *
 * A conversation no session reads has no pane stitchmux could have typed into, so only the ledger and
 * the harness's own forms can speak about it; the log of sent keys is asked for no session.
 */
export function conversationSenders(
  m: MachineConfig,
  textLimit?: number,
): ConversationSenders {
  const judges = new Map<string, SenderJudge>();
  return (ofSession) => {
    const session = ofSession ?? '';
    let judge = judges.get(session);
    if (judge === undefined) {
      judge = senderJudge(m, session, textLimit);
      judges.set(session, judge);
    }
    return judge;
  };
}
