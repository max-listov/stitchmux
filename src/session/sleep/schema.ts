import { z } from 'zod';
import { ManagedPeerOutputSchema, ManagedPeerSchema } from '../../chat/identitySchema.ts';
import { SessionEnvironmentSchema } from '../../runtime/envOverlaySchema.ts';
import { SessionMcpServersSchema } from '../../runtime/mcpOverlaySchema.ts';

const processIdentityFields = { pid: z.number().int().positive(), startTime: z.string() };
const ProcessIdentitySchema = z.object(processIdentityFields);
const ProcessIdentityRecordSchema = z.object(processIdentityFields).strict();
export const SleepTargetSchema = z
  .object({ target: ManagedPeerSchema, registrationGeneration: z.uuid() })
  .strict();
const idleProofCommonFields = {
  registrationGeneration: z.uuid(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  generation: z.uuid().nullable(),
  observedAt: z.iso.datetime(),
  eligible: z.boolean(),
  reason: z.string().nullable(),
  run: z.enum(['idle', 'active', 'unknown']),
  queue: z.number().int().nonnegative().nullable(),
  approvals: z.number().int().nonnegative().nullable(),
  children: z.number().int().nonnegative().nullable(),
  background: z.number().int().nonnegative().nullable(),
};
export const IdleProofSchema = z.object({
  target: ManagedPeerOutputSchema,
  ...idleProofCommonFields,
  processes: z.array(ProcessIdentitySchema).max(256),
});
const IdleProofRecordSchema = z
  .object({
    target: ManagedPeerSchema,
    ...idleProofCommonFields,
    processes: z.array(ProcessIdentityRecordSchema).max(256),
  })
  .strict();
export type IdleProof = z.infer<typeof IdleProofSchema>;
export const SleepRequestSchema = SleepTargetSchema.extend({
  operationId: z.uuid(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  /** Bypass `pinned` and `minAwakePerProfile` policy checks while keeping idle/safety guards. */
  forcePolicy: z.boolean().optional(),
}).strict();
export const WakeRequestSchema = SleepTargetSchema.extend({
  operationId: z.uuid(),
  mcpServers: SessionMcpServersSchema.optional(),
  environment: SessionEnvironmentSchema.optional(),
}).strict();
export const PinRequestSchema = z
  .object({
    target: ManagedPeerSchema,
    pinned: z.boolean(),
  })
  .strict();
export const PinReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  pinned: z.boolean(),
});
export const SleepRecordSchema = SleepTargetSchema.extend({
  operationId: z.uuid(),
  proof: IdleProofRecordSchema,
  phase: z.enum(['requested', 'sleeping', 'waking', 'awake']),
  forcePolicy: z.boolean().optional(),
  updatedAt: z.iso.datetime(),
}).strict();
export type SleepRecord = z.infer<typeof SleepRecordSchema>;
export const SleepReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  registrationGeneration: z.uuid(),
  operationId: z.uuid(),
  state: z.enum(['sleeping', 'awake', 'unchanged']),
  release: z.enum(['processReleased', 'unsupported']),
  nativeId: z.string().nullable(),
  duplicate: z.boolean(),
});

/** `session.sleep-idle`: put to sleep every session idle at least this long, or say which would be. */
export const SleepIdleRequestSchema = z
  .object({
    idleAfterMinutes: z.number().int().min(1).max(43_200),
    dryRun: z.boolean().default(false),
  })
  .strict();

/**
 * One session's answer in a `session.sleep-idle` pass. `skipped` is policy or state that keeps it
 * awake by design (pinned, busy, the profile's last awake session); `refused` is a failure;
 * `not-attempted` is a candidate the pass did not reach within its budget. `code` is from the refusal
 * table whenever there is one.
 */
export const SleepIdleReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  outcome: z.enum(['slept', 'would-sleep', 'skipped', 'refused', 'not-attempted']),
  code: z.string().min(1).max(64).nullable(),
  reason: z.string().max(1024).nullable(),
});
export type SleepIdleReceipt = z.infer<typeof SleepIdleReceiptSchema>;

export const SleepIdleResultSchema = z.object({
  machine: z.string().min(1).max(128),
  dryRun: z.boolean(),
  receipts: z.array(SleepIdleReceiptSchema).max(256),
});
