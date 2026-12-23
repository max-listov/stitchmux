import { AppError } from 'stitchkit/contract';
import { ApiError, StreamLineLimitError, StreamTruncatedLineError } from 'stitchkit/http';
import { classifyControlFailure } from '../control/client/errors.ts';
import type { ControlNativeSnapshot } from '../control/schema/native.ts';
import {
  controlNativeStreamFrame,
  controlNativeStreamFrames,
} from '../control/schema/nativeStreamContract.ts';
import {
  ControlNativeStreamRequestSchema,
  NativeStreamFrameUnrepresentable,
  readControlNativeStreamCursor,
  STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS,
  STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES,
} from '../control/schema/nativeStreamWire.ts';
import { refusals } from '../control/schema/refusals.ts';
import { createControlClient } from '../control/transport/client.ts';
import { writeOut } from '../util/stdout.ts';

async function boundedStdin(maxBytes: number): Promise<string> {
  const reader = Bun.stdin.stream().getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('Native stream input exceeds its byte budget');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** False when the reader is gone, which ends the stream rather than feeding a closed pipe. */
async function writeFrames(snapshot: ControlNativeSnapshot): Promise<boolean> {
  for (const frame of controlNativeStreamFrames(snapshot)) {
    if (!(await writeOut(`${JSON.stringify(frame)}\n`))) return false;
  }
  return true;
}

/** Re-emit only fresh lease/metadata on idle heartbeats instead of re-sending prior content pages. */
function writeHeartbeat(snapshot: ControlNativeSnapshot): Promise<boolean> {
  return writeOut(
    `${JSON.stringify(
      controlNativeStreamFrame({
        ...snapshot,
        reset: null,
        records: [],
        baseline: [],
      }),
    )}\n`,
  );
}

function parseStreamRequest(raw: string) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw refusals.errors.INVALID_INPUT({
      message: 'Native stream input must be valid JSON',
    });
  }
  const parsed = ControlNativeStreamRequestSchema.safeParse(decoded);
  if (!parsed.success)
    throw refusals.errors.VALIDATION_ERROR({
      message: 'Native stream input failed validation',
    });
  return parsed.data;
}

/**
 * Why the refusal says whether repeating it can help.
 *
 * A consumer reconnects on a dead stream, and that is right for a stream that could not be opened.
 * It is wrong for a frame the remote transport cannot carry — or for a sleeping, archived, blocked,
 * or non-existent session: the reconnect fetches the same refusal and dies on it again, forever.
 * Preserving the structured refusal code and its retryability lets consumers stop reconnecting on
 * deterministic refusals while keeping transient failures retryable.
 */
export function streamRefusal(error: unknown): { error: string; retryable: boolean } {
  if (error instanceof NativeStreamFrameUnrepresentable)
    return { error: 'FRAME_UNREPRESENTABLE', retryable: false };
  if (
    error instanceof StreamLineLimitError ||
    (error instanceof Error && error.name === 'StreamLineLimitError')
  )
    return { error: 'FRAME_UNREPRESENTABLE', retryable: false };
  if (
    error instanceof StreamTruncatedLineError ||
    (error instanceof Error && error.name === 'StreamTruncatedLineError')
  )
    return { error: 'STREAM_UNAVAILABLE', retryable: true };
  if (ApiError.is(error) || AppError.is(error)) {
    const classification = classifyControlFailure(error);
    if (refusals.isCode(error.code))
      return { error: error.code, retryable: classification.retryable };
    if (!classification.retryable)
      return {
        error:
          classification.code && classification.code.length > 0
            ? classification.code
            : error.code.length > 0
              ? error.code
              : 'STREAM_UNAVAILABLE',
        retryable: false,
      };
    return { error: 'STREAM_UNAVAILABLE', retryable: true };
  }
  if (error instanceof Error && error.message.includes('byte budget'))
    return { error: 'INPUT_TOO_LARGE', retryable: false };
  return { error: 'STREAM_UNAVAILABLE', retryable: true };
}

/** Fixed stdin contract + stable cursor; no caller argv, path, credential or provider process. */
export async function cmdControlNativeStream(): Promise<number> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const client = createControlClient();
  let pending: Promise<IteratorResult<ControlNativeSnapshot>> | undefined;
  try {
    const input = parseStreamRequest(
      await boundedStdin(STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES),
    );
    const resume = readControlNativeStreamCursor(input.cursor, input.target);
    const stream = await client.watchNative.withOptions(
      { target: input.target, cursor: resume },
      { signal: abort.signal },
    );
    const iterator = stream[Symbol.asyncIterator]();
    pending = iterator.next();
    let last: ControlNativeSnapshot | null = null;
    while (!abort.signal.aborted) {
      const outcome = await Promise.race([
        pending.then((value) => ({ kind: 'item' as const, value })),
        Bun.sleep(STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS).then(() => ({
          kind: 'heartbeat' as const,
        })),
      ]);
      if (outcome.kind === 'heartbeat') {
        if (last !== null) {
          if (Date.parse(last.expiresAt) <= Date.now())
            throw new Error('Native stream lease expired');
          if (!(await writeHeartbeat(last))) break;
        }
        continue;
      }
      if (outcome.value.done) break;
      last = outcome.value.value;
      if (!(await writeFrames(last))) break;
      pending = iterator.next();
    }
    return 0;
  } catch (error) {
    if (abort.signal.aborted) return 0;
    process.stderr.write(`${JSON.stringify(streamRefusal(error))}\n`);
    return 1;
  } finally {
    abort.abort();
    void pending?.catch(() => undefined);
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    await client.close();
  }
}
