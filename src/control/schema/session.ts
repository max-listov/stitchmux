import { z } from 'zod';
import {
  AgentKindSchema,
  AppNamespaceSchema,
  ManagedPeerOutputSchema,
  ManagedPeerSchema,
  SESSION_NAME_RE,
} from '../../chat/identitySchema.ts';
import { ProfileNameSchema } from '../../config/claudeProfileSchema.ts';
import {
  LaunchRecipeMetadataSchema,
  LaunchRecipeReferenceSchema,
  ModelSelectionOutputSchema,
  ModelSelectionSchema,
  NativeSessionSchema,
} from '../../config/launchSchema.ts';
import {
  DelegationEvidenceSchema,
  DelegationRequestSchema,
} from '../../delegation/schema.ts';
import {
  ApplicationPolicyEvidenceSchema,
  ApplicationPolicyReferenceSchema,
} from '../../policy/reference.ts';
import { RuntimeCapabilitiesSchema } from '../../runtime/capabilities.ts';
import { SessionEnvironmentSchema } from '../../runtime/envOverlaySchema.ts';
import { SessionMcpServersSchema } from '../../runtime/mcpOverlaySchema.ts';
import {
  SandboxPolicySchema,
  SessionResourceLimitsOutputSchema,
} from '../../runtime/sandboxSchema.ts';

export const ControlCreateSchema = z
  .object({
    runtime: AgentKindSchema.optional(),
    /**
     * Which execution mode of that agent, where it has more than one.
     *
     * Omitted keeps each agent's established mode, so every existing caller is unchanged. It exists
     * because the field above names an agent family, and for Claude that no longer selects a single
     * way to run: without this, the native mode is unreachable through the control plane entirely.
     */
    mode: z.enum(['tui', 'native']).optional(),
    /** A no-inference request must be refused before provider startup when unsupported. */
    initialization: z.enum(['allow-inference', 'no-inference']).optional(),
    requestId: z.uuid(),
    name: z.string().min(1).max(256).regex(SESSION_NAME_RE),
    workspace: z.string().startsWith('/').max(4_096),
    flags: z.array(z.string().max(4_096)).max(32).default([]),
    launchRecipe: LaunchRecipeReferenceSchema.optional(),
    profile: ProfileNameSchema.optional(),
    modelSelection: ModelSelectionSchema.optional(),
    applicationPolicy: ApplicationPolicyReferenceSchema.optional(),
    delegation: DelegationRequestSchema.optional(),
    appNamespace: AppNamespaceSchema.optional(),
    mcpServers: SessionMcpServersSchema.optional(),
    environment: SessionEnvironmentSchema.optional(),
  })
  .strict();
export type ControlCreate = z.input<typeof ControlCreateSchema>;
export const ControlCreateReceiptSchema = z.object({
  requestId: z.uuid(),
  target: ManagedPeerOutputSchema,
  workspace: z.string().startsWith('/').max(4_096),
  registrationGeneration: z.uuid(),
  duplicate: z.boolean(),
  profile: ProfileNameSchema.optional(),
  launchRecipe: LaunchRecipeMetadataSchema.optional(),
  modelSelection: ModelSelectionOutputSchema.optional(),
  applicationPolicy: ApplicationPolicyEvidenceSchema.optional(),
  delegation: DelegationEvidenceSchema.optional(),
  nativeSession: NativeSessionSchema.optional(),
  driverCapabilities: RuntimeCapabilitiesSchema.optional(),
  appNamespace: AppNamespaceSchema.optional(),
  sandbox: SandboxPolicySchema.optional(),
  resourceLimits: SessionResourceLimitsOutputSchema.optional(),
});
export type ControlCreateReceipt = z.infer<typeof ControlCreateReceiptSchema>;
export const ControlArchiveReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  archived: z.literal(true),
  duplicate: z.boolean(),
  stopped: z.boolean(),
  remainingBackgroundPids: z.array(z.number().int().positive()).max(64).optional(),
});
export type ControlArchiveReceipt = z.infer<typeof ControlArchiveReceiptSchema>;

export const ControlRenameSchema = z
  .object({
    target: ManagedPeerSchema,
    newName: z.string().min(1).max(256).regex(SESSION_NAME_RE),
  })
  .strict();
export type ControlRename = z.input<typeof ControlRenameSchema>;

export const ControlRenameReceiptSchema = z.object({
  previousTarget: ManagedPeerOutputSchema,
  target: ManagedPeerOutputSchema,
  restarted: z.boolean(),
});
export type ControlRenameReceipt = z.infer<typeof ControlRenameReceiptSchema>;
