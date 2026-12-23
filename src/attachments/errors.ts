import type { AppError } from 'stitchkit';
import { refusals } from '../control/schema/refusals.ts';
import { RUNTIME_IMAGE_BYTES } from '../runtime/capabilities.ts';
import type { Session } from '../types.ts';

export class AttachmentFault extends Error {
  constructor(
    readonly reason: string,
    options?: ErrorOptions & {
      /**
       * What the caller is told instead of the generic refusal. Only for a fact about the request
       * itself — never about the store — so it reveals nothing a caller could not already see.
       */
      refusal?: AppError;
    },
  ) {
    super(reason, options);
    this.refusal = options?.refusal;
  }
  readonly refusal: AppError | undefined;
}

export function attachmentRefusal(): AppError {
  return refusals.errors.ATTACHMENT_UNAVAILABLE({
    message: 'The image attachment is unavailable',
  });
}

export function assertAttachment(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new AttachmentFault(reason);
}

/**
 * The refusal for an image larger than the target runtime takes, or null when it fits.
 *
 * Asked at the first call that names the size (`attachment.begin`) and again when a reference is
 * sent (`message.send`): a reference outlives the session it was uploaded for, and the runtime it
 * goes to now may take less. Accepting it would end in a turn that drops it after a yes.
 */
export function runtimeImageRefusal(
  session: Pick<Session, 'agent'>,
  bytes: number,
): AppError | null {
  const limit = RUNTIME_IMAGE_BYTES[session.agent];
  return bytes <= limit
    ? null
    : refusals.errors.TOO_LARGE({
        message: `The image is ${bytes} bytes; ${session.agent} sessions take images of at most ${limit} bytes`,
      });
}
