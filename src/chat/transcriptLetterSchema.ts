import { z } from 'zod';
import { TranscriptMessageEnvelopePeerSchema } from './envelope.ts';
import { SentLetterStateSchema } from './sentLetterSchema.ts';

/**
 * A letter a tool call sent: `stitchmux msg …` run by the agent, as the record of the machine it ran
 * on has it. The counterpart of `envelope`, which is the letter a user message brought.
 */
export const TranscriptLetterSchema = z.object({
  state: z
    .union([SentLetterStateSchema, z.enum(['sending', 'failed'])])
    .describe(
      'sending: the command still runs. failed: the command ended with an error and sent nothing. The rest say what became of the letter it sent.',
    ),
  /** The letter in the record; null while it is being sent and when it was not. */
  id: z.string().nullable(),
  /** The recipient as it is shown: `host-a:agent-a`, `owner`. */
  to: z.string(),
  /** The recipient's coordinates, when it is a session or a Codex App thread. */
  peer: TranscriptMessageEnvelopePeerSchema.nullable(),
  task: z.string().nullable(),
  /** What was written. Null when only the command knows it: a text taken from a file or a variable
   *  is known once the letter is recorded. */
  text: z.string().nullable(),
});
export type TranscriptLetter = z.infer<typeof TranscriptLetterSchema>;
