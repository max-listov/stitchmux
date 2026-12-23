import { z } from 'zod';
import { AttachmentReferencesSchema } from '../../attachments/reference.ts';
import { CommunicationAuthorizationInputSchema } from '../../chat/communicationAuthorizationSchema.ts';
import { DeliveryHoldSchema } from '../../chat/holdKind.ts';
import { ManagedPeerOutputSchema, ManagedPeerSchema } from '../../chat/identitySchema.ts';
import {
  MessageAttributionSchema,
  MessageOriginSchema,
  NotificationAudienceSchema,
} from '../../chat/originSchema.ts';
import {
  AcceptedTurnOptionsOutputSchema,
  NativeTurnOptionsSchema,
} from '../../runtime/selectionSchema.ts';
import { ControlTargetSchema } from './core.ts';

/** Maximum character length of a control `message.send` body (256 KiB characters). */
export const CONTROL_MESSAGE_BODY_MAX = 262_144;

/**
 * Per-endpoint JSON request body ceiling for `message.send` (1 MiB, matching the StitchWire
 * service request bound). Other control endpoints remain bounded by the server's 64 KiB default.
 */
export const CONTROL_MESSAGE_MAX_JSON_BODY_BYTES = 1024 * 1024;

export const ControlMessageSchema = ControlTargetSchema.extend({
  communicationAuthorization: CommunicationAuthorizationInputSchema.nullable().describe(
    'Required basis: user-instruction (rationale, verbatim quote, sourceMessageRef), peer-letter (same fields, reference <peer thread uuid>#<message uuid>), or thread-continuation (sourceMessageRef only, same pair and task). References resolve on the originating host. Null is reserved for server-admitted human input. A claim is not a verified grant or file-transfer authority.',
  ),
  messageId: z.uuid(),
  origin: MessageAttributionSchema.optional(),
  notification: NotificationAudienceSchema.optional(),
  registrationGeneration: z.uuid().optional(),
  body: z.string().trim().max(CONTROL_MESSAGE_BODY_MAX).default(''),
  images: AttachmentReferencesSchema.default([]),
  options: NativeTurnOptionsSchema.optional(),
  /**
   * Wait for the recipient's turn boundary. TRUE by default: typed input reaches a working agent as
   * steering — it lands inside the turn and redirects it — so a routine message would cut across
   * work nobody asked it to interrupt. Set false only to break in deliberately.
   */
  defer: z.boolean().default(true),
  notBefore: z.iso.datetime().nullable().default(null),
  task: z.string().max(256).nullable().default(null),
})
  .strict()
  // Attributed input must pin the exact registration it is addressing — but only a session that HAS
  // a generation can be pinned, and most do not: they are ordinary panes, not native runtimes. Asked
  // here, where the target is unknown, the requirement became "supply a value that does not exist",
  // and it closed the only route an application has for a human's message. It is asked in the
  // handler instead, which knows the session (see `acceptControlMessage`).
  .refine(
    (value) => value.body.length > 0 || value.images.length > 0,
    'Message input is empty',
  );
export type ControlMessage = z.input<typeof ControlMessageSchema>;
export const ControlMessageReceiptSchema = z.object({
  messageId: z.uuid(),
  origin: MessageOriginSchema,
  notification: NotificationAudienceSchema,
  registrationGeneration: z.uuid().nullable(),
  accepted: z.literal(true),
  duplicate: z.boolean(),
  turnOptions: AcceptedTurnOptionsOutputSchema.nullable(),
  deliveryHold: DeliveryHoldSchema.optional(),
});
/**
 * Take back a letter that was accepted but has not been delivered.
 *
 * The mechanism existed — a cancel tombstone in the ack log — and only the command line could reach
 * it, so a consumer could not withdraw what it had itself queued. Its "stop" button answered
 * "nothing to stop" while a letter sat waiting for a turn boundary, which is the wrong answer with
 * confidence.
 *
 * By id, and only the caller's own: cancelling a letter another party sent would be reaching into
 * someone else's conversation.
 */
export const ControlMessageCancelSchema = z
  .object({
    messageId: z.uuid(),
    /** The session a letter waits for on another machine: the ledger that holds it is there. */
    target: ManagedPeerSchema.optional(),
  })
  .strict();
export const ControlMessageCancelReceiptSchema = z.object({
  messageId: z.uuid(),
  /**
   * Five answers, kept apart because they call for different things from a caller.
   *
   * `cancelled` — it will not be delivered. `delivered` — too late, the recipient has it, and a
   * caller that renders this as "cancelled" is telling its user the opposite of what happened.
   * `undeliverable` — the recipient session no longer exists, so the letter was closed without
   * ever being received; reporting that as `delivered` would credit a letter nobody read.
   * `unknown` — no such letter on this machine. `not-yours` — it exists and belongs to someone
   * else (or lies outside the caller's App Grant session scope); said plainly rather than
   * disguised as `unknown`, which would make a permissions answer look like a missing one.
   */
  outcome: z.enum(['cancelled', 'delivered', 'undeliverable', 'unknown', 'not-yours']),
});

/** Have a waiting letter read now: the same letter, into the turn that is running. */
export const ControlMessageNowSchema = ControlTargetSchema.extend({
  messageId: z.uuid(),
}).strict();
export const ControlMessageNowReceiptSchema = z.object({
  messageId: z.uuid(),
  /**
   * `now` — it goes into the running turn, or starts one if there is none. `next` — the program of
   * this session takes nothing while it works, so the letter comes as soon as the turn ends, its
   * timer no longer counting. The others mean what they mean for `message.cancel`.
   */
  outcome: z.enum([
    'now',
    'next',
    'delivered',
    'cancelled',
    'undeliverable',
    'unknown',
    'not-yours',
  ]),
});

/** Read all undelivered, uncancelled pending messages queued for one managed session. */
export type ControlMessagePendingRead = z.input<typeof ControlTargetSchema>;

export const ControlMessagePendingItemSchema = z.object({
  messageId: z.uuid(),
  ts: z.string(),
  from: z.string(),
  body: z.string(),
  defer: z.boolean(),
  task: z.string().nullable(),
  notBefore: z.string().nullable(),
  cancellable: z.boolean(),
  /** Whether `message.now` changes anything for it: it waits, and this caller may hurry it. Absent
   *  from a machine that does not know the operation yet. */
  hurryable: z.boolean().optional(),
});
export type ControlMessagePendingItem = z.infer<typeof ControlMessagePendingItemSchema>;

export const ControlMessagePendingResultSchema = z.object({
  items: z.array(ControlMessagePendingItemSchema),
});
export type ControlMessagePendingResult = z.infer<
  typeof ControlMessagePendingResultSchema
>;

export const ControlInterruptSchema = ControlTargetSchema.extend({
  generation: z.uuid(),
  turnId: z.string().min(1).max(256),
}).strict();
/** Keys for a session's terminal composer: a slash command, or a numbered menu's number. */
export const ControlKeysSchema = ControlTargetSchema.extend({
  text: z
    .string()
    .min(1)
    .max(16 * 1024),
}).strict();
/** What stopping or removing found beside the fact that it happened. */
export const ControlStopReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  accepted: z.literal(true),
  /** False when the session was already down: the state asked for, reached without a kill. */
  stopped: z.boolean(),
  /** A process group that outlived the session; null when nothing did. */
  lingering: z.int().nullable(),
  /** Background task PIDs that outlived session stop cleanup, when any remain. */
  remainingBackgroundPids: z.array(z.number().int().positive()).max(64).optional(),
});
export const ControlActionReceiptSchema = z.object({
  target: ManagedPeerOutputSchema,
  accepted: z.literal(true),
});
