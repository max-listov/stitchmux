import { z } from 'zod';
import { defineContract } from '../control/schema/define.ts';

/**
 * The daemon's answer to a fleet reader on another machine (`peerRead.ts`), on the local control
 * socket. Kept apart from the answers so the relaying command loads only this and a client — the
 * point of the relay is not to evaluate the code that builds the rows.
 *
 * Local and internal: served beside the published control contracts, not part of them.
 */
const KnownSchema = z.array(z.string().regex(/^[0-9a-f]{16}$/)).max(4096);
const AnswerSchema = z.record(z.string(), z.unknown());
const RowsReadSchema = z.object({ known: KnownSchema }).strict();
const ChatLogReadSchema = z
  .object({
    limit: z.number().int().min(1).max(1000),
    known: KnownSchema,
    until: z.iso.datetime().nullable().default(null),
    between: z.array(z.string().min(1).max(256)).max(2).default([]),
  })
  .strict();

export const peerReadContract = defineContract(
  { prefix: 'stitchmux-peer-read', scope: 'local' },
  {
    list: {
      method: 'POST',
      path: '/list',
      desc: "This machine's session list, packed against the rows the reader holds",
      input: RowsReadSchema,
      output: AnswerSchema,
    },
    identities: {
      method: 'POST',
      path: '/identities',
      desc: "Who this machine's sessions are, packed against the rows the reader holds",
      input: RowsReadSchema,
      output: AnswerSchema,
    },
    'chat-log': {
      method: 'POST',
      path: '/chat-log',
      desc: "This machine's chat log, newest rows, packed against the rows the reader holds",
      input: ChatLogReadSchema,
      output: AnswerSchema,
    },
  },
);
