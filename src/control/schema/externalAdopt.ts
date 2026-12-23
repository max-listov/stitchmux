import { z } from 'zod';
import {
  AppNamespaceSchema,
  ManagedPeerOutputSchema,
  RC_PREFIX_RE,
  SESSION_NAME_RE,
} from '../../chat/identitySchema.ts';
import { ProfileNameSchema } from '../../config/claudeProfileSchema.ts';
import { NativeSessionSchema } from '../../config/launchSchema.ts';
import {
  ExternalCapabilitiesSchema,
  ExternalOriginSchema,
  ExternalStorageSchema,
  WriterEvidenceSchema,
  WriterRuntimeSchema,
} from '../../external/sessionSchema.ts';
import {
  SandboxPolicySchema,
  SessionResourceLimitsOutputSchema,
} from '../../runtime/sandboxSchema.ts';

/** Bounded discovery defaults and wire payload limits for `external.discover`. */
export const EXTERNAL_DISCOVER_DEFAULT_LIMIT = 64;
export const EXTERNAL_DISCOVER_MAX_ROWS = 256;
export const EXTERNAL_DISCOVER_MAX_BYTES = 512 * 1024;

export const ExternalDiscoverProviderSchema = z.enum(['antigravity', 'codex', 'claude']);
export type ExternalDiscoverProvider = z.infer<typeof ExternalDiscoverProviderSchema>;

export const ExternalAdoptModeSchema = z.enum(['cold', 'takeover', 'fork']);
export type ExternalAdoptMode = z.infer<typeof ExternalAdoptModeSchema>;

export const SessionNameSchema = z.string().min(1).max(256).regex(SESSION_NAME_RE);
export type SessionName = z.infer<typeof SessionNameSchema>;

export const ExternalDiscoverRequestSchema = z
  .object({
    provider: ExternalDiscoverProviderSchema.optional(),
    profile: ProfileNameSchema.optional(),
    threadId: z.string().min(1).max(128).optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(EXTERNAL_DISCOVER_MAX_ROWS)
      .default(EXTERNAL_DISCOVER_DEFAULT_LIMIT),
  })
  .strict();
export type ExternalDiscoverRequest = z.input<typeof ExternalDiscoverRequestSchema>;
export type ExternalDiscoverRequestOutput = z.output<
  typeof ExternalDiscoverRequestSchema
>;

/**
 * Bounded external discovery row projected over the control wire.
 * Deliberately omits host storage paths (`path`) and transcript snippets (`lastMessage`).
 */
export const ExternalDiscoverRowSchema = z.object({
  key: z.string().min(1).max(256),
  provider: ExternalDiscoverProviderSchema,
  host: z.string().regex(RC_PREFIX_RE).max(128),
  threadId: z.uuid(),
  profile: ProfileNameSchema.optional(),
  dir: z.string().startsWith('/').max(4_096).nullable(),
  /**
   * The provider's own name for the conversation — what its app lists it as. `null` when the
   * provider has not named it: an Antigravity conversation before its title is generated, and every
   * Codex and Claude conversation (their stores' names are not read).
   */
  title: z.string().max(256).nullable(),
  updatedAt: z.iso.datetime().nullable(),
  storage: ExternalStorageSchema,
  origin: ExternalOriginSchema,
  writerEvidence: WriterEvidenceSchema,
  writerRuntime: WriterRuntimeSchema.nullable(),
  capabilities: ExternalCapabilitiesSchema,
});
export type ExternalDiscoverRow = z.infer<typeof ExternalDiscoverRowSchema>;

export const ExternalDiscoverResultSchema = z.object({
  machine: z.string().min(1).max(128),
  observedAt: z.iso.datetime(),
  truncated: z.boolean(),
  omitted: z.number().int().nonnegative(),
  sessions: z.array(ExternalDiscoverRowSchema).max(EXTERNAL_DISCOVER_MAX_ROWS),
});
export type ExternalDiscoverResult = z.infer<typeof ExternalDiscoverResultSchema>;

export const ExternalAdoptRequestSchema = z
  .object({
    provider: ExternalDiscoverProviderSchema,
    threadId: z.string().min(1).max(128),
    name: SessionNameSchema.optional(),
    profile: ProfileNameSchema.optional(),
    mode: ExternalAdoptModeSchema.default('cold'),
    confirmWriterPid: z.number().int().min(2).optional(),
    confirmWriterStartTime: z.string().min(1).max(128).optional(),
    chatEnabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === 'takeover') {
      if (value.confirmWriterPid === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['confirmWriterPid'],
          message: 'takeover mode requires confirmWriterPid',
        });
      }
      if (value.confirmWriterStartTime === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['confirmWriterStartTime'],
          message: 'takeover mode requires confirmWriterStartTime',
        });
      }
      return;
    }
    if (value.confirmWriterPid !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['confirmWriterPid'],
        message: 'confirmWriterPid is only allowed in takeover mode',
      });
    }
    if (value.confirmWriterStartTime !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['confirmWriterStartTime'],
        message: 'confirmWriterStartTime is only allowed in takeover mode',
      });
    }
  });
export type ExternalAdoptRequest = z.input<typeof ExternalAdoptRequestSchema>;
export type ExternalAdoptRequestOutput = z.output<typeof ExternalAdoptRequestSchema>;

/** Identity of a newly promoted managed session matching `session.create` receipts. */
export const ControlSessionIdentitySchema = z.object({
  target: ManagedPeerOutputSchema,
  workspace: z.string().startsWith('/').max(4_096),
  registrationGeneration: z.uuid().nullable(),
  nativeSession: NativeSessionSchema.optional(),
  appNamespace: AppNamespaceSchema.optional(),
  sandbox: SandboxPolicySchema.optional(),
  resourceLimits: SessionResourceLimitsOutputSchema.optional(),
});
export type ControlSessionIdentity = z.infer<typeof ControlSessionIdentitySchema>;

export const ExternalAdoptReceiptSchema = z.object({
  session: ControlSessionIdentitySchema,
  provider: ExternalDiscoverProviderSchema,
  threadId: z.uuid(),
  profile: ProfileNameSchema.optional(),
  mode: ExternalAdoptModeSchema,
  terminatedPid: z.number().int().positive().nullable(),
  chatEnabled: z.boolean(),
});
export type ExternalAdoptReceipt = z.infer<typeof ExternalAdoptReceiptSchema>;
