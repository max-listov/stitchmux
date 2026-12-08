import { z } from 'zod';
import { ManagedPeerOutputSchema, ManagedPeerSchema } from '../chat/identitySchema.ts';
import {
  ApplicationAuthorityParentOutputSchema,
  ApplicationAuthoritySelectorSchema,
  ApplicationParentOutputSchema,
  ApplicationParentSchema,
} from './applicationSchema.ts';

const delegatedPolicyFields = {
  access: z.enum(['read-only', 'workspace-write', 'full-access']),
  readScope: z.literal('host'),
  workspace: z.string().startsWith('/').max(4096),
  network: z.literal(false),
};
/** Read access covers the host; write access is limited to the canonical workspace. */
export const DelegatedPolicySchema = z.object(delegatedPolicyFields).strict();
export const DelegatedPolicyOutputSchema = z.object(delegatedPolicyFields);
export type DelegatedPolicy = z.infer<typeof DelegatedPolicySchema>;
export const DelegationParentSchema = z
  .object({
    target: z.union([ManagedPeerSchema, ApplicationParentSchema]),
    registrationGeneration: z.uuid(),
  })
  .strict();
export const DelegationParentOutputSchema = z.object({
  target: z.union([ManagedPeerOutputSchema, ApplicationParentOutputSchema]),
  registrationGeneration: z.uuid(),
});
const delegationTailFields = {
  requestId: z.uuid(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
};
const delegationDeadlineField = { deadlineAt: z.iso.datetime().optional() };
export const DelegationRequestSchema = z
  .object({
    parent: DelegationParentSchema,
    policy: DelegatedPolicySchema,
    ...delegationDeadlineField,
  })
  .strict();
export type DelegationRequest = z.infer<typeof DelegationRequestSchema>;
/** Host-owned grants are exact registrations, never inferred from names or prompts. */
export const DelegationAuthoritySchema = DelegationRequestSchema;
/** Forward-tolerant wire-output schema for active delegation metadata. */
export const DelegationSchema = z.object({
  parent: DelegationParentOutputSchema,
  policy: DelegatedPolicyOutputSchema,
  ...delegationDeadlineField,
  ...delegationTailFields,
  applicationAuthority: ApplicationAuthorityParentOutputSchema.optional(),
});
/** Strict disk-storage variant for `create-requests.json`. */
export const DelegationRecordSchema = DelegationRequestSchema.extend({
  ...delegationTailFields,
  applicationAuthority: ApplicationAuthoritySelectorSchema.shape.parent.optional(),
}).strict();
export type Delegation = z.infer<typeof DelegationSchema>;
export const DelegationEvidenceSchema = z.object({
  delegation: DelegationSchema,
  state: z.enum(['applied', 'unavailable']),
  generation: z.uuid().nullable(),
  observedAt: z.iso.datetime(),
});

export const DelegationCancelSchema = z
  .object({
    parent: DelegationParentSchema,
    target: ManagedPeerSchema,
    registrationGeneration: z.uuid(),
    operationId: z.uuid(),
  })
  .strict();
export const DelegationCancelReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  registrationGeneration: z.uuid(),
  operationId: z.uuid(),
  stopped: z.literal(true),
});
