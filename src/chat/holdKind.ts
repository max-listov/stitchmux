import { z } from 'zod';

/** Structural state of an interactive agent pane, classified by the provider's pane inspector. */
export type ChatPaneState =
  | 'deliverable'
  | 'working'
  | 'queued-input'
  | 'menu'
  | 'input-busy'
  | 'not-drawn'
  | 'unknown';

/**
 * Why delivery is held, as a value a consumer can branch on.
 *
 * The vocabulary already existed — `ChatPaneState` — and was thrown away at exactly this point:
 * only the prose was persisted, so everything downstream had a sentence where it needed a kind. A
 * consumer reading "queued" could not tell a recipient sitting in a selection menu, which needs a
 * person, from one mid-turn, which needs nothing but time; it showed "queued" for both, and a
 * conversation sat that way for twenty-two hours.
 *
 * `other` is for a hold recorded before this field existed, or by a future site that has not been
 * given a kind. It means "the text is all there is", never "nothing is wrong".
 */
export const ChatHoldKindSchema = z.enum([
  'working',
  'queued-input',
  'menu',
  'input-busy',
  'not-drawn',
  'rate-limited',
  'human-typing',
  'not-settled',
  // The recipient is being put to sleep, sleeps or is waking; delivery resumes once it is awake.
  'sleeping',
  'other',
]);
export type ChatHoldKind = z.infer<typeof ChatHoldKindSchema>;

/**
 * The pane state, as the kind a consumer reads. `deliverable` and `unknown` are not holds — the
 * first is not a refusal at all, and the second says the inspection could not tell, which is
 * exactly what `other` means here: the text is all there is.
 */
export function holdKindOf(state: ChatPaneState): ChatHoldKind {
  return state === 'deliverable' || state === 'unknown' ? 'other' : state;
}

/**
 * Active delivery hold on a managed session, exposed on `ControlRow`, `ControlNativeSnapshot`, and
 * `ControlMessageReceipt`. `since` stays stable while the daemon keeps holding the same message so
 * snapshot streams emit one frame on transition rather than ticking every second.
 */
export const DeliveryHoldSchema = z.object({
  messageId: z.string().min(1).max(256).nullable(),
  kind: ChatHoldKindSchema,
  reason: z.string().max(512),
  since: z.iso.datetime(),
});
export type DeliveryHold = z.infer<typeof DeliveryHoldSchema>;
