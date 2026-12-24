import { z } from 'zod';
import { ManagedPeerOutputSchema, ManagedPeerSchema } from '../../chat/identitySchema.ts';

export const TerminalMenuSchema = z.object({
  /** Which startup menu it is. A permission is none of them: it has `permission`. */
  kind: z.enum([
    'folder-trust',
    'declared-permissions',
    'resume-picker',
    'external-imports',
    'unrecognised',
  ]),
  title: z.string().max(256),
  options: z
    .array(z.object({ id: z.string().max(64), label: z.string().max(256) }))
    .max(20),
  selected: z.int().min(0).max(19).nullable(),
  /** What is asked about, or the screen itself when the menu is not one we read. */
  detail: z.string().max(16_000).optional(),
  /** The agent asks whether it may do what `detail` shows. */
  permission: z
    .object({
      /** Lines of the question above the visible ones: `detail` does not have them. */
      hiddenLines: z.int().min(0),
      /** The agent refuses by itself after this long. */
      autoDenySeconds: z.int().min(0).nullable(),
    })
    .optional(),
});
export const TerminalPromptReadSchema = z.object({ target: ManagedPeerSchema }).strict();
export const TerminalPromptResultSchema = z.object({
  target: ManagedPeerOutputSchema,
  observationId: z.uuid().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  menu: TerminalMenuSchema.nullable(),
});
export const TerminalPromptRespondSchema = z
  .object({
    target: ManagedPeerSchema,
    observationId: z.uuid(),
    optionId: z.string().min(1).max(64),
  })
  .strict();
export const TerminalPromptReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  observationId: z.uuid(),
  optionId: z.string(),
  outcome: z.literal('submitted'),
});

export const TerminalModelSchema = z
  .object({
    target: ManagedPeerSchema,
    /** The name of the model as `model.list` of the session shows it. */
    model: z.string().min(1).max(128),
    /** Left as Claude has it for that model when absent. */
    effort: z.string().min(1).max(64).optional(),
  })
  .strict();
export const TerminalModelReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  model: z.string(),
  effort: z.string().optional(),
  /** What Claude answered to the choice. */
  said: z.string().max(256),
});

export const TerminalInterruptReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  outcome: z.literal('interrupted'),
});
