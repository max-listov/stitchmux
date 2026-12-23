import { z } from 'zod';

export const ATTACHMENT_LIMITS = {
  imageBytes: 8 * 1024 * 1024,
  messageBytes: 16 * 1024 * 1024,
  imagesPerMessage: 4,
  chunkBytes: 24 * 1024,
  dimension: 8192,
  pixels: 16 * 1024 * 1024,
  uploadTtlMs: 30 * 60 * 1000,
  unretainedTtlMs: 24 * 60 * 60 * 1000,
  hostBytes: 256 * 1024 * 1024,
  hostUploads: 32,
  targetUploads: 8,
  records: 1024,
  pins: 4096,
  /**
   * The bound exists to stop a decoder that never returns, not to make one fast — so it is set
   * where a hang is unmistakable rather than where a busy machine looks like one.
   *
   * Nearly all of this is process startup, not decoding. Measured on a loaded host: 1.3s to 3.2s
   * for a one-pixel PNG, against the previous five-second bound — a margin of about one and a half,
   * and a machine can be busier than that. Past it a perfectly good image is refused as
   * unavailable, and the caller is told nothing that would let them tell "too busy" from "not an
   * image". Twenty seconds is six times the slowest start measured and still ends a hang.
   *
   * It cannot be longer: `attachment.finalize` waits for the decoder inside one control call, and
   * the fleet's service transport ends every call at thirty seconds (`SERVICE_MAX_TIMEOUT_MS`).
   */
  decodeDeadlineMs: 20_000,
};

/**
 * Finalize runs the decoder, which has a deadline of its own; the call around it gets that deadline
 * and the store read and commit on either side. Any shorter bound ends a decode its own deadline
 * still allows, and the caller is told the upload timed out when the image was fine.
 */
export const ATTACHMENT_FINALIZE_TIMEOUT_MS = ATTACHMENT_LIMITS.decodeDeadlineMs + 5_000;

/**
 * How long a client waits for `attachment.finalize`: the daemon's own bound and a few seconds for
 * its answer to arrive, which is the whole thirty seconds the service transport allows a call.
 * Declared on the endpoint, so every client of the contract waits this long whatever its default —
 * a client that gives up first reports a timeout for an image the daemon then accepts.
 */
export const ATTACHMENT_FINALIZE_CLIENT_TIMEOUT_MS =
  ATTACHMENT_FINALIZE_TIMEOUT_MS + 5_000;

export const AttachmentMediaTypeSchema = z.enum(['image/png', 'image/jpeg']);
export const AttachmentDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const attachmentReferenceFields = {
  id: z.uuid(),
  digest: AttachmentDigestSchema,
  mediaType: AttachmentMediaTypeSchema,
  bytes: z.number().int().positive().max(ATTACHMENT_LIMITS.imageBytes),
  width: z.number().int().positive().max(ATTACHMENT_LIMITS.dimension),
  height: z.number().int().positive().max(ATTACHMENT_LIMITS.dimension),
};
const withinPixelBudget = (value: { width: number; height: number }) =>
  value.width * value.height <= ATTACHMENT_LIMITS.pixels;
const withinMessageBudget = (values: ReadonlyArray<{ bytes: number }>) =>
  values.reduce((bytes, value) => bytes + value.bytes, 0) <=
  ATTACHMENT_LIMITS.messageBytes;

export const AttachmentReferenceSchema = z
  .object(attachmentReferenceFields)
  .strict()
  .refine(withinPixelBudget);
export const AttachmentReferenceOutputSchema = z
  .object(attachmentReferenceFields)
  .refine(withinPixelBudget);

export const AttachmentReferencesSchema = z
  .array(AttachmentReferenceSchema)
  .max(ATTACHMENT_LIMITS.imagesPerMessage)
  .refine(withinMessageBudget);
export const AttachmentReferencesOutputSchema = z
  .array(AttachmentReferenceOutputSchema)
  .max(ATTACHMENT_LIMITS.imagesPerMessage)
  .refine(withinMessageBudget);

export type AttachmentReference = z.infer<typeof AttachmentReferenceSchema>;
export type AttachmentMediaType = z.infer<typeof AttachmentMediaTypeSchema>;
