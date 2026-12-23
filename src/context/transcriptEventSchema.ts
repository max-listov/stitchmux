import { z } from 'zod';
import { TranscriptMessageSchema } from '../agent/transcript/messageSchema.ts';
import { TranscriptJsonSchema } from './transcriptJsonSchema.ts';

/** Of the whole conversation, not of what this frame carries. */
const totals = {
  stats: TranscriptJsonSchema.shape.stats,
  /** When it was last written to; null where it is kept in no file. */
  mtimeMs: TranscriptJsonSchema.shape.cursor.shape.mtimeMs,
};

/**
 * A stored conversation as it is written. `opened` gives its recent end and starts the reading over;
 * each `changed` gives the messages that are new or say something else now, by their `id`. What is
 * above the recent end is read in pages with `transcript.read` and `before`.
 *
 * A reading too large for one frame continues in the next: until `more` is false, what has come is a
 * part of it.
 */
export const TranscriptEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('opened'),
    /** Of the stored conversation. Another one in the place of the first has another. */
    conversation: z.string(),
    /** As `transcript.read` answers them. */
    session: TranscriptJsonSchema.shape.session,
    source: TranscriptJsonSchema.shape.source,
    ...totals,
    window: TranscriptJsonSchema.shape.window,
    messages: z.array(TranscriptMessageSchema),
    more: z.boolean(),
  }),
  z.object({
    type: z.literal('changed'),
    ...totals,
    lastLine: z.number().int(),
    messages: z.array(TranscriptMessageSchema),
    /** Messages that are gone: a result that has joined its call. */
    removed: z.array(z.string()),
    more: z.boolean(),
  }),
  /** There is nothing to read now, and why; the stream goes on and opens when there is. */
  z.object({ type: z.literal('unavailable'), reason: z.string() }),
]);
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>;
