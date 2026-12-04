import { z } from 'zod';
import { managedPeerKey } from '../../chat/identity.ts';
import { ManagedPeerSchema } from '../../chat/identitySchema.ts';
import { ControlNativeCursorSchema } from './native.ts';
import { refusals } from './refusals.ts';

export const STITCHMUX_NATIVE_STREAM_PROFILE = 'stitchmux-native';
export const STITCHMUX_NATIVE_STREAM_COMMAND = 'control-native-stream';
export const STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES = 4096;
/**
 * What the remote transport under this stream actually allows, and it is TWO ceilings on two quantities.
 *
 * The transport reads the producer's NDJSON with a parser bounded at `maxChunkBytes * 2`, and
 * separately refuses any framed chunk whose `data` exceeds `maxChunkBytes`. That knob is the
 * broker's, its schema maximum is 32 KiB, and its default is the same 32 KiB — so no deployment can
 * raise it. Read from the transport's source, not inferred from its behaviour.
 *
 * The budget here used to be derived from this project's own `CONTROL_MAX_BYTES` — 513 KiB, eight
 * times what the remote transport carries. Sizing the frame against it produced frames that satisfied our
 * contract and died on the remote transport, and the earlier fix made that worse in an instructive way: it
 * corrected the QUANTITY being measured (the line, not the payload) while keeping the wrong LIMIT,
 * which is the same defect one level up. A number has to come from whoever enforces it.
 *
 * A broker configured BELOW the default would still refuse us, and nothing on this side can see
 * that value. Then the refusal is the transport's and names its own ceiling; there is no honest way
 * to pre-empt a limit we cannot read.
 */
export const STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES = 32 * 1024;
export const STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES = STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES * 2;
export const STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS = 2000;

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

const ControlNativeStreamCursorPayloadSchema = z
  .object({
    v: z.literal(2),
    target: ManagedPeerSchema,
    cursor: ControlNativeCursorSchema,
  })
  .strict();

const ControlNativeStreamCursorTokenSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^ccn_[A-Za-z0-9_-]+$/);

export const ControlNativeStreamRequestSchema = z
  .object({
    target: ManagedPeerSchema,
    cursor: ControlNativeStreamCursorTokenSchema.nullable().default(null),
  })
  .strict();
export type ControlNativeStreamRequest = z.output<typeof ControlNativeStreamRequestSchema>;

export const ControlNativeStreamCursorSchema = ControlNativeStreamCursorTokenSchema.transform(
  (token, ctx) => {
    try {
      const encoded = token.slice(4).replace(/-/g, '+').replace(/_/g, '/');
      const padding = '='.repeat((4 - (encoded.length % 4)) % 4);
      const binary = atob(encoded + padding);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      return ControlNativeStreamCursorPayloadSchema.parse(
        JSON.parse(new TextDecoder().decode(bytes)),
      );
    } catch {
      ctx.addIssue({ code: 'custom', message: 'invalid native stream cursor' });
      return z.NEVER;
    }
  },
);

/**
 * The bytes a consumer actually reads: the serialized frame plus the newline that delimits it.
 *
 * This is the quantity the budget was always about, and it is NOT the size of `data`. `data` is
 * itself JSON, so serializing the frame escapes it a second time — every quote and backslash inside
 * grows again — and content carrying code or JSON is escaped twice over. Measured on a payload
 * exactly at the budget: 525_312 bytes of `data` became a 605_332-byte line, 80_020 over.
 */
export function controlNativeStreamFrameBytes(frame: unknown): number {
  return utf8ByteLength(`${JSON.stringify(frame)}\n`);
}

export const ControlNativeStreamFrameSchema = z
  .object({
    channel: z.literal('data'),
    data: z.string(),
    cursor: ControlNativeStreamCursorTokenSchema,
  })
  .strict()
  // Checked on the LINE, not on `data`. Checking the payload and enforcing on the remote transport is one
  // number answering two different questions, and the gap between them is where a frame nobody
  // could parse got through: the consumer's framed reader hit its buffer bound, died, reconnected,
  // received the same line and died again — a retry loop that cannot converge, because a retry
  // makes nothing smaller. A conversation showed as queued for twenty-two hours behind it.
  .refine(
    (frame) => controlNativeStreamFrameBytes(frame) <= STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
    'native stream frame exceeds the line budget',
  )
  // And the payload separately, because the transport checks it separately. Two ceilings on two
  // quantities is not redundancy: the line is what the parser buffers, `data` is what the chunk
  // check measures, and a frame can satisfy either one alone.
  .refine(
    (frame) => utf8ByteLength(frame.data) <= STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
    'native stream payload exceeds the chunk budget',
  );
export type ControlNativeStreamFrame = z.infer<typeof ControlNativeStreamFrameSchema>;

export function encodeControlNativeStreamCursor(
  target: z.output<typeof ManagedPeerSchema>,
  cursor: z.output<typeof ControlNativeCursorSchema>,
): string {
  const payload = JSON.stringify(
    ControlNativeStreamCursorPayloadSchema.parse({ v: 2, target, cursor }),
  );
  const bytes = encoder.encode(payload);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `ccn_${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}`;
}

export function readControlNativeStreamCursor(
  token: string | null,
  target: z.output<typeof ManagedPeerSchema>,
): z.output<typeof ControlNativeCursorSchema> | null {
  if (token === null) return null;
  const parsed = ControlNativeStreamCursorSchema.safeParse(token);
  if (!parsed.success)
    throw refusals.errors.INVALID_CURSOR({ message: 'Invalid native stream cursor' });
  if (managedPeerKey(parsed.data.target) !== managedPeerKey(target))
    throw refusals.errors.CURSOR_MISMATCH({
      message: 'Native stream cursor belongs to another target',
    });
  return parsed.data.cursor;
}

/**
 * Nothing left to shed and still over the budget: there is no honest smaller frame to send.
 *
 * Named on its own because the two ways a producer can fail want opposite answers from a consumer.
 * A stream that could not be opened is worth another attempt; a frame whose fixed fields alone
 * exceed the remote transport is not, and a retry returns to exactly the same line. Carries sizes only — no
 * thread content ever leaves through an error path.
 */
export class NativeStreamFrameUnrepresentable extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    super(
      `native stream frame is ${bytes} bytes with nothing left to shed, over the ${STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES}-byte budget`,
    );
    this.name = 'NativeStreamFrameUnrepresentable';
    this.bytes = bytes;
  }
}

export const StitchMuxNativeStreamProfileSchema = z
  .object({
    bin: z.string().startsWith('/'),
    argv: z.tuple([z.literal(STITCHMUX_NATIVE_STREAM_COMMAND)]),
    callerArgs: z.object({ mode: z.literal('none') }).strict(),
    stdin: z
      .object({
        mode: z.literal('text'),
        maxBytes: z.literal(STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES),
      })
      .strict(),
    env: z.object({ inherit: z.tuple([]), set: z.object({}).strict() }).strict(),
    timeoutMs: z.literal(900_000),
    maxBytes: z.literal(64 * 1024 * 1024),
    concurrency: z.literal(4),
    format: z.object({ mode: z.literal('ndjson'), stableCursor: z.literal(true) }).strict(),
  })
  .strict();

/** Operator supplies only the standard installed `stitchmux` executable path. The installer publishes
 * a PATH-independent POSIX shim with absolute runtime and bundle paths, so the fixed empty
 * environment is executable without weakening the profile. argv and framing remain owner-fixed. */
export function createStitchMuxNativeStreamProfile(bin: string) {
  return StitchMuxNativeStreamProfileSchema.parse({
    bin,
    argv: [STITCHMUX_NATIVE_STREAM_COMMAND],
    callerArgs: { mode: 'none' },
    stdin: { mode: 'text', maxBytes: STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES },
    env: { inherit: [], set: {} },
    timeoutMs: 900_000,
    maxBytes: 64 * 1024 * 1024,
    concurrency: 4,
    format: { mode: 'ndjson', stableCursor: true },
  });
}
