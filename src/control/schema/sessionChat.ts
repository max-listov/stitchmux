import { z } from 'zod';
import { ManagedPeerOutputSchema, ManagedPeerSchema } from '../../chat/identitySchema.ts';

export const SessionChatRequestSchema = z
  .object({
    target: ManagedPeerSchema,
    /** Explicit session override, or `null` to clear the override and inherit the machine default. */
    enabled: z.boolean().nullable(),
  })
  .strict();
export type SessionChatRequest = z.infer<typeof SessionChatRequestSchema>;

export const SessionChatResponseSchema = z.object({
  target: ManagedPeerOutputSchema,
  /** Stored per-session override after the update (`null` when inheriting machine default). */
  override: z.boolean().nullable(),
  /** Effective inter-agent chat state after the update (`override ?? machine.chatEnabled`). */
  chatEnabled: z.boolean(),
});
export type SessionChatResponse = z.infer<typeof SessionChatResponseSchema>;
