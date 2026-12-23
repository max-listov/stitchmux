import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { z } from 'zod';
import { iterateStreamLines, type StreamLineItem } from '../../util/readLines.ts';
import { MAX_JSONL_LINE_BYTES, YieldTimer } from './types.ts';

/*
 * A journal an agent only ever adds to, read on from where the last reading stopped. The journals of
 * long conversations are hundreds of megabytes, and the busiest of them change every few seconds.
 */

/** The bytes before the place a reading stopped at, by which the next one knows the file again. */
const SEAL_BYTES = 4096;
const CHUNK_BYTES = 64 * 1024;

const PlaceSchema = z.object({
  file: z.string(),
  at: z.int().nonnegative(),
  line: z.int().nonnegative(),
  malformed: z.int().nonnegative(),
  seal: z.string(),
});

/** A cursor that cannot be read costs one whole reading of its file. */
function parsed(cursorJson: string | null): unknown {
  try {
    return cursorJson === null ? null : JSON.parse(cursorJson);
  } catch {
    return null;
  }
}

async function bytes(file: FileHandle, from: number, to: number): Promise<Buffer> {
  const buffer = Buffer.alloc(to - from);
  const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
  return buffer.subarray(0, bytesRead);
}

async function sealAt(file: FileHandle, at: number): Promise<string> {
  return createHash('sha256')
    .update(await bytes(file, Math.max(0, at - SEAL_BYTES), at))
    .digest('hex');
}

/** Past the last line end in `[from, size)`; `from` when no line ended there. */
async function endOfLines(file: FileHandle, from: number, size: number): Promise<number> {
  for (let to = size; to > from; ) {
    const start = Math.max(from, to - CHUNK_BYTES);
    const newline = (await bytes(file, start, to)).lastIndexOf(0x0a);
    if (newline !== -1) return start + newline + 1;
    to = start;
  }
  return from;
}

export interface AppendedReading {
  malformed: number;
  cursorJson: string;
  /** Read on from the cursor given: what was found adds to what is known of the file. */
  appended: boolean;
}

/**
 * Gives every line added since `cursorJson` to `line`, which says whether it was malformed. Without a
 * cursor, or when the file is not the one it was taken from, reads the whole file.
 *
 * A last line without an end is read too, and again when it is whole: a journal may end without one,
 * and a line may be caught half written.
 */
export async function readAppended<State>(
  path: string,
  cursorJson: string | null,
  options: {
    fresh: () => State;
    state: z.ZodType<State>;
    markers: readonly string[];
    line: (item: StreamLineItem, number: number, state: State) => boolean;
    signal?: AbortSignal | undefined;
  },
): Promise<AppendedReading> {
  const { signal } = options;
  signal?.throwIfAborted();
  const CursorSchema = z.object({ place: PlaceSchema, state: options.state });
  const file = await open(path, 'r');
  try {
    const stat = await file.stat({ bigint: true });
    const [identity, size] = [`${stat.dev}:${stat.ino}`, Number(stat.size)];
    const held = CursorSchema.safeParse(parsed(cursorJson)).data;
    const known =
      held !== undefined &&
      held.place.file === identity &&
      held.place.at <= size &&
      held.place.seal === (await sealAt(file, held.place.at));
    const from = known ? held.place.at : 0;
    const state = known ? held.state : options.fresh();
    let line = known ? held.place.line : 0;
    let malformed = known ? held.place.malformed : 0;

    const yielder = new YieldTimer();
    const read = async (start: number, end: number): Promise<number> => {
      if (start >= end) return 0;
      let broken = 0;
      const stream = createReadStream(path, {
        start,
        end: end - 1,
        highWaterMark: CHUNK_BYTES,
      });
      try {
        for await (const item of iterateStreamLines(stream, {
          signal,
          maxLineBytes: MAX_JSONL_LINE_BYTES,
          markers: options.markers,
        })) {
          signal?.throwIfAborted();
          line++;
          if (options.line(item, line, state)) broken++;
          if (item.oversized || item.text.length > 4096 || (line & 255) === 0)
            await yielder.maybeYield(signal);
        }
        signal?.throwIfAborted();
      } finally {
        stream.destroy();
      }
      return broken;
    };

    const whole = await endOfLines(file, from, size);
    malformed += await read(from, whole);
    const place = {
      file: identity,
      at: whole,
      line,
      malformed,
      seal: await sealAt(file, whole),
    };
    // Written down before the rest is read, which the next reading takes again.
    const cursor = JSON.stringify({ place, state });
    const rest = await read(whole, size);
    return { malformed: malformed + rest, cursorJson: cursor, appended: known };
  } finally {
    await file.close();
  }
}
