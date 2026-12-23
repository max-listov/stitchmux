import { isHarnessText } from '../agent/transcript/messageParts.ts';
import {
  parseTranscriptMessageEnvelope,
  type TranscriptMessageEnvelope,
} from '../chat/envelope.ts';
import type { LogRow } from '../chat/feedSchema.ts';
import { humanLabel } from '../chat/identity.ts';
import { TERMINAL_CLIENT_APPLICATION_ID } from '../chat/originSchema.ts';
import type { MessageSender } from '../context/messageSenderSchema.ts';

/** Who put a message on the user's side of the conversation, in the words a reader sees. */
export interface MessageBadge {
  readonly kind:
    | 'you'
    | 'human'
    | 'session-letter'
    | 'routed-input'
    | 'harness'
    | 'keys'
    | 'unverifiable';
  readonly label: string;
  readonly detail?: string | undefined;
  readonly task?: string | undefined;
  /** The sender as data, for a reader that says it in its own words. Absent for `you` typed there. */
  readonly from?: MessageFrom | undefined;
}

export interface MessageFrom {
  /** The session or Codex App thread it came from: `host-a:agent-a`. */
  readonly address: string | null;
  /** The application it came through, and the channel in it. */
  readonly application: string | null;
  readonly channel: string | null;
  /** Who wrote it there, as the application says. */
  readonly actor: LogRow['origin']['actor'] | null;
  /** The person it was sent on behalf of, as the sender says. */
  readonly onBehalfOf: string | null;
}
const FROM: MessageFrom = {
  address: null,
  application: null,
  channel: null,
  actor: null,
  onBehalfOf: null,
};

export interface SaidBy {
  readonly body: string;
  readonly messageId: string | null;
  readonly badge: MessageBadge;
}

/**
 * Shorten `stitchmux/claude@host-a:agent-a#<uuid>` -> `host-a:agent-a`. The word before the slash is not
 * looked at in a session's address: old letters carry the name the program had when it signed them.
 */
export function shortenSenderLabel(raw: string): string {
  const t = raw.trim();
  const program = /^stitchmux\/(?:(cli|service)|app:([^@\s]+))@(\S+)$/i.exec(t);
  if (program?.[3]) return `${program[3]}:${program[1] ?? `app/${program[2]}`}`;
  return /^(?:[a-z]+\/[a-z]+|codex-app)@([^#\s]+)(?:#[0-9a-f-]+)?$/i.exec(t)?.[1] ?? t;
}

/** Extract the StitchMux message UUID from a typed envelope or framed message text. */
export function extractMessageId(
  rawText: string | null | undefined,
  envelope?: TranscriptMessageEnvelope | null,
): string | null {
  if (envelope?.messageId) return envelope.messageId;
  if (!rawText) return null;
  return parseTranscriptMessageEnvelope(rawText)?.messageId ?? null;
}

const mkBadge = (
  kind: MessageBadge['kind'],
  label: string,
  detail?: string,
  task?: string,
  from?: Partial<MessageFrom>,
): MessageBadge => ({
  kind,
  label,
  ...(detail ? { detail } : {}),
  ...(task ? { task } : {}),
  ...(from ? { from: { ...FROM, ...from } } : {}),
});

function appBadge(
  appId: string,
  chan: string,
  actor: LogRow['origin']['actor'],
  task?: string,
): MessageBadge {
  const from = { application: appId, channel: chan || null, actor };
  if (appId === TERMINAL_CLIENT_APPLICATION_ID && actor === 'human')
    return mkBadge('you', 'you', chan, task, from);
  if (actor === 'human') return mkBadge('human', `human via ${appId}`, chan, task, from);
  return mkBadge('routed-input', `routed via ${appId}`, `${actor}/${chan}`, task, from);
}

/** Build display framing from a typed `TranscriptMessageEnvelope` (or parse raw text via the shared parser). */
export function senderOf(
  rawText: string,
  sender?: MessageSender | null,
  preParsedEnvelope?: TranscriptMessageEnvelope | null,
): SaidBy {
  const envelope = preParsedEnvelope ?? parseTranscriptMessageEnvelope(rawText);
  const unverified = sender?.verdict === 'unverifiable';

  if (envelope !== null) {
    const task = envelope.task ?? undefined;
    if (envelope.kind === 'application-input') {
      const appId = envelope.application ?? 'app';
      const badge = unverified
        ? mkBadge('unverifiable', `unverified ${appId}`, sender?.reason, task, {
            application: appId,
            channel: envelope.channel,
            actor: envelope.attributedAuthor,
          })
        : appBadge(
            appId,
            envelope.channel ?? '',
            envelope.attributedAuthor ?? 'application',
            task,
          );
      return { body: envelope.body, messageId: envelope.messageId, badge };
    }
    if (envelope.kind === 'routed-input') {
      const via =
        envelope.peer?.address ?? shortenSenderLabel(envelope.from ?? 'unknown');
      const kind = unverified ? 'unverifiable' : 'routed-input';
      return {
        body: envelope.body,
        messageId: envelope.messageId,
        badge: mkBadge(
          kind,
          `routed input (${via})`,
          envelope.onBehalfOf ? `on behalf of ${envelope.onBehalfOf}` : undefined,
          task,
          { address: via, onBehalfOf: envelope.onBehalfOf },
        ),
      };
    }
    const who = envelope.peer?.address ?? shortenSenderLabel(envelope.from ?? 'peer');
    const kind = unverified ? 'unverifiable' : 'session-letter';
    return {
      body: envelope.body,
      messageId: envelope.messageId,
      badge: mkBadge(
        kind,
        `letter from ${who}`,
        envelope.onBehalfOf ? `on behalf of ${envelope.onBehalfOf}` : undefined,
        task,
        { address: who, onBehalfOf: envelope.onBehalfOf },
      ),
    };
  }

  if (sender?.verdict === 'harness' || isHarnessText(rawText))
    return { body: rawText, messageId: null, badge: mkBadge('harness', 'harness') };
  if (sender?.verdict === 'stitchmux-keys')
    return {
      body: rawText,
      messageId: null,
      badge: mkBadge('keys', 'keys', sender.reason),
    };
  if (unverified)
    return {
      body: rawText,
      messageId: null,
      badge: mkBadge('unverifiable', 'unverified', sender.reason),
    };
  return { body: rawText, messageId: null, badge: mkBadge('you', 'you') };
}

/** Build a display badge for a live `watchChatLog` row. */
export function badgeFromLogRow(row: LogRow): MessageBadge {
  const app = row.origin.application;
  const task = row.task ?? undefined;
  if (app) return appBadge(app.applicationId, app.channelId, row.origin.actor, task);
  const from = row.sender ? humanLabel(row.sender) : row.from;
  return row.origin.assurance === 'unknown'
    ? mkBadge('routed-input', `routed input (${from})`, undefined, task, {
        address: from,
      })
    : mkBadge('session-letter', `letter from ${from}`, undefined, task, {
        address: from,
      });
}
