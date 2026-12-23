import type { ConversationEntry, StoredEntries } from '../../conversation/entries.ts';
import { liveEntries } from '../../conversation/liveContent.ts';
import type { NativeClientState, OptimisticMessage, SystemNotice } from './types.ts';

/** What a native session has said since its transcript was last read, as entries of the same
 *  conversation. An object per item, so that a delta lays out again only the answer it belongs to. */

const cache = new WeakMap<object, ConversationEntry>();

function cached<K extends object>(
  item: K,
  build: () => ConversationEntry,
): ConversationEntry {
  const known = cache.get(item);
  if (known !== undefined) return known;
  const entry = build();
  cache.set(item, entry);
  return entry;
}

const sentEntry = (sent: OptimisticMessage): ConversationEntry =>
  cached(sent, () => ({
    kind: 'user',
    id: `opt:${sent.messageId}`,
    at: sent.at,
    turnId: null,
    badge: sent.badge,
    text: sent.body,
  }));

const noticeEntry = (notice: SystemNotice): ConversationEntry =>
  cached(notice, () => ({
    kind: 'notice',
    id: `notice:${notice.id}`,
    at: notice.at,
    turnId: null,
    level: notice.level,
    text: notice.text,
  }));

/** Sends, live items and notices that the stored conversation does not have yet. */
export function unstoredEntries(
  {
    optimisticMessages,
    live,
    notices,
  }: Pick<NativeClientState, 'optimisticMessages' | 'live' | 'notices'>,
  stored: StoredEntries,
): ConversationEntry[] {
  const letters = new Set(stored.letterIds);
  return [
    ...optimisticMessages.flatMap((sent) => {
      if (letters.has(sent.messageId)) return [];
      letters.add(sent.messageId);
      return [sentEntry(sent)];
    }),
    ...liveEntries(live, stored),
    ...notices.map(noticeEntry),
  ];
}

const collapsed = new WeakMap<ConversationEntry, ConversationEntry>();

/** Thoughts out of the way: the one being thought is a line without words, the others are not there. */
export function withoutReasoning(
  entries: readonly ConversationEntry[],
): ConversationEntry[] {
  return entries.flatMap((entry) => {
    if (entry.kind !== 'reasoning') return [entry];
    if (!entry.streaming) return [];
    const known = collapsed.get(entry) ?? { ...entry, text: '' };
    collapsed.set(entry, known);
    return [known];
  });
}

/** Everything stored that has been read, however far up. */
export const storedMessages = (
  state: Pick<NativeClientState, 'history' | 'transcriptMessages'>,
): NativeClientState['transcriptMessages'] =>
  state.history?.messages ?? state.transcriptMessages;
