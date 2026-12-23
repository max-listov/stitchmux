import { z } from 'zod';

/**
 * What a runtime writes on the user's side of a conversation in its own name. A command and its
 * output, the end of a background task, a reminder, the summary a compacted conversation restarts
 * from: all of them are stored as user messages, and none of them is something the user said.
 */
export const HarnessNoteSchema = z.discriminatedUnion('kind', [
  /** A slash command the user ran. */
  z.object({ kind: z.literal('command'), name: z.string(), args: z.string().nullable() }),
  /** A shell command the user ran from the prompt, without the agent. */
  z.object({ kind: z.literal('shell'), text: z.string() }),
  /** What either of them printed, without terminal colors. */
  z.object({
    kind: z.literal('output'),
    stream: z.enum(['out', 'err']),
    text: z.string(),
  }),
  /** A background task or a spawned agent ended, or reported. */
  z.object({
    kind: z.literal('task'),
    taskIds: z.array(z.string()),
    status: z.enum(['completed', 'failed', 'killed', 'stopped', 'running', 'unknown']),
    summary: z.string().nullable(),
    outputFile: z.string().nullable(),
    /** The call that started it. */
    toolCallId: z.string().nullable(),
    /** The rest of what the notice says, by the name of its field: `result`, `note`, `usage`. */
    details: z.array(z.object({ name: z.string(), text: z.string() })),
    /** The text was cut before its end, so the last detail may be a part of what was written. */
    truncated: z.boolean(),
  }),
  z.object({ kind: z.literal('reminder'), text: z.string() }),
  /** What a hook answered. */
  z.object({ kind: z.literal('hook'), text: z.string() }),
  /** Where a session runs: its folder, shell, date. */
  z.object({
    kind: z.literal('environment'),
    facts: z.array(z.object({ name: z.string(), value: z.string() })),
  }),
  /** Rules of a project or a user, put into the first message. */
  z.object({ kind: z.literal('instructions'), text: z.string() }),
  /** Work handed over by another conversation of the same runtime. */
  z.object({
    kind: z.literal('delegation'),
    threadId: z.string().nullable(),
    text: z.string(),
  }),
  z.object({ kind: z.literal('compaction'), text: z.string() }),
  /** The user, or the runtime, stopped the answer. */
  z.object({ kind: z.literal('interrupted'), text: z.string() }),
  z.object({ kind: z.literal('skill'), folder: z.string(), text: z.string() }),
  /** The size or the source of a picture the agent looked at. */
  z.object({ kind: z.literal('picture'), text: z.string() }),
  /** An instruction to the agent about the records around it; it says nothing to a reader. */
  z.object({ kind: z.literal('caveat'), text: z.string() }),
  /** A record of a runtime this release knows no better. */
  z.object({ kind: z.literal('other'), tag: z.string(), text: z.string() }),
]);
export type HarnessNote = z.infer<typeof HarnessNoteSchema>;

export const MessagePartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  /** Text the user pasted, as the runtime marked it. */
  z.object({ type: z.literal('pasted'), text: z.string() }),
  z.object({
    type: z.literal('note'),
    note: HarnessNoteSchema,
    /** The note in one line for a reader; null when it tells a reader nothing. */
    line: z.string().nullable(),
  }),
]);
export type MessagePart = z.infer<typeof MessagePartSchema>;
