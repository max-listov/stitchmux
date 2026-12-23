import type { ChangedFile } from '../agent/transcript/changedFiles.ts';
import { firstWords } from '../agent/transcript/messageParts.ts';
import type { HarnessNote, MessagePart } from '../agent/transcript/messagePartsSchema.ts';
import type { Step } from '../agent/transcript/step.ts';
import { stepOf } from '../agent/transcript/step.ts';
import type { TranscriptLetter } from '../chat/transcriptLetterSchema.ts';
import type { ToolObservation } from '../content/toolSchema.ts';
import type { NativeTurnError } from '../runtime/projectionSchema.ts';
import type { TranscriptMessage } from '../types.ts';
import { type MessageBadge, senderOf } from './sender.ts';

/*
 * A stored conversation as the blocks a reader sees. Pure and browser-safe: a terminal, a desktop
 * window and a web page draw the same blocks, each its own way.
 */

/** `unknown`: it is over, and the runtime has not said how. */
export type ToolState = 'running' | 'ok' | 'failed' | 'interrupted' | 'unknown';
export type Picture = NonNullable<TranscriptMessage['image']>;
export type SpawnedAgent = NonNullable<TranscriptMessage['agent']>;

/** What everybody said, did and noted, whatever it came from: the storage or the live stream. */
export type ConversationEntry = {
  readonly id: string;
  readonly at: string | null;
  /** The turn it belongs to: `turn.id` of the live feed. Null when that is not known, and for a
   *  message that is sent and not taken up yet. */
  readonly turnId: string | null;
  /** The stored message this block is, for a rewind to it; null for one that is not stored yet. */
  readonly messageId?: string | null;
  /** Its line in the transcript. */
  readonly seq?: number | null;
} & (
  | {
      readonly kind: 'user';
      readonly badge: MessageBadge;
      /** All that was said, the pasted text in its place. */
      readonly text: string;
      /** The same in parts, when some of it was pasted. */
      readonly parts?: readonly Exclude<MessagePart, { type: 'note' }>[];
    }
  | { readonly kind: 'picture'; readonly picture: Picture; readonly mine: boolean }
  | {
      readonly kind: 'assistant';
      readonly text: string;
      readonly streaming: boolean;
      readonly truncatedPrefix: boolean;
      /** The model that answered, and whose it is, where the storage says. */
      readonly model?: string;
      readonly provider?: string;
    }
  | {
      readonly kind: 'reasoning';
      readonly text: string;
      readonly streaming: boolean;
    }
  | {
      readonly kind: 'tool';
      readonly callId: string | null;
      readonly name: string;
      /** What it does, whichever runtime made it. */
      readonly step: Step;
      /** What was asked: the command, the file, the query. */
      readonly request: string | null;
      readonly state: ToolState;
      readonly outcome: string | null;
      readonly exitCode: number | null;
      readonly input: string | null;
      readonly output: string | null;
      readonly locations: readonly string[];
      readonly changes: readonly ChangedFile[];
      readonly letters: readonly TranscriptLetter[];
      readonly pictures: readonly Picture[];
      readonly agent: SpawnedAgent | null;
    }
  /** A line that is nobody's message: what a runtime noted down on the way. */
  | {
      readonly kind: 'notice';
      readonly level: 'info' | 'warn' | 'error';
      readonly text: string;
      readonly note?: HarnessNote;
      /** Why the turn failed, when this is its end. */
      readonly error?: NativeTurnError;
    }
);
export type ToolEntry = Extract<ConversationEntry, { kind: 'tool' }>;

export function toolState(
  lifecycle: ToolObservation['lifecycle'],
  outcome: ToolObservation['outcome'],
): ToolState {
  if (lifecycle === 'pending' || lifecycle === 'running') return 'running';
  if (outcome === 'failed' || outcome === 'declined') return 'failed';
  return outcome === 'succeeded' ? 'ok' : outcome;
}

export interface MessageEntries {
  readonly entries: readonly ConversationEntry[];
  /** The letter this message is, so that its live copy is not shown beside it. */
  readonly letterId: string | null;
}

/** The daemon says which parts a message has; without them it is one text. */
function partsOf(
  message: TranscriptMessage,
  body: string,
  isHarness: boolean,
): MessagePart[] {
  if (message.parts !== undefined) return message.parts;
  if (!isHarness) return [{ type: 'text', text: body }];
  return [
    {
      type: 'note',
      note: { kind: 'other', tag: '', text: body },
      line: firstWords(body),
    },
  ];
}

function userEntries(message: TranscriptMessage): MessageEntries {
  const { badge, body, messageId } = senderOf(
    message.text ?? '',
    message.sender,
    message.envelope,
  );
  const about = {
    at: message.createdAt,
    turnId: message.turnId ?? null,
    messageId: message.id,
    seq: message.seq,
  };
  const parts = partsOf(message, body, badge.kind === 'harness');
  const said = parts.filter((part) => part.type !== 'note');
  const entries: ConversationEntry[] = [];
  for (const [index, part] of parts.entries()) {
    const id = index === 0 ? message.id : `${message.id}:${index}`;
    if (part.type === 'note') {
      if (part.line !== null)
        entries.push({
          ...about,
          id,
          kind: 'notice',
          level: 'info',
          text: part.line,
          note: part.note,
        });
    } else if (part === said[0]) {
      entries.push({
        ...about,
        id,
        kind: 'user',
        badge: badge.kind === 'harness' ? { kind: 'you', label: 'you' } : badge,
        text: said.map(({ text }) => text).join('\n'),
        ...(said.some(({ type }) => type === 'pasted') ? { parts: said } : {}),
      });
    }
  }
  return { entries, letterId: messageId };
}

/** What a runtime wrote in its own name, in one line; the whole of it is in the note. */
function recordOf(
  { parts }: TranscriptMessage,
  about: {
    id: string;
    at: string | null;
    turnId: string | null;
    messageId: string;
    seq: number;
  },
  text: string,
): ConversationEntry {
  const known = parts?.find((part) => part.type === 'note');
  const line = known?.line ?? firstWords(text) ?? text.trim();
  const note = known?.note ?? { kind: 'other' as const, tag: '', text };
  return {
    ...about,
    kind: 'notice',
    level: 'info',
    text: line,
    ...(known === undefined && line === text.trim() ? {} : { note }),
  };
}

function build(message: TranscriptMessage): MessageEntries {
  const about = {
    id: message.id,
    at: message.createdAt,
    turnId: message.turnId ?? null,
    messageId: message.id,
    seq: message.seq,
  };
  const only = (entry: ConversationEntry | null): MessageEntries => ({
    entries: entry === null ? [] : [entry],
    letterId: null,
  });
  const text = message.text ?? '';
  switch (message.kind) {
    case 'message':
    case 'image':
      if (message.kind === 'image' && message.image !== null)
        return only({
          ...about,
          kind: 'picture',
          picture: message.image,
          mine: message.role === 'user',
        });
      if (message.role === 'user' && text.trim() === '' && message.kind === 'image')
        return only({
          ...about,
          kind: 'user',
          badge: { kind: 'you', label: 'you' },
          text: '[image]',
        });
      if (text.trim() === '') return only(null);
      if (message.role === 'user') return userEntries(message);
      if (message.status === 'error')
        return only({ ...about, kind: 'notice', level: 'error', text });
      return only(
        message.role === 'assistant'
          ? {
              ...about,
              kind: 'assistant',
              text,
              streaming: false,
              truncatedPrefix: false,
              ...(message.model === undefined ? {} : { model: message.model }),
              ...(message.provider === undefined ? {} : { provider: message.provider }),
            }
          : recordOf(message, about, text),
      );
    case 'thinking':
      return only({ ...about, kind: 'reasoning', text, streaming: false });
    case 'tool_call': {
      const name = message.toolName ?? 'tool';
      return only({
        ...about,
        kind: 'tool',
        callId: message.toolCallId,
        name,
        step: message.step ?? stepOf(name, message.input, message.text),
        request: message.text ?? message.title,
        state: message.status === 'error' ? 'failed' : message.done ? 'ok' : 'running',
        outcome: message.result,
        exitCode: null,
        input: message.input,
        output: message.resultText,
        locations: [],
        changes: message.changes ?? [],
        letters: message.letters ?? [],
        pictures: message.resultImages ?? [],
        agent: message.agent,
      });
    }
    case 'tool_result': {
      // Its call is not in what has been read: older than that, or never written.
      const line = firstWords(text);
      return only(
        line === null
          ? null
          : { ...about, kind: 'notice', level: 'info', text: `↳ ${line}` },
      );
    }
    default:
      return only(
        text.trim() === '' ? null : { ...about, kind: 'notice', level: 'info', text },
      );
  }
}

const cache = new WeakMap<TranscriptMessage, MessageEntries>();

/** The blocks a stored message is shown as. The same objects every time, so a reader that lays them
 *  out does it once. */
export function messageEntries(message: TranscriptMessage): MessageEntries {
  const known = cache.get(message);
  if (known !== undefined) return known;
  const built = build(message);
  cache.set(message, built);
  return built;
}

export interface StoredEntries {
  readonly entries: readonly ConversationEntry[];
  /** The ids a live copy of the same thing is recognised by. */
  readonly letterIds: ReadonlySet<string>;
  readonly callIds: ReadonlySet<string>;
  /** Entries that are letters: each is known by the id it carries, and not by its words. */
  readonly letters: ReadonlySet<string>;
}

export function storedEntries(messages: readonly TranscriptMessage[]): StoredEntries {
  const entries: ConversationEntry[] = [];
  const letterIds = new Set<string>();
  const callIds = new Set<string>();
  const letters = new Set<string>();
  for (const message of messages) {
    const built = messageEntries(message);
    if (built.letterId !== null) {
      letterIds.add(built.letterId);
      for (const { id } of built.entries) letters.add(id);
    }
    if (message.toolCallId !== null) callIds.add(message.toolCallId);
    entries.push(...built.entries);
  }
  return { entries, letterIds, callIds, letters };
}
