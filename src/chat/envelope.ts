import { z } from 'zod';
import { AttributedActorSchema } from './originSchema.ts';

/**
 * Single source of truth for parsing StitchMux's framed user-message envelopes (`formatChatInjection`
 * headers in `src/chat/format.ts`, plus the optional `Stop hook feedback:` delivery wrapper).
 *
 * Pure and browser-safe (zero Node imports) so the daemon (`transcriptJson`), `senderJudge`,
 * StitchMux's own TUI, and remote `@stitchmux/client` consumers all read the exact same typed
 * structure instead of duplicating bracket regexes.
 */

export const TranscriptMessageEnvelopeKindSchema = z.enum([
  'session-letter',
  'routed-input',
  'application-input',
]);
export type TranscriptMessageEnvelopeKind = z.infer<
  typeof TranscriptMessageEnvelopeKindSchema
>;

/** Structured peer identity extracted from a StitchMux session or codex-app sender label. */
export const TranscriptMessageEnvelopePeerSchema = z.object({
  /** Runtime/agent name (`claude`, `codex`, `antigravity`, `opencode`, `custom`) when present. */
  agent: z.string().min(1).nullable(),
  /** Machine prefix (`host-a`). */
  machine: z.string().min(1),
  /** Session name (`agent-a`) or app thread label (`app/<id>`). */
  session: z.string().min(1),
  /** Canonical `<machine>:<session>` address. */
  address: z.string().min(1),
  /** Thread/conversation UUID suffix (`#<threadId>`) when present on the sender label. */
  threadId: z.string().min(1).nullable(),
});
export type TranscriptMessageEnvelopePeer = z.infer<
  typeof TranscriptMessageEnvelopePeerSchema
>;

/**
 * Typed StitchMux chat/input envelope parsed from a framed user message.
 *
 * Trust verification stays on `message.sender.verdict` (`session-letter` / `routed-input` when
 * backed by this machine's ledger, `unverifiable` otherwise).
 */
export const TranscriptMessageEnvelopeSchema = z.object({
  kind: TranscriptMessageEnvelopeKindSchema,
  /** Clean message text with the StitchMux `[...]` envelope (and delivery wrapper) removed. */
  body: z.string(),
  /** Raw sender/ingress label from the envelope header. */
  from: z.string().min(1).nullable(),
  /** Structured peer coordinates when `from` names a managed session or codex-app peer; null otherwise. */
  peer: TranscriptMessageEnvelopePeerSchema.nullable(),
  /** Application ID for `application-input` (`stitchmux-terminal`, etc.); null otherwise. */
  application: z.string().min(1).nullable(),
  /** Application channel ID for `application-input` (`attach`, `composer`, etc.); null otherwise. */
  channel: z.string().min(1).nullable(),
  /** Application-attested author role (`human` | `agent` | `application`) for `application-input`; null otherwise. */
  attributedAuthor: AttributedActorSchema.nullable(),
  /** Relay claim (`on behalf of <name>`) when present; null otherwise. */
  onBehalfOf: z.string().min(1).nullable(),
  /** Optional task pointer (`· task: <id>`) when present; null otherwise. */
  task: z.string().min(1).nullable(),
  /** StitchMux ledger message UUID (`· id: <uuid>`) when present; null otherwise. */
  messageId: z.string().min(1).nullable(),
  /** Exact reply command (`· reply: <cmd>`) when present; null otherwise. */
  reply: z.string().min(1).nullable(),
  /** Delivery wrapper prefix when a hook wrapped the envelope (e.g. `Stop hook feedback`); null otherwise. */
  delivery: z.string().min(1).nullable(),
});
export type TranscriptMessageEnvelope = z.infer<typeof TranscriptMessageEnvelopeSchema>;

const STOP_HOOK_DELIVERY_RE = /^\s*(Stop hook feedback):\s*/;
/** Antigravity CLI prepends `/plan ` inside `USER_INPUT` when the session is in ACP `plan` mode. */
const PLAN_MODE_PREFIX_RE =
  /^\/plan\s+(?=\[(?:chat from |application input via |input via ))/;
const BEHALF_RE = /\s+on behalf of\s+(.+)$/i;
const ATTRIBUTED_ACTOR_RE = /^(human|agent|application)\b/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STITCHMUX_PEER_RE =
  /^stitchmux\/([a-z0-9-]+)@([A-Za-z0-9._-]+):([A-Za-z0-9._/-]+?)(?:#([A-Za-z0-9-]+))?$/i;
const CODEX_APP_PEER_RE =
  /^codex-app@([A-Za-z0-9._-]+):([A-Za-z0-9._/-]+?)(?:#([A-Za-z0-9-]+))?$/i;
const BARE_PEER_RE = /^([A-Za-z0-9._-]+):([A-Za-z0-9._-]+)(?:#([A-Za-z0-9-]+))?$/;

const nonEmpty = (value: string | undefined): string | null => {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
};

/** The session or thread a label such as `stitchmux/claude@host-a:agent-a#<thread>` names. */
export function peerOfLabel(
  rawFrom: string | null,
): TranscriptMessageEnvelopePeer | null {
  if (rawFrom === null) return null;
  const sm = STITCHMUX_PEER_RE.exec(rawFrom);
  if (sm?.[1] && sm[2] && sm[3]) {
    const agent = sm[1].toLowerCase();
    // Ingress labels (`cli`, `service`, `app:<id>`) do not name a session peer.
    if (agent === 'cli' || agent === 'service' || agent.startsWith('app:')) return null;
    const machine = sm[2];
    const session = sm[3];
    return {
      agent,
      machine,
      session,
      address: `${machine}:${session}`,
      threadId: nonEmpty(sm[4]),
    };
  }
  const cx = CODEX_APP_PEER_RE.exec(rawFrom);
  if (cx?.[1] && cx[2]) {
    const machine = cx[1];
    const session = cx[2];
    return {
      agent: 'codex',
      machine,
      session,
      address: `${machine}:${session}`,
      threadId: nonEmpty(cx[3]),
    };
  }
  const bare = BARE_PEER_RE.exec(rawFrom);
  if (bare?.[1] && bare[2]) {
    const machine = bare[1];
    const session = bare[2];
    return {
      agent: null,
      machine,
      session,
      address: `${machine}:${session}`,
      threadId: nonEmpty(bare[3]),
    };
  }
  return null;
}

function splitBehalf(text: string): { head: string; onBehalfOf: string | null } {
  const match = BEHALF_RE.exec(text);
  if (!match?.[1]) return { head: text.trim(), onBehalfOf: null };
  return {
    head: text.slice(0, match.index).trim(),
    onBehalfOf: nonEmpty(match[1]),
  };
}

function headerFieldValue(segment: string, prefix: string): string | null {
  if (!segment.toLowerCase().startsWith(prefix)) return null;
  return nonEmpty(segment.slice(prefix.length));
}

/**
 * Parse a StitchMux-framed user message (`[chat from …]`, `[input via …]`, `[application input via …]`,
 * with optional leading `Stop hook feedback: `) into its typed envelope and clean body.
 * Returns `null` when `rawText` does not carry a complete StitchMux header.
 */
export function parseTranscriptMessageEnvelope(
  rawText: string,
): TranscriptMessageEnvelope | null {
  if (rawText === '') return null;
  const deliveryMatch = STOP_HOOK_DELIVERY_RE.exec(rawText);
  const delivery = deliveryMatch?.[1] ?? null;
  const afterDelivery = deliveryMatch ? rawText.slice(deliveryMatch[0].length) : rawText;
  const inner = afterDelivery.replace(PLAN_MODE_PREFIX_RE, '');
  if (!inner.startsWith('[')) return null;
  const closeIdx = inner.indexOf(']');
  if (closeIdx <= 1) return null;

  const header = inner.slice(1, closeIdx);
  const afterBracket = inner.slice(closeIdx + 1);
  const body = afterBracket.startsWith(' ')
    ? afterBracket.slice(1)
    : afterBracket.replace(/^\s+/, '');

  const segments = header.split(' · ').map((part) => part.trim());
  const first = segments[0] ?? '';
  const rest = segments.slice(1);

  let kind: TranscriptMessageEnvelope['kind'];
  let rawSenderPart: string;
  if (first.startsWith('application input via ')) {
    kind = 'application-input';
    rawSenderPart = first.slice('application input via '.length);
  } else if (first.startsWith('input via ')) {
    kind = 'routed-input';
    rawSenderPart = first.slice('input via '.length);
  } else if (first.startsWith('chat from ')) {
    kind = 'session-letter';
    rawSenderPart = first.slice('chat from '.length);
  } else {
    return null;
  }

  let from: string | null;
  let onBehalfOf: string | null = null;
  if (kind === 'session-letter') {
    const split = splitBehalf(rawSenderPart);
    from = nonEmpty(split.head);
    onBehalfOf = split.onBehalfOf;
  } else {
    from = nonEmpty(rawSenderPart);
  }

  let application: string | null = null;
  let channel: string | null = null;
  let attributedAuthor: TranscriptMessageEnvelope['attributedAuthor'] = null;
  let task: string | null = null;
  let messageId: string | null = null;
  let reply: string | null = null;
  let sawUnknownAuthor = false;

  for (const segment of rest) {
    const appVal = headerFieldValue(segment, 'application:');
    if (appVal !== null) {
      application = appVal;
      continue;
    }
    const chanVal = headerFieldValue(segment, 'channel:');
    if (chanVal !== null) {
      channel = chanVal;
      continue;
    }
    const attrVal = headerFieldValue(segment, 'attributed author:');
    if (attrVal !== null) {
      const actorMatch = ATTRIBUTED_ACTOR_RE.exec(attrVal);
      if (actorMatch?.[1]) {
        const actor = actorMatch[1].toLowerCase();
        if (actor === 'human' || actor === 'agent' || actor === 'application') {
          attributedAuthor = actor;
        }
      }
      continue;
    }
    if (segment.toLowerCase().startsWith('author: unknown;')) {
      sawUnknownAuthor = true;
      const split = splitBehalf(segment);
      if (split.onBehalfOf !== null) onBehalfOf = split.onBehalfOf;
      continue;
    }
    const taskVal = headerFieldValue(segment, 'task:');
    if (taskVal !== null) {
      task = taskVal;
      continue;
    }
    const idVal = headerFieldValue(segment, 'id:');
    if (idVal !== null) {
      const firstToken = idVal.split(/\s+/, 1)[0] ?? '';
      if (UUID_RE.test(firstToken)) messageId = firstToken;
      continue;
    }
    const replyVal = headerFieldValue(segment, 'reply:');
    if (replyVal !== null) {
      reply = replyVal;
    }
  }

  if (kind === 'application-input') {
    if (
      from === null ||
      application === null ||
      channel === null ||
      attributedAuthor === null
    ) {
      return null;
    }
  } else if (kind === 'routed-input') {
    if (from === null || !sawUnknownAuthor) return null;
  } else if (from === null) {
    return null;
  }

  return {
    kind,
    body,
    from,
    peer: peerOfLabel(from),
    application,
    channel,
    attributedAuthor,
    onBehalfOf,
    task,
    messageId,
    reply,
    delivery,
  };
}
