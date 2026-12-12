import {
  parseTranscriptMessageEnvelope,
  type TranscriptMessageEnvelope,
} from '../../chat/envelope.ts';
import type { LogRow } from '../../chat/feedSchema.ts';
import { humanLabel } from '../../chat/identity.ts';
import { TERMINAL_CLIENT_APPLICATION_ID } from '../../chat/originSchema.ts';
import { isHarnessText } from '../../context/corpusSearch.ts';
import type { MessageSender } from '../../context/messageSenderSchema.ts';
import type { MessageBadge } from './types.ts';

const STOP_HOOK_PREFIX = /^\s*Stop hook feedback:\s*/;

export interface ParsedFramedMessage {
  readonly body: string;
  readonly messageId: string | null;
  readonly badge: MessageBadge;
  readonly hooked: boolean;
}

/** Shorten `stitchmux/claude@host-a:agent-a#<uuid>` -> `host-a:agent-a`. */
export function shortenSenderLabel(raw: string): string {
  const t = raw.trim();
  const m = /^stitchmux\/[a-z]+@([^#\s]+)(?:#[0-9a-f-]+)?$/i.exec(t);
  if (m?.[1]) return m[1];
  const s = /^stitchmux\/(cli|service)@([^\s]+)$/i.exec(t);
  if (s?.[1] && s[2]) return `${s[2]}:${s[1]}`;
  const a = /^stitchmux\/app:([^@\s]+)@([^\s]+)$/i.exec(t);
  if (a?.[1] && a[2]) return `${a[2]}:app/${a[1]}`;
  return /^codex-app@([^#\s]+)(?:#[0-9a-f-]+)?$/i.exec(t)?.[1] ?? t;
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
): MessageBadge => ({
  kind,
  label,
  ...(detail ? { detail } : {}),
  ...(task ? { task } : {}),
});

function appBadge(appId: string, chan: string, actor: string, task?: string): MessageBadge {
  if (appId === TERMINAL_CLIENT_APPLICATION_ID && actor === 'human')
    return mkBadge('you', 'you', chan, task);
  if (actor === 'human') return mkBadge('human', `human via ${appId}`, chan, task);
  return mkBadge('routed-input', `routed via ${appId}`, `${actor}/${chan}`, task);
}

/** Build display framing from a typed `TranscriptMessageEnvelope` (or parse raw text via the shared parser). */
export function parseFramedUserMessage(
  rawText: string,
  sender?: MessageSender | null,
  preParsedEnvelope?: TranscriptMessageEnvelope | null,
): ParsedFramedMessage {
  const envelope = preParsedEnvelope ?? parseTranscriptMessageEnvelope(rawText);
  const hooked = envelope ? envelope.delivery !== null : STOP_HOOK_PREFIX.test(rawText);
  const inner = hooked ? rawText.replace(STOP_HOOK_PREFIX, '') : rawText;
  const unverified = sender?.verdict === 'unverifiable';

  if (envelope !== null) {
    const task = envelope.task ?? undefined;
    if (envelope.kind === 'application-input') {
      const appId = envelope.application ?? 'app';
      const badge = unverified
        ? mkBadge('unverifiable', `unverified ${appId}`, sender?.reason, task)
        : appBadge(appId, envelope.channel ?? '', envelope.attributedAuthor ?? 'application', task);
      return { body: envelope.body, messageId: envelope.messageId, hooked, badge };
    }
    if (envelope.kind === 'routed-input') {
      const via = envelope.peer?.address ?? shortenSenderLabel(envelope.from ?? 'unknown');
      const kind = unverified ? 'unverifiable' : 'routed-input';
      return {
        body: envelope.body,
        messageId: envelope.messageId,
        hooked,
        badge: mkBadge(
          kind,
          `routed input (${via})`,
          envelope.onBehalfOf ? `on behalf of ${envelope.onBehalfOf}` : undefined,
          task,
        ),
      };
    }
    const who = envelope.peer?.address ?? shortenSenderLabel(envelope.from ?? 'peer');
    const kind = unverified ? 'unverifiable' : 'session-letter';
    return {
      body: envelope.body,
      messageId: envelope.messageId,
      hooked,
      badge: mkBadge(
        kind,
        `letter from ${who}`,
        envelope.onBehalfOf ? `on behalf of ${envelope.onBehalfOf}` : undefined,
        task,
      ),
    };
  }

  if (sender?.verdict === 'harness' || hooked || isHarnessText(rawText))
    return { body: inner, messageId: null, hooked, badge: mkBadge('harness', 'harness') };
  if (sender?.verdict === 'stitchmux-keys')
    return {
      body: rawText,
      messageId: null,
      hooked,
      badge: mkBadge('keys', 'keys', sender.reason),
    };
  if (unverified)
    return {
      body: rawText,
      messageId: null,
      hooked,
      badge: mkBadge('unverifiable', 'unverified', sender.reason),
    };
  return { body: rawText, messageId: null, hooked, badge: mkBadge('you', 'you') };
}

/** Build a display badge for a live `watchChatLog` row. */
export function badgeFromLogRow(row: LogRow): MessageBadge {
  const app = row.origin.application;
  const task = row.task ?? undefined;
  if (app) return appBadge(app.applicationId, app.channelId, row.origin.actor, task);
  const from = row.sender ? humanLabel(row.sender) : row.from;
  return row.origin.assurance === 'unknown'
    ? mkBadge('routed-input', `routed input (${from})`, undefined, task)
    : mkBadge('session-letter', `letter from ${from}`, undefined, task);
}
