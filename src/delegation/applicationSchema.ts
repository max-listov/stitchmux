import { z } from 'zod';
import { RC_PREFIX_RE } from '../chat/identitySchema.ts';
import { MessageAttributionSchema } from '../chat/originSchema.ts';

const applicationParentFields = {
  kind: z.literal('application'),
  machine: z.string().regex(RC_PREFIX_RE),
  applicationId: MessageAttributionSchema.shape.applicationId,
  authorityId: z.uuid(),
};
/** An application run is an attested authority, never a managed session registration. */
export const ApplicationParentSchema = z.object(applicationParentFields).strict();
export const ApplicationParentOutputSchema = z.object(applicationParentFields);

const applicationBindingFields = {
  ...MessageAttributionSchema.shape,
  actor: z.literal('agent'),
  revision: z.string().min(1).max(128),
};
export const ApplicationBindingSchema = z.object(applicationBindingFields).strict();
export const ApplicationBindingOutputSchema = z.object(applicationBindingFields);

const policyFields = {
  access: z.enum(['read-only', 'workspace-write']),
  readScope: z.literal('host'),
  workspace: z.string().startsWith('/').max(4096),
  network: z.literal(false),
};
const PolicySchema = z.object(policyFields).strict();
const PolicyOutputSchema = z.object(policyFields);

const applicationDelegationGrantCommonFields = {
  leaseMs: z.number().int().min(1_000).max(60_000),
  lifetimeMs: z.number().int().min(1_000).max(86_400_000),
};
/** Strict host-config schema for `machine.json` (`applicationDelegationAuthorities`). */
export const ApplicationDelegationGrantSchema = z
  .object({
    binding: ApplicationBindingSchema,
    policy: PolicySchema,
    ...applicationDelegationGrantCommonFields,
  })
  .strict();
/** Forward-tolerant wire-output schema for `delegation.application.capabilities`. */
export const ApplicationDelegationGrantOutputSchema = z.object({
  binding: ApplicationBindingOutputSchema,
  policy: PolicyOutputSchema,
  ...applicationDelegationGrantCommonFields,
});

const applicationAuthorityOpenFields = {
  operationId: z.uuid(),
  conversationId: z.string().min(1).max(256),
  runId: z.string().min(1).max(256),
  sourceMessageRef: z.string().min(1).max(256),
  authorizationQuote: z
    .string()
    .min(1)
    .max(4000)
    .refine((value) => value.trim().length > 0),
};
export const ApplicationAuthorityOpenSchema = z
  .object({
    ...applicationAuthorityOpenFields,
    binding: ApplicationBindingSchema,
  })
  .strict();

export const ApplicationAuthorityParentOutputSchema = z.object({
  target: ApplicationParentOutputSchema,
  registrationGeneration: z.uuid(),
});
export const ApplicationAuthoritySelectorSchema = z
  .object({
    parent: z
      .object({
        target: ApplicationParentSchema,
        registrationGeneration: z.uuid(),
      })
      .strict(),
  })
  .strict();
export const ApplicationAuthorityUpdateSchema = ApplicationAuthoritySelectorSchema.extend(
  {
    operationId: z.uuid(),
    expectedExpiresAt: z.iso.datetime().optional(),
  },
).strict();

const applicationAuthorityTailFields = {
  caller: z.string().regex(RC_PREFIX_RE),
  assurance: z.literal('application-attested'),
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  deadlineAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  lastOperationId: z.uuid(),
};
/** Forward-tolerant wire-output schema for `delegation.application.{open,renew,close}`. */
export const ApplicationAuthoritySchema = z.object({
  ...applicationAuthorityOpenFields,
  binding: ApplicationBindingOutputSchema,
  parent: ApplicationAuthorityParentOutputSchema,
  policy: PolicyOutputSchema,
  ...applicationAuthorityTailFields,
});
/** Strict disk-storage schema for `application-authorities/<id>.json`. */
export const ApplicationAuthorityRecordSchema = z
  .object({
    ...applicationAuthorityOpenFields,
    binding: ApplicationBindingSchema,
    parent: ApplicationAuthoritySelectorSchema.shape.parent,
    policy: PolicySchema,
    ...applicationAuthorityTailFields,
  })
  .strict();
export const ApplicationAuthorityCapabilitiesSchema = z.object({
  bindings: z.array(ApplicationDelegationGrantOutputSchema).max(64),
  assurance: z.literal('application-attested'),
  requiresTrustedRunAttestation: z.literal(true),
});
