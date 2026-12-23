import type { TranscriptMessage } from '../types.ts';
import type { LiveContent, LiveContentItem, StoredAs } from './liveContent.ts';

/*
 * Which of what a runtime is saying the storage has already. The two feeds come apart, in any order:
 * an answer can be stored before the last of its words is heard. Pure and browser-safe.
 */

export interface TurnNow {
  readonly activeTurnId: string | null;
  readonly isIdle: boolean;
}

/** How much earlier than its first word was heard an answer may be dated by the storage. */
const CLOCKS_MS = 250;
/** A stored text at least this long that ends in an ellipsis was cut by the reader's limit. */
const CUT_LENGTH = 1_000;

const isText = ({ kind }: LiveContentItem): boolean =>
  kind === 'assistant' || kind === 'reasoning-summary';

function sameWords(item: LiveContentItem, stored: string): boolean {
  const [said, kept] = [item.text.trim(), stored.trim()];
  if (said === '' || kept === '') return false;
  if (said === kept) return true;
  if (!item.complete) return kept.startsWith(said);
  if ((!item.prefixKnown || item.omittedBytes > 0) && kept.endsWith(said)) return true;
  return (
    kept.length >= CUT_LENGTH && kept.endsWith('…') && said.startsWith(kept.slice(0, -1))
  );
}

/** The stored messages an item can be found among. */
class Stored {
  private readonly texts: Record<'assistant' | 'reasoning-summary', TranscriptMessage[]> =
    { assistant: [], 'reasoning-summary': [] };
  private readonly turns = new Set<string>();
  private readonly ids = new Set<string>();
  readonly calls = new Set<string>();

  constructor(messages: readonly TranscriptMessage[]) {
    for (const message of messages) {
      this.ids.add(message.id);
      if (message.toolCallId) this.calls.add(message.toolCallId);
      if (message.turnId) this.turns.add(message.turnId);
      if (message.role === 'assistant' && message.kind === 'message')
        this.texts.assistant.push(message);
      else if (message.kind === 'thinking') this.texts['reasoning-summary'].push(message);
    }
  }

  get hasAnswers(): boolean {
    return this.texts.assistant.length > 0;
  }
  has(messageId: string): boolean {
    return this.ids.has(messageId);
  }
  hasCall(item: LiveContentItem): boolean {
    return (
      item.kind === 'tool' &&
      item.tool?.callId != null &&
      this.calls.has(item.tool.callId)
    );
  }

  /**
   * The message an item is, by its words among those of its turn. A storage that does not name the
   * turn is asked by time: what was stored before the item began is not it. An item of the running
   * turn that has neither is not looked for, because its words may be those of an earlier answer.
   */
  find(
    item: LiveContentItem,
    isTaken: (messageId: string) => boolean,
    isRunning: boolean,
  ): TranscriptMessage | undefined {
    const isNamed = item.turnId !== null && this.turns.has(item.turnId);
    if (!isNamed && item.since === null && isRunning) return undefined;
    const since = item.since === null ? null : Date.parse(item.since) - CLOCKS_MS;
    const isLater = ({ createdAt }: TranscriptMessage): boolean =>
      since === null || createdAt === null || Date.parse(createdAt) >= since;
    return this.texts[item.kind === 'assistant' ? 'assistant' : 'reasoning-summary'].find(
      (message) =>
        !isTaken(message.id) &&
        (isNamed ? message.turnId === item.turnId : isLater(message)) &&
        // The beginning of an answer says little: only one that came after it can be its whole.
        (item.complete || isLater(message)) &&
        sameWords(item, message.text ?? ''),
    );
  }
}

/** Without what the stored conversation has caught up with. `baseline` is what a frame repeated. */
export function besideStored(
  live: LiveContent,
  messages: readonly TranscriptMessage[],
  lastLine: number | null,
  now: TurnNow,
  baseline: ReadonlySet<string> = new Set(),
): LiveContent {
  const stored = new Stored(messages);
  const items = new Map(live.items);
  const endedTurns = new Map(live.endedTurns);
  const isRunning = ({ turnId }: LiveContentItem): boolean =>
    now.activeTurnId !== null && turnId === now.activeTurnId;

  // What an item was found to be stays true, except for one that has said more since.
  const storedAs = new Map<string, StoredAs>();
  for (const [key, found] of live.storedAs)
    if (items.get(key)?.complete !== false && stored.has(found.messageId))
      storedAs.set(key, found);

  for (const [turnId, endedAt] of live.endedTurns) {
    // The storage has gone on since the turn ended, so all that the turn said is in it.
    if (lastLine === null || endedAt === null || lastLine <= endedAt) continue;
    for (const [key, item] of items) {
      if (item.turnId !== turnId) continue;
      if (
        isText(item) ||
        stored.hasCall(item) ||
        (item.kind === 'terminal' && item.status !== 'failed')
      )
        items.delete(key);
    }
    endedTurns.delete(turnId);
  }

  // In the order they were said, so that of two equal answers the earlier is found first.
  const taken = new Map([...storedAs].map(([key, { messageId }]) => [messageId, key]));
  /** What was thought before something that is stored: the storage has gone past it. */
  const thoughts = new Map<string | null, string[]>();
  for (const key of live.order) {
    const item = items.get(key);
    if (item === undefined) continue;
    let isStored = stored.hasCall(item) && item.complete;
    if (isText(item)) {
      const found = stored.find(
        item,
        (id) => (taken.get(id) ?? key) !== key,
        isRunning(item),
      );
      if (found !== undefined) {
        storedAs.set(key, { messageId: found.id, turnId: item.turnId });
        taken.set(found.id, key);
      }
      isStored = storedAs.has(key) && item.complete;
    }
    if (isStored) {
      items.delete(key);
      for (const thought of thoughts.get(item.turnId) ?? []) items.delete(thought);
      thoughts.delete(item.turnId);
    } else if (item.kind === 'reasoning-summary' && item.complete) {
      thoughts.set(item.turnId, [...(thoughts.get(item.turnId) ?? []), key]);
    }
  }

  for (const turnId of settledTurns({
    items,
    endedTurns,
    storedAs,
    now,
    baseline,
    stored,
  })) {
    let isLeft = false;
    for (const [key, item] of items) {
      if (item.turnId !== turnId) continue;
      if (
        item.complete &&
        (isText(item) || (item.kind === 'terminal' && item.status !== 'failed'))
      )
        items.delete(key);
      else isLeft = true;
    }
    if (!isLeft) endedTurns.delete(turnId);
  }

  if (lastLine !== null)
    for (const [turnId, endedAt] of endedTurns)
      if (endedAt === null) endedTurns.set(turnId, lastLine);
  return {
    items,
    order: live.order.filter((key) => items.has(key)),
    endedTurns,
    storedAs,
  };
}

/** Turns that are over and whose every answer is stored: what is left of them has nothing to add. */
function settledTurns({
  items,
  endedTurns,
  storedAs,
  now,
  baseline,
  stored,
}: Pick<LiveContent, 'items' | 'endedTurns' | 'storedAs'> & {
  readonly now: TurnNow;
  readonly baseline: ReadonlySet<string>;
  readonly stored: Stored;
}): Set<string> {
  const turns = new Set<string>();
  for (const { turnId } of storedAs.values()) if (turnId !== null) turns.add(turnId);
  // A reader that comes to an idle session is told again of turns that ended long ago.
  if (now.isIdle && stored.hasAnswers)
    for (const turnId of endedTurns.keys())
      if (
        [...items].some(([, item]) => item.turnId === turnId) &&
        [...items].every(
          ([key, item]) => item.turnId !== turnId || (baseline.has(key) && item.complete),
        )
      )
        turns.add(turnId);
  if (now.activeTurnId !== null) turns.delete(now.activeTurnId);
  for (const item of items.values())
    if (item.turnId !== null && item.kind === 'assistant' && item.text.trim() !== '')
      turns.delete(item.turnId);
  return turns;
}
