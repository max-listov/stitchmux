import { z } from 'zod';
import { DeliveryHoldSchema } from '../../chat/holdKind.ts';
import {
  AppIdSchema,
  AppNamespaceSchema,
  ManagedPeerOutputSchema,
  ManagedPeerSchema,
} from '../../chat/identitySchema.ts';
import {
  LaunchRecipeMetadataSchema,
  NativeSessionSchema,
} from '../../config/launchSchema.ts';
import { DelegationEvidenceSchema } from '../../delegation/schema.ts';
import { ApplicationPolicyEvidenceSchema } from '../../policy/reference.ts';
import { RuntimeAppliedProfileSchema } from '../../policy/runtimeProfile.ts';
import { RuntimeCapabilitiesSchema } from '../../runtime/capabilities.ts';
import {
  NativeStartupPhaseSchema,
  NativeStopStateSchema,
  NativeThreadDispositionSchema,
  NativeTurnSchema,
  NativeUsageLimitSchema,
} from '../../runtime/projectionSchema.ts';
import {
  AcceptedTurnOptionsOutputSchema,
  NativeSelectionEvidenceSchema,
} from '../../runtime/selectionSchema.ts';
import { OngoingWorkSchema } from '../../session/ongoingSchema.ts';

export const CONTROL_MAX_BYTES = 512 * 1024;
/** The largest answer one call carries. A fleet's sessions with their last messages, or a message
 *  read whole, is past what a status snapshot needs; anything larger than this is a stream. */
export const CONTROL_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
export const CONTROL_MAX_READERS = 32;
export const ControlTargetSchema = z.object({ target: ManagedPeerSchema }).strict();
export const ControlRowSchema = z.object({
  identity: ManagedPeerOutputSchema,
  registrationGeneration: z.uuid().nullable(),
  runtime: z.enum(['cli', 'app-server', 'native']),
  pinned: z.boolean(),
  memoryBytes: z.number().int().nonnegative().nullable().optional(),
  nativeSession: NativeSessionSchema.optional(),
  driverCapabilities: RuntimeCapabilitiesSchema.optional(),
  sleep: z
    .object({
      phase: z.enum(['requested', 'sleeping', 'waking', 'awake']),
      operationId: z.uuid(),
      updatedAt: z.iso.datetime(),
    })
    .optional(),
  state: z.enum([
    'working',
    'compacting',
    'idle',
    'waiting-approval',
    'waiting-input',
    'prompt',
    'stopped',
    'blocked',
    'unknown',
  ]),
  availability: z.enum(['live', 'stale', 'unavailable']),
  reason: z.string().max(512).nullable(),
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  turn: NativeTurnSchema.nullable(),
  model: z.string().max(512).nullable(),
  /** What runs for the session outside its turn; absent while it is not running. */
  ongoing: OngoingWorkSchema.optional(),
  launchRecipe: LaunchRecipeMetadataSchema.optional(),
  selection: AcceptedTurnOptionsOutputSchema.nullable(),
  nativeSelection: NativeSelectionEvidenceSchema.nullable(),
  applicationPolicy: ApplicationPolicyEvidenceSchema.optional(),
  delegation: DelegationEvidenceSchema.optional(),
  nativeProfile: RuntimeAppliedProfileSchema.optional(),
  appNamespace: AppNamespaceSchema.optional(),
  appBindings: z.array(AppIdSchema).max(32).optional(),
  deliveryHold: DeliveryHoldSchema.optional(),
  startupPhase: NativeStartupPhaseSchema.optional(),
  stopState: NativeStopStateSchema.optional(),
  usageLimit: NativeUsageLimitSchema.nullable().optional(),
  threadDisposition: NativeThreadDispositionSchema.optional(),
  capabilities: z.object({
    message: z.boolean(),
    start: z.boolean(),
    interrupt: z.boolean(),
    wait: z.boolean(),
  }),
});
export type ControlRow = z.infer<typeof ControlRowSchema>;
export const ControlSnapshotSchema = z.object({
  protocol: z.literal(1),
  version: z.string().max(64),
  machine: z.string().max(128),
  generation: z.uuid(),
  sequence: z.number().int().nonnegative(),
  status: z.enum(['live', 'stale', 'unavailable']),
  reason: z.string().max(512).nullable(),
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  omitted: z.number().int().nonnegative(),
  sessions: z.array(ControlRowSchema).max(256),
});
export type ControlSnapshot = z.infer<typeof ControlSnapshotSchema>;
