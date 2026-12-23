import { z } from 'zod';
import { ChatHoldKindSchema } from './holdKind.ts';
import { ManagedPeerOutputSchema, ManagedPeerSchema } from './identitySchema.ts';

const nativeMessageSessionFields = {
  runtime: z.enum(['codex', 'opencode', 'custom', 'claude', 'antigravity']),
  id: z.string().min(1).max(256),
};
const NativeMessageSessionSchema = z.object(nativeMessageSessionFields);
const NativeMessageSessionRecordSchema = z.object(nativeMessageSessionFields).strict();

export const MESSAGE_OPERATION_LIMITS = {
  records: 256,
  bytes: 512 * 1024,
  terminalTtlMs: 7 * 24 * 60 * 60 * 1000,
};
const nativeContinuationFields = {
  requestId: z.string().min(1).max(256),
  parentTurnId: z.string().min(1).max(256),
  responseOperationId: z.uuid(),
  responseFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  turnId: z.string().min(1).max(256),
  decision: z.enum(['accept', 'decline']),
};
export const NativeContinuationSchema = z.object(nativeContinuationFields);
const NativeContinuationRecordSchema = z.object(nativeContinuationFields).strict();

const nativePendingApprovalFields = {
  requestId: z.string().min(1).max(256),
  turnId: z.string().min(1).max(256),
  callId: z.string().min(1).max(256),
};
const NativePendingApprovalSchema = z.object(nativePendingApprovalFields);
const NativePendingApprovalRecordSchema = z.object(nativePendingApprovalFields).strict();

export const NativeContinuationsSchema = z.array(NativeContinuationSchema).max(32);
const NativeContinuationsRecordSchema = z.array(NativeContinuationRecordSchema).max(32);
export type NativeContinuation = z.infer<typeof NativeContinuationSchema>;
export const MessageOperationReadSchema = z
  .object({
    target: ManagedPeerSchema,
    registrationGeneration: z.uuid(),
    messageId: z.uuid(),
  })
  .strict();
export const MessageOperationStateSchema = z.enum([
  'queued',
  'uncertain',
  'admitted',
  'completed',
  'interrupted',
  'failed',
]);
/** A message's binding to the native turn that carries it — the same fields in the evidence a
 *  caller reads and in the record the journal keeps, so the two cannot describe it differently. */
const bindingCommon = {
  turnId: z.string().min(1).max(256).nullable(),
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
};
/** The states after which a record only waits out its retention. */
const TERMINAL: readonly string[] = ['completed', 'interrupted', 'failed'];
export const MessageOperationEvidenceSchema = z
  .object({
    state: MessageOperationStateSchema,
    nativeSession: NativeMessageSessionSchema,
    ...bindingCommon,
    continuations: NativeContinuationsSchema.default([]),
    pendingApprovals: z.array(NativePendingApprovalSchema).max(16).default([]),
    /**
     * Why this is still waiting, when the daemon is holding it and said so.
     *
     * `queued` alone answers "not yet" and nothing else, and the two situations behind it want
     * opposite things from whoever is watching: a recipient sitting in a selection menu needs a
     * person, and one mid-turn needs only time. A consumer with just `queued` shows the same words
     * for both — one conversation displayed that way for twenty-two hours while its session was
     * working normally.
     *
     * `kind` is the value to branch on and `text` the sentence to show; `heldForMs` counts from the
     * FIRST hold of this same letter, so "how long has this been stuck" is a fact rather than an
     * inference. Null means the daemon is not currently holding it — which is not the same as
     * moving, and is why this is nullable rather than defaulted to something reassuring.
     */
    hold: z
      .object({
        kind: ChatHoldKindSchema,
        text: z.string().max(512),
        heldForMs: z.number().int().nonnegative(),
      })
      .nullable()
      .default(null),
  })
  .refine(
    (value) =>
      (value.state === 'queued' || value.state === 'uncertain') ===
      (value.turnId === null),
    'Native binding does not match admission state',
  )
  .refine(
    (value) => TERMINAL.includes(value.state) === (value.expiresAt !== null),
    'Retention deadline does not match terminal state',
  );
export const MessageOperationResultSchema = z
  .object({
    target: ManagedPeerOutputSchema,
    registrationGeneration: z.uuid(),
    messageId: z.uuid(),
    outcome: z.enum(['available', 'unavailable', 'expired']),
    evidence: MessageOperationEvidenceSchema.nullable(),
  })
  .refine(
    (value) => (value.outcome === 'available') === (value.evidence !== null),
    'Unavailable evidence must not carry a binding',
  );
export const MessageOperationVisibilitySchema = z.enum(['caller', 'session']);
export type MessageOperationVisibility = z.infer<typeof MessageOperationVisibilitySchema>;
export const MessageOperationRecordSchema = z
  .object({
    messageId: z.uuid(),
    principal: z.string().regex(/^[0-9a-f]{64}$/),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    /**
     * Who may read this correlation receipt beyond the original sender.
     *
     * Absent / `'caller'` restricts reads strictly to the originating principal. `'session'` is
     * stamped only for peer letters (`managed` / `codex-app` senders) so observers already
     * authorized to inspect the recipient session can correlate `messageId -> turnId` without
     * relaxing isolation for non-peer control messages.
     */
    visibility: MessageOperationVisibilitySchema.optional(),
    phase: z.enum(['preparing', ...MessageOperationStateSchema.options]),
    ...bindingCommon,
    continuations: NativeContinuationsRecordSchema.default([]),
    pendingApprovals: z.array(NativePendingApprovalRecordSchema).max(16).default([]),
  })
  .strict()
  .refine(
    (value) =>
      ['preparing', 'queued', 'uncertain'].includes(value.phase) ===
      (value.turnId === null),
    'Native binding does not match receipt phase',
  )
  .refine(
    (value) => TERMINAL.includes(value.phase) === (value.expiresAt !== null),
    'Receipt retention deadline does not match terminal phase',
  );
export const MessageOperationJournalSchema = z
  .object({
    registrationGeneration: z.uuid(),
    nativeSession: NativeMessageSessionRecordSchema,
    records: z.array(MessageOperationRecordSchema).max(MESSAGE_OPERATION_LIMITS.records),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.records.map((record) => record.messageId)).size ===
      value.records.length,
    'Duplicate message receipt',
  )
  .refine((value) => {
    const turns = value.records.flatMap((record) =>
      record.turnId === null ? [] : [record.turnId],
    );
    return new Set(turns).size === turns.length;
  }, 'Duplicate native turn binding');
export type MessageOperationRecord = z.output<typeof MessageOperationRecordSchema>;
export type MessageOperationJournal = z.output<typeof MessageOperationJournalSchema>;
export type MessageOperationRead = z.output<typeof MessageOperationReadSchema>;
export type MessageOperationResult = z.output<typeof MessageOperationResultSchema>;
export type MessageOperationEvidence = z.output<typeof MessageOperationEvidenceSchema>;
