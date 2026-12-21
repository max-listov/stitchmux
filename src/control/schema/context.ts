import { z } from 'zod';
import { ManagedPeerOutputSchema } from '../../chat/identitySchema.ts';
import {
  ControlHandoffReadSchema,
  ControlHandoffResultSchema,
} from '../../context/handoffSchema.ts';
import {
  CompactRequestSchema,
  ContextOperationSchema,
  NativeHistoryPageSchema,
  NativeHistoryQuerySchema,
} from '../../context/schema.ts';
import { SelectionReadSchema } from './selection.ts';

export { ControlHandoffReadSchema, ControlHandoffResultSchema };
export const ControlHistoryReadSchema = SelectionReadSchema.extend(
  NativeHistoryQuerySchema.shape,
).strict();
export const ControlHistoryResultSchema = z.object({
  ...NativeHistoryPageSchema.shape,
  target: ManagedPeerOutputSchema,
  registrationGeneration: z.uuid(),
});
export const ControlCompactSchema = SelectionReadSchema.extend(CompactRequestSchema.shape).strict();
export const ControlContextOperationReadSchema = SelectionReadSchema.extend({
  operationId: z.uuid(),
}).strict();
export const PublicContextOperationSchema = ContextOperationSchema.omit({
  markerBefore: true,
}).strip();
export const ControlContextOperationResultSchema = z.object({
  target: ManagedPeerOutputSchema,
  registrationGeneration: z.uuid(),
  operation: PublicContextOperationSchema.nullable(),
});
