import { z } from 'zod';
import { AgentKindSchema, ManagedPeerOutputSchema } from '../chat/identitySchema.ts';
import { SelectionReadSchema } from '../control/schema/selection.ts';

export const HANDOFF_LIMITS = {
  maxMessages: 64,
  defaultMessages: 24,
  maxBytes: 96 * 1024,
  defaultBytes: 32 * 1024,
  maxItemBytes: 8 * 1024,
} as const;

export const HandoffNotTransferredKindSchema = z.enum([
  'attachments',
  'hiddenReasoning',
  'internalToolState',
]);
export type HandoffNotTransferredKind = z.infer<typeof HandoffNotTransferredKindSchema>;

export const HandoffMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  turnId: z.string().min(1).max(256),
  itemId: z.string().min(1).max(256),
  truncated: z.boolean().optional(),
});
export type HandoffMessage = z.infer<typeof HandoffMessageSchema>;

export const ControlHandoffReadSchema = SelectionReadSchema.extend({
  maxMessages: z.number().int().min(1).max(HANDOFF_LIMITS.maxMessages).optional(),
  maxBytes: z.number().int().min(1024).max(HANDOFF_LIMITS.maxBytes).optional(),
}).strict();
export type ControlHandoffRead = z.output<typeof ControlHandoffReadSchema>;

export const ControlHandoffResultSchema = z.object({
  target: ManagedPeerOutputSchema,
  registrationGeneration: z.uuid(),
  sourceRuntime: AgentKindSchema,
  sourceModel: z.string().min(1).max(256).nullable(),
  workspace: z.string().min(1),
  messages: z.array(HandoffMessageSchema).max(HANDOFF_LIMITS.maxMessages),
  truncatedMessages: z.number().int().nonnegative(),
  omittedBytes: z.number().int().nonnegative(),
  notTransferred: z.array(HandoffNotTransferredKindSchema).max(8),
  exportedAt: z.iso.datetime(),
});
export type ControlHandoffResult = z.infer<typeof ControlHandoffResultSchema>;
