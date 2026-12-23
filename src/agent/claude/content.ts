import { rec } from '../transcript/normalize.ts';

/**
 * What a person or the runtime queued while a turn was running.
 *
 * A prompt that arrives mid-turn is not written as a `user` entry: it is an `attachment` whose
 * `queued_command` carries the text (or content blocks) and the time. The runtime's own queued
 * words — the notice that a background task ended — take the same shape. Read as nothing, a
 * person's mid-turn message was missing from the conversation it was said in.
 */
export function queuedCommand(entry: Record<string, unknown>): unknown[] | null {
  if (entry.type !== 'attachment') return null;
  const attachment = rec(entry.attachment);
  if (attachment?.type !== 'queued_command') return null;
  const prompt = attachment.prompt;
  if (Array.isArray(prompt)) return prompt;
  return typeof prompt === 'string' && prompt !== ''
    ? [{ type: 'text', text: prompt }]
    : [];
}

/**
 * A message that is one paste and nothing else, without the frame the client records around it.
 *
 * The client marks what was pasted rather than typed. stitchmux delivers a letter by pasting it, and a
 * person pastes whole messages too: read with the frame on, a letter had no header where one is
 * looked for, and both passed for the harness's own records.
 */
const WHOLE_PASTE =
  /^\s*<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">\s*$/;

const unframed = (text: string): string => WHOLE_PASTE.exec(text)?.[2] ?? text;

const unframedItem = (item: unknown): unknown => {
  const block = rec(item);
  if (block?.type !== 'text' || typeof block.text !== 'string') return item;
  const text = unframed(block.text);
  return text === block.text ? item : { ...block, text };
};

/** The native message's original block positions, independent of the displayed window. */
export function contentItems(entry: Record<string, unknown>): unknown[] {
  // A copy of what was sent to the model, kept by hash and without a time. Everything in it is
  // already in the conversation as its own dated entry; read as a message it said every line twice,
  // the second time undated.
  if (entry.type === 'api-request-blob') return [];
  const queued = queuedCommand(entry);
  if (queued !== null) return queued.map(unframedItem);
  const content = rec(entry.message)?.content;
  const items = Array.isArray(content)
    ? content
    : typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : [];
  return entry.type === 'user' ? items.map(unframedItem) : items;
}
