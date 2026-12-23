import { z } from 'zod';
import { TranscriptImageSchema } from '../../agent/transcript/messageSchema.ts';
import { DeliveryHoldSchema } from '../../chat/holdKind.ts';
import { ManagedPeerOutputSchema } from '../../chat/identitySchema.ts';
import {
  LaunchRecipeMetadataSchema,
  NativeSessionSchema,
} from '../../config/launchSchema.ts';
import {
  CONTENT_MAX_RECORDS,
  ContentCursorSchema,
  ContentReadSchema,
  ContentRecordSchema,
} from '../../content/schema.ts';
import { TranscriptJsonSchema } from '../../context/transcriptJsonSchema.ts';
import { ApplicationPolicyEvidenceSchema } from '../../policy/reference.ts';
import { RuntimeAppliedProfileSchema } from '../../policy/runtimeProfile.ts';
import { RuntimeCapabilitiesSchema } from '../../runtime/capabilities.ts';
import {
  NativeContextUsageSchema,
  NativePendingRequestSchema,
  NativeStartupPhaseSchema,
  NativeStateSchema,
  NativeStopStateSchema,
  NativeThreadDispositionSchema,
  NativeTurnSchema,
  NativeUsageLimitSchema,
  PermissionModeSchema,
  RuntimeBackgroundTaskSchema,
  RuntimePlanSchema,
  RuntimeScheduleWaitSchema,
  RuntimeSubagentSchema,
} from '../../runtime/projectionSchema.ts';
import {
  AcceptedTurnOptionsOutputSchema,
  NativeSelectionEvidenceSchema,
} from '../../runtime/selectionSchema.ts';
import { ControlTargetSchema } from './core.ts';

/**
 * A transcript window asked for over the control plane.
 *
 * The same three questions the command line accepts — the newest `tail`, everything after a
 * `cursor`, a page `before` a line — because they are the same question, and a second vocabulary
 * for it would mean two ways to page through one conversation.
 *
 * Bounded here rather than downstream: this answer travels a response budget, and a caller asking
 * for two thousand messages at full text would be refused by the transport with a size error that
 * says nothing about what to ask for instead.
 */
export const ControlTranscriptReadSchema = ControlTargetSchema.extend({
  nativeHistory: z.literal(true).optional(),
  /** A single bounded slice of a persisted tool result, never an arbitrary filesystem path. */
  toolImage: z
    .object({
      turnId: z.string().min(1).max(256),
      itemId: z.string().min(1).max(256),
      offset: z
        .int()
        .min(0)
        .max(16 * 1024 * 1024),
    })
    .strict()
    .optional(),
  tail: z.number().int().min(1).max(200).default(120),
  cursor: z.number().int().nonnegative().nullable().default(null),
  before: z.number().int().positive().nullable().default(null),
  limit: z.number().int().min(1).max(200).nullable().default(null),
  // Wide enough for a whole report: an agent's final answer or a task notification carrying one
  // runs past 8 KB, and a consumer that parses either needs it intact, not cut mid-tag.
  textLimit: z.number().int().min(1).max(65_536).nullable().default(null),
  /** Read the transcript of a child agent this session spawned (Claude hex id or Antigravity UUID). */
  agent: z
    .string()
    .regex(
      /^(?:[0-9a-f]{1,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
    )
    .nullable()
    .default(null),
}).strict();
export type ControlTranscriptRead = z.input<typeof ControlTranscriptReadSchema>;
/** Whose stored conversation to follow, and how much of its recent end to begin with. */
export const ControlTranscriptWatchSchema = ControlTranscriptReadSchema.pick({
  target: true,
  tail: true,
  textLimit: true,
  agent: true,
});
/** The bytes of a picture that a message, or the result of a call, names by its `address`. */
export const TranscriptImageReadSchema = ControlTranscriptReadSchema.pick({
  target: true,
  agent: true,
}).extend({ address: TranscriptImageSchema.shape.address });
export type TranscriptImageRead = z.input<typeof TranscriptImageReadSchema>;
export const TranscriptImageResultSchema = z.object({
  address: TranscriptImageSchema.shape.address,
  mediaType: TranscriptImageSchema.shape.mediaType,
  /** The digest the message gave: of the encoded picture. */
  digest: z.string().length(64),
  base64: z.base64(),
});
export type TranscriptImageResult = z.infer<typeof TranscriptImageResultSchema>;
export type ControlTranscriptWatch = z.output<typeof ControlTranscriptWatchSchema>;
export const RecordedTurnModelSchema = z.object({
  turnId: z.string().min(1).max(256),
  model: z.string().min(1).max(256),
  provider: z.string().min(1).max(128).optional(),
});
export const RecordedNativeHistorySchema = z.object({
  records: z.array(ContentRecordSchema).max(CONTENT_MAX_RECORDS),
  bindings: z
    .array(
      z.object({
        messageId: z.string().min(1).max(128),
        turnId: z.string().min(1).max(128),
      }),
    )
    .max(CONTENT_MAX_RECORDS),
  omitted: z.int().nonnegative(),
  turnModels: z.array(RecordedTurnModelSchema).max(CONTENT_MAX_RECORDS).optional(),
});
export const ControlTranscriptResultSchema = z.object({
  ...TranscriptJsonSchema.shape,
  nativeHistory: RecordedNativeHistorySchema.optional(),
  toolImage: z
    .object({
      base64: z.string().max(128 * 1024),
      offset: z.int().nonnegative(),
      total: z
        .int()
        .positive()
        .max(16 * 1024 * 1024),
      mediaType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
    })
    .optional(),
  target: ManagedPeerOutputSchema,
});

export const ControlNativeReadSchema = ControlTargetSchema.extend({
  cursor: ContentCursorSchema.nullable().default(null),
}).strict();
export const ControlNativeSnapshotSchema = z.object({
  ...ContentReadSchema.shape,
  target: ManagedPeerOutputSchema,
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  pending: z.array(NativePendingRequestSchema.omit({ rpcId: true }).strip()).max(16),
  /**
   * How many pending requests exist that this snapshot does not carry.
   *
   * A pending request is bounded but not small: four questions of thirty-two options each is a
   * legal approval prompt and is larger on its own than a native stream frame is allowed to be. The
   * daemon never sheds one — it reads what the runtime asked — but the stream producer must, and
   * without a count the shed would be a lie: an empty `pending` reads as "the session is asking
   * nothing" while it sits blocked on a question. This says the difference out loud, the same way
   * `omittedRecords` does for content.
   */
  omittedPending: z.number().int().nonnegative(),
  launchRecipe: LaunchRecipeMetadataSchema.optional(),
  selection: AcceptedTurnOptionsOutputSchema.nullable(),
  nativeSelection: NativeSelectionEvidenceSchema.nullable(),
  applicationPolicy: ApplicationPolicyEvidenceSchema.optional(),
  nativeSession: NativeSessionSchema.optional(),
  nativeProfile: RuntimeAppliedProfileSchema.optional(),
  driverCapabilities: RuntimeCapabilitiesSchema.optional(),
  state: NativeStateSchema.optional(),
  turn: NativeTurnSchema.nullable().optional(),
  chatEnabled: z.boolean().optional(),
  permissionMode: PermissionModeSchema.optional(),
  contextUsage: NativeContextUsageSchema.optional(),
  plan: RuntimePlanSchema.nullable().optional(),
  subagents: z.array(RuntimeSubagentSchema).max(32).optional(),
  backgroundTasks: z.array(RuntimeBackgroundTaskSchema).max(32).optional(),
  scheduledWaits: z.array(RuntimeScheduleWaitSchema).max(32).optional(),
  deliveryHold: DeliveryHoldSchema.optional(),
  startupPhase: NativeStartupPhaseSchema.optional(),
  stopState: NativeStopStateSchema.optional(),
  usageLimit: NativeUsageLimitSchema.nullable().optional(),
  threadDisposition: NativeThreadDispositionSchema.optional(),
});
export type ControlNativeSnapshot = z.infer<typeof ControlNativeSnapshotSchema>;
export const ControlNativeResponseSchema = ControlTargetSchema.extend({
  operationId: z.uuid(),
  generation: z.uuid(),
  requestId: z.string().min(1).max(256),
  kind: z.enum(['approval', 'input']),
  decision: z
    .enum(['accept', 'acceptForSession', 'decline', 'cancel'])
    .nullable()
    .default(null),
  answers: z
    .record(z.string().min(1).max(256), z.array(z.string().max(4_096)).min(1).max(32))
    .nullable()
    .default(null),
}).strict();
export type ControlNativeResponse = z.input<typeof ControlNativeResponseSchema>;
export const ControlNativeResponseReceiptSchema = z.object({
  operationId: z.uuid(),
  requestId: z.string(),
  outcome: z.enum(['submitted', 'uncertain']),
});
export type ControlNativeResponseReceipt = z.infer<
  typeof ControlNativeResponseReceiptSchema
>;
