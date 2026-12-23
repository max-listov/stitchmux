import { z } from 'zod';
import {
  ApplicationPolicyMetadataRecordSchema,
  PolicyDigestSchema,
  PolicyIdSchema,
} from './reference.ts';

const PathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      value.startsWith('/') &&
      !value.includes('\0') &&
      (value === '/' ||
        value
          .slice(1)
          .split('/')
          .every((part) => part !== '' && part !== '.' && part !== '..')),
    'canonical absolute path required',
  );

/** Host configuration only. Public requests carry a reference, never these paths or source text. */
export const PolicySourceSchema = z
  .object({ id: PolicyIdSchema, path: PathSchema, sha256: PolicyDigestSchema })
  .strict();
const NativeSkillSchema = PolicySourceSchema.extend({ name: PolicyIdSchema }).strict();
const hostFields = {
  revision: PolicyIdSchema,
  trustedRoots: z.array(PathSchema).min(1).max(16),
};
const CodexAgentPolicySchema = z
  .object({
    ...hostFields,
    runtime: z.literal('codex'),
    instructionSources: z.array(PolicySourceSchema).max(16).default([]),
    skills: z.array(NativeSkillSchema).max(16).default([]),
  })
  .strict()
  .refine(
    (value) => value.instructionSources.length + value.skills.length > 0,
    'policy requires a canonical source',
  );
const OpenCodeAgentPolicySchema = z
  .object({
    ...hostFields,
    runtime: z.literal('opencode'),
    agent: z.object({ name: PolicyIdSchema, source: PolicySourceSchema }).strict(),
    denyTools: z.array(PolicyIdSchema).max(64).default([]),
  })
  .strict();
const HostAgentPolicySchema = z.discriminatedUnion('runtime', [
  CodexAgentPolicySchema,
  OpenCodeAgentPolicySchema,
]);
export const AgentPoliciesSchema = z
  .record(PolicyIdSchema, HostAgentPolicySchema)
  .default({});
export type AgentPolicies = z.infer<typeof AgentPoliciesSchema>;
export type PolicySource = z.infer<typeof PolicySourceSchema>;

const PrivateSourceSchema = PolicySourceSchema.extend({ body: z.string() }).strict();
export const MaterializedPolicySchema = z.discriminatedUnion('runtime', [
  z
    .object({
      runtime: z.literal('codex'),
      metadata: ApplicationPolicyMetadataRecordSchema,
      instructionSources: z.array(PrivateSourceSchema),
      skills: z.array(PrivateSourceSchema.extend({ name: PolicyIdSchema }).strict()),
    })
    .strict(),
  z
    .object({
      runtime: z.literal('opencode'),
      metadata: ApplicationPolicyMetadataRecordSchema,
      agent: z
        .object({ name: PolicyIdSchema, source: PrivateSourceSchema, prompt: z.string() })
        .strict(),
      denyTools: z.array(PolicyIdSchema),
    })
    .strict(),
]);
export type MaterializedPolicy = z.infer<typeof MaterializedPolicySchema>;
