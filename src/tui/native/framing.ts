import type { LogRow } from '../../chat/feedSchema.ts';
import { humanLabel } from '../../chat/identity.ts';
import { TERMINAL_CLIENT_APPLICATION_ID } from '../../chat/originSchema.ts';
import { isHarnessText } from '../../context/corpusSearch.ts';
import type { MessageSender } from '../../context/messageSenderSchema.ts';
import type { MessageBadge } from './types.ts';

const STOP_HOOK_PREFIX = /^\s*Stop hook feedback:\s*/;
const HEADER_ID_RE = /· id: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/;
const HEADER_TASK_RE = /· task: ([^·\]]+)/;
const HEADER_BEHALF_RE = /\bon behalf of ([^·\]]+)/;
const APP_INPUT_RE =
  /^\[application input via ([^·\]]+?) · application: ([^·\]]+?) · channel: ([^·\]]+?) · attributed author: (human|agent|application)\b[^\]]*\]\s*([\s\S]*)$/;
const UNKNOWN_INPUT_RE = /^\[input via ([^·\]]+?) · author: unknown;[^\]]*\]\s*([\s\S]*)$/;
const CHAT_FROM_RE = /^\[chat from ([^·\]]+?)(?: · ([^\]]*))?\]\s*([\s\S]*)$/;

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

/** Extract the StitchMux message UUID from any `formatChatInjection` header. */
export function extractMessageId(rawText: string | null | undefined): string | null {
  if (!rawText) return null;
  const inner = rawText.replace(STOP_HOOK_PREFIX, '');
  if (!inner.startsWith('[')) return null;
  const end = inner.indexOf(']');
  return end === -1 ? null : (HEADER_ID_RE.exec(inner.slice(0, end + 1))?.[1] ?? null);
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

/** Parse all 3 `formatChatInjection` header formats (+ optional `Stop hook feedback:`). */
export function parseFramedUserMessage(
  rawText: string,
  sender?: MessageSender | null,
): ParsedFramedMessage {
  const hooked = STOP_HOOK_PREFIX.test(rawText);
  const inner = hooked ? rawText.replace(STOP_HOOK_PREFIX, '') : rawText;
  const end = inner.startsWith('[') ? inner.indexOf(']') : -1;
  const header = end > 0 ? inner.slice(0, end + 1) : '';
  const messageId = header ? (HEADER_ID_RE.exec(header)?.[1] ?? null) : null;
  const task = header ? HEADER_TASK_RE.exec(header)?.[1]?.trim() : undefined;
  const unverified = sender?.verdict === 'unverifiable';

  const app = APP_INPUT_RE.exec(inner);
  if (app) {
    const appId = app[2]?.trim() ?? 'app';
    const badge = unverified
      ? mkBadge('unverifiable', `unverified ${appId}`, sender?.reason, task)
      : appBadge(appId, app[3]?.trim() ?? '', app[4]?.trim() ?? 'application', task);
    return { body: app[5] ?? '', messageId, hooked, badge };
  }
  const unk = UNKNOWN_INPUT_RE.exec(inner);
  if (unk) {
    const via = shortenSenderLabel(unk[1] ?? 'unknown');
    const behalf = HEADER_BEHALF_RE.exec(header)?.[1]?.trim();
    const kind = unverified ? 'unverifiable' : 'routed-input';
    return {
      body: unk[2] ?? '',
      messageId,
      hooked,
      badge: mkBadge(
        kind,
        `routed input (${via})`,
        behalf ? `on behalf of ${behalf}` : undefined,
        task,
      ),
    };
  }
  const chat = CHAT_FROM_RE.exec(inner);
  if (chat) {
    const rawWho = chat[1]?.trim() ?? 'peer';
    const bm = HEADER_BEHALF_RE.exec(rawWho);
    const who = bm ? rawWho.slice(0, bm.index).trim() : rawWho;
    const kind = unverified ? 'unverifiable' : 'session-letter';
    return {
      body: chat[3] ?? '',
      messageId,
      hooked,
      badge: mkBadge(
        kind,
        `letter from ${shortenSenderLabel(who)}`,
        bm?.[1] ? `on behalf of ${bm[1].trim()}` : undefined,
        task,
      ),
    };
  }
  if (sender?.verdict === 'harness' || hooked || isHarnessText(rawText))
    return { body: inner, messageId, hooked, badge: mkBadge('harness', 'harness') };
  if (sender?.verdict === 'stitchmux-keys')
    return { body: rawText, messageId, hooked, badge: mkBadge('keys', 'keys', sender.reason) };
  if (unverified)
    return {
      body: rawText,
      messageId,
      hooked,
      badge: mkBadge('unverifiable', 'unverified', sender.reason),
    };
  return { body: rawText, messageId, hooked, badge: mkBadge('you', 'you') };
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
