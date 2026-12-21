import { z } from 'zod';
import {
  AppIdSchema,
  AppNamespaceSchema,
  ManagedPeerOutputSchema,
  ManagedPeerSchema,
} from '../../chat/identitySchema.ts';
import {
  type GrantMessageOrigin,
  GrantMessageOriginInputOutputSchema,
  GrantMessageOriginInputSchema,
  GrantMessageOriginRecordSchema,
  GrantMessageOriginSchema,
  grantOriginRevision,
  TERMINAL_CLIENT_APPLICATION_ID,
} from '../../chat/originSchema.ts';
import { GrantSessionEnvironmentSchema } from '../../runtime/envOverlaySchema.ts';
import {
  SandboxPolicySchema,
  SessionResourceLimitsOutputSchema,
  SessionResourceLimitsSchema,
} from '../../runtime/sandboxSchema.ts';

/** Dedicated local IPC header carrying a scoped App Grant capability token. */
export const APP_GRANT_HEADER = 'x-stitchmux-grant';

export { AppIdSchema, AppNamespaceSchema };
export type AppId = z.infer<typeof AppIdSchema>;
export type AppNamespace = z.infer<typeof AppNamespaceSchema>;

/**
 * Session visibility scope for an App Grant:
 * - `owned-only`: sessions created in this grant's `appNamespace` plus sessions explicitly bound to
 *   its `appId` via `session.bind`.
 * - `explicit-bindings`: ONLY sessions explicitly bound to this `appId` via `session.bind`.
 *   Sessions created by the grant itself receive `appNamespace` (not `appBindings`) and are NOT
 *   visible to an `explicit-bindings` grant until explicitly bound.
 * - `all`: all managed sessions on this host (required when `allowedWorkspaces` is `null`).
 */
export const GrantScopeModeSchema = z.enum(['owned-only', 'explicit-bindings', 'all']);
export type GrantScopeMode = z.infer<typeof GrantScopeModeSchema>;

export const GrantProfilePatternSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^(?:\*|(?:claude|codex|opencode|antigravity|custom):(?:\*|[a-zA-Z0-9._-]+))$/);

export const GrantOperationNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-zA-Z0-9._-]*$/);

function refineGrantMessageOrigin(
  value: {
    readonly grantId: string;
    readonly appId: string;
    readonly operations: readonly string[];
    readonly messageOrigin?: GrantMessageOrigin | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.messageOrigin === undefined) return;
  if (value.appId === TERMINAL_CLIENT_APPLICATION_ID) {
    ctx.addIssue({
      code: 'custom',
      path: ['appId'],
      message: 'Built-in terminal applicationId cannot carry grant messageOrigin',
    });
  }
  if (!value.operations.includes('message.send')) {
    ctx.addIssue({
      code: 'custom',
      path: ['operations'],
      message: 'Grant messageOrigin requires the message.send operation',
    });
  }
  if (value.messageOrigin.revision !== grantOriginRevision(value.grantId)) {
    ctx.addIssue({
      code: 'custom',
      path: ['messageOrigin', 'revision'],
      message: 'Grant messageOrigin revision must match its grantId',
    });
  }
}

const appGrantCommonFields = {
  grantId: z.uuid(),
  appId: AppIdSchema,
  appNamespace: AppNamespaceSchema,
  label: z.string().min(1).max(128).nullable().default(null),
  scope: GrantScopeModeSchema,
  operations: z.array(GrantOperationNameSchema).max(128),
  profiles: z.array(GrantProfilePatternSchema).max(64).default([]),
  allowedWorkspaces: z.array(z.string().startsWith('/').max(4_096)).max(64).nullable(),
  sandbox: SandboxPolicySchema.optional(),
  sessionEnvironment: GrantSessionEnvironmentSchema.default([]),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable().default(null),
  revokedAt: z.iso.datetime().nullable().default(null),
};

export const AppGrantPublicSchema = z
  .object({
    ...appGrantCommonFields,
    resourceLimits: SessionResourceLimitsOutputSchema.optional(),
    messageOrigin: GrantMessageOriginSchema.optional(),
  })
  .superRefine(refineGrantMessageOrigin);
export type AppGrantPublic = z.infer<typeof AppGrantPublicSchema>;

export const AppGrantRecordSchema = z
  .object({
    ...appGrantCommonFields,
    resourceLimits: SessionResourceLimitsSchema.optional(),
    messageOrigin: GrantMessageOriginRecordSchema.optional(),
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
  .superRefine(refineGrantMessageOrigin);
export type AppGrantRecord = z.infer<typeof AppGrantRecordSchema>;

export const GrantIssueInputSchema = z
  .object({
    appId: AppIdSchema,
    appNamespace: AppNamespaceSchema.optional(),
    label: z.string().min(1).max(128).nullable().optional(),
    scope: GrantScopeModeSchema.default('owned-only'),
    operations: z.array(GrantOperationNameSchema).max(128).optional(),
    /** Profile allowlist (`<agent>:<name>`, `<agent>:*`, `*`). Empty/omitted permits only `default`. */
    profiles: z.array(GrantProfilePatternSchema).max(64).optional(),
    /**
     * Allowed workspace root directories for `session.create`, `session.fork`, `external.adopt`,
     * and `directory.list`.
     * Empty/omitted forbids those operations (and `grant.request` rejects requests that include them);
     * `null` permits any workspace and requires `scope: 'all'`.
     */
    allowedWorkspaces: z.array(z.string().startsWith('/').max(4_096)).max(64).nullable().optional(),
    sandbox: SandboxPolicySchema.optional(),
    resourceLimits: SessionResourceLimitsSchema.optional(),
    /** Optional per-grant message origin binding for this grant's own `appId` (local host only, `ownerNotifications: false`). */
    messageOrigin: GrantMessageOriginInputSchema.optional(),
    /** Optional allowlist of per-session environment variable names the grant may pass in `session.create` / `session.wake`. */
    sessionEnvironment: GrantSessionEnvironmentSchema.optional(),
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(365 * 24 * 3600)
      .nullable()
      .optional(),
  })
  .strict();
export type GrantIssueInput = z.input<typeof GrantIssueInputSchema>;

export const GrantIssueReceiptSchema = z.object({
  grant: AppGrantPublicSchema,
  token: z.string().min(16).max(256),
});
export type GrantIssueReceipt = z.infer<typeof GrantIssueReceiptSchema>;

export const GrantListResultSchema = z.object({
  grants: z.array(AppGrantPublicSchema).max(256),
});
export type GrantListResult = z.infer<typeof GrantListResultSchema>;

export const GrantRevokeInputSchema = z
  .object({
    grantId: z.uuid().optional(),
    appId: AppIdSchema.optional(),
  })
  .strict()
  .refine(
    (value) => (value.grantId !== undefined) !== (value.appId !== undefined),
    'Specify exactly one of grantId or appId',
  );
export type GrantRevokeInput = z.input<typeof GrantRevokeInputSchema>;

export const GrantRevokeReceiptSchema = z.object({
  revokedGrantIds: z.array(z.uuid()).max(256),
  abortedStreams: z.number().int().nonnegative(),
});
export type GrantRevokeReceipt = z.infer<typeof GrantRevokeReceiptSchema>;

export const GrantInspectInputSchema = z
  .object({
    grantId: z.uuid().optional(),
  })
  .strict();
export type GrantInspectInput = z.input<typeof GrantInspectInputSchema>;

export const GrantRequestInputSchema = z
  .object({
    appId: AppIdSchema,
    appNamespace: AppNamespaceSchema.optional(),
    label: z.string().min(1).max(128).nullable().optional(),
    scope: GrantScopeModeSchema.default('owned-only'),
    operations: z.array(GrantOperationNameSchema).max(128).optional(),
    /** Profile allowlist (`<agent>:<name>`, `<agent>:*`, `*`). Empty/omitted permits only `default`. */
    profiles: z.array(GrantProfilePatternSchema).max(64).optional(),
    /**
     * Allowed workspace root directories for `session.create`, `session.fork`, `external.adopt`,
     * and `directory.list`.
     * Empty/omitted forbids those operations (and `grant.request` rejects requests that include them);
     * `null` permits any workspace and requires `scope: 'all'`.
     */
    allowedWorkspaces: z.array(z.string().startsWith('/').max(4_096)).max(64).nullable().optional(),
    sandbox: SandboxPolicySchema.optional(),
    resourceLimits: SessionResourceLimitsSchema.optional(),
    messageOrigin: GrantMessageOriginInputSchema.optional(),
    sessionEnvironment: GrantSessionEnvironmentSchema.optional(),
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(365 * 24 * 3600)
      .nullable()
      .optional(),
  })
  .strict();
export type GrantRequestInput = z.input<typeof GrantRequestInputSchema>;

const grantPairingRequestCommonFields = {
  requestId: z.uuid(),
  appId: AppIdSchema,
  appNamespace: AppNamespaceSchema,
  label: z.string().min(1).max(128).nullable(),
  scope: GrantScopeModeSchema,
  operations: z.array(GrantOperationNameSchema).max(128),
  profiles: z.array(GrantProfilePatternSchema).max(64),
  allowedWorkspaces: z.array(z.string().startsWith('/').max(4_096)).max(64).nullable(),
  sandbox: SandboxPolicySchema.optional(),
  sessionEnvironment: GrantSessionEnvironmentSchema.default([]),
  ttlSeconds: z
    .number()
    .int()
    .min(60)
    .max(365 * 24 * 3600)
    .nullable(),
  status: z.enum(['pending', 'approved', 'denied', 'expired']),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
  grantId: z.uuid().nullable(),
};

/** Forward-tolerant wire-output schema for pairing requests. */
export const GrantPairingRequestSchema = z.object({
  ...grantPairingRequestCommonFields,
  resourceLimits: SessionResourceLimitsOutputSchema.optional(),
  messageOrigin: GrantMessageOriginInputOutputSchema.optional(),
});
export type GrantPairingRequest = z.infer<typeof GrantPairingRequestSchema>;

/** Strict disk-storage schema for `grant-requests.json`. */
export const GrantPairingRequestRecordSchema = z
  .object({
    ...grantPairingRequestCommonFields,
    resourceLimits: SessionResourceLimitsSchema.optional(),
    messageOrigin: GrantMessageOriginInputSchema.optional(),
  })
  .strict();
export type GrantPairingRequestRecord = z.infer<typeof GrantPairingRequestRecordSchema>;

export const GrantRequestListResultSchema = z.object({
  requests: z.array(GrantPairingRequestSchema).max(256),
});
export type GrantRequestListResult = z.infer<typeof GrantRequestListResultSchema>;

export const GrantRequestSelectorSchema = z
  .object({
    requestId: z.uuid(),
  })
  .strict();
export type GrantRequestSelector = z.input<typeof GrantRequestSelectorSchema>;

export const SessionBindingInputSchema = z
  .object({
    target: ManagedPeerSchema,
    appId: AppIdSchema,
  })
  .strict();
export type SessionBindingInput = z.input<typeof SessionBindingInputSchema>;

export const SessionBindingReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  appId: AppIdSchema,
  bindings: z.array(AppIdSchema).max(32),
});
export type SessionBindingReceipt = z.infer<typeof SessionBindingReceiptSchema>;
