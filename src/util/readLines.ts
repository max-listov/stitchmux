import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import type { Readable } from 'node:stream';

// Byte-level jsonl line readers, shared by every layer that touches transcript files
// (agent adapters, TUI discover, fork detection). Transcripts grow to tens of MB, so the
// hot paths never read whole files — only a head slice or a tail window.

/** Exact full read (line numbers preserved). Only for paths that NEED absolute numbers
 *  (the `transcript --cursor` contract); everything hot goes through the windows below. */
export function readLines(path: string): string[] {
  const lines = readFileSync(path, 'utf8').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const TAIL_CHUNK = 512 * 1024;

/** Default ceiling for one tail read. A line cap alone does not bound cost: cost is bytes,
 *  and a record's size is the agent's business, not ours. Transcripts exist in the wild whose
 *  lines run to six figures of bytes, where "the last 2000 lines" means "well over a gigabyte,
 *  concatenated and decoded into one string". Every read is therefore capped by BOTH. */
export const DEFAULT_TAIL_BYTES = 512 * 1024;

/** Ladder for readTailUntil: start small, widen only while a fact is still missing. The top
 *  rung is the point past which we would rather report an unknown model than freeze the UI. */
export const TAIL_BUDGETS: readonly number[] = [512 * 1024, 4 * 1024 * 1024];

/** Read just the last `maxLines` lines, and never more than `maxBytes` — the hot paths (list
 *  row, TUI pane, CTX fallback) only ever parse a tail window, so reading the whole file each
 *  poll tick was the dominant I/O cost of the entire app. Pulls 512KB slices from the file end
 *  until enough newlines are seen OR the byte budget is spent; newline counting is byte-level
 *  (0x0A never occurs inside a UTF-8 multi-byte char) and decoding happens once over the joined
 *  buffer, so slice borders can't split chars. Absolute line NUMBERS are lost — the
 *  `transcript --cursor` contract keeps going through readLines (exact, full read). */
export function readTailLines(
  path: string,
  maxLines: number,
  maxBytes: number = DEFAULT_TAIL_BYTES,
): string[] {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return [];
  }
  const budget = Math.max(1, maxBytes);
  // The whole file fits in one chunk AND in the budget → read it outright, line numbers intact.
  if (size <= TAIL_CHUNK && size <= budget) {
    const lines = readLines(path);
    return lines.length > maxLines ? lines.slice(-maxLines) : lines;
  }
  const floor = Math.max(0, size - budget);
  const fd = openSync(path, 'r');
  const slices: Buffer[] = [];
  try {
    let start = size;
    let newlines = 0;
    // maxLines+1 newlines: the first line of a mid-file window is dropped as possibly partial.
    while (start > floor && newlines <= maxLines) {
      const from = Math.max(floor, start - TAIL_CHUNK);
      const buf = Buffer.alloc(start - from);
      readSync(fd, buf, 0, buf.length, from);
      slices.unshift(buf);
      start = from;
      let pos = buf.indexOf(10, 0);
      while (pos !== -1) {
        newlines++;
        pos = buf.indexOf(10, pos + 1);
      }
    }
    const lines = Buffer.concat(slices).toString('utf8').split('\n');
    // A window that starts mid-file opens on a partial record — drop it. This is also why a
    // budget-truncated window can come back empty: one record larger than the whole budget.
    if (start > 0) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.length > maxLines ? lines.slice(-maxLines) : lines;
  } finally {
    closeSync(fd);
  }
}

/** Read a tail window that grows only while `satisfied` still reports something missing.
 *  Facts like "which model" or "how many tokens" ride recent records, so the first rung
 *  answers almost every call; the ladder exists for the rare transcript where it doesn't,
 *  and it STOPS rather than walking back through the whole file. */
export function readTailUntil(
  path: string,
  maxLines: number,
  satisfied: (lines: string[]) => boolean,
  budgets: readonly number[] = TAIL_BUDGETS,
): string[] {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return [];
  }
  let lines: string[] = [];
  for (const budget of budgets) {
    lines = readTailLines(path, maxLines, budget);
    // Stop on the answer, or once the window already spans the entire file — a wider
    // budget past that point re-reads the same bytes and cannot reveal anything new.
    if (satisfied(lines) || budget >= size) return lines;
  }
  return lines;
}

/** First `bytes` of the file as lines, without reading the whole (multi-MB) transcript.
 *  The last line of the slice may be cut mid-record — callers JSON.parse defensively. */
export function readHeadLines(path: string, bytes: number): string[] {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return [];
  }
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.toString('utf8', 0, n).split('\n');
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/** Read one complete first JSONL record without loading the rest of a multi-MB rollout. */
export function readFirstLine(path: string, maxBytes = 2 * 1024 * 1024): string | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < maxBytes) {
      const size = Math.min(64 * 1024, maxBytes - offset);
      const buf = Buffer.alloc(size);
      const n = readSync(fd, buf, 0, size, offset);
      if (n === 0) break;
      const slice = buf.subarray(0, n);
      const newline = slice.indexOf(10);
      chunks.push(newline === -1 ? slice : slice.subarray(0, newline));
      if (newline !== -1) return Buffer.concat(chunks).toString('utf8');
      offset += n;
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Complete lines appended to a growing file since the previous call. Everything here is BYTES —
 *  the position, the size it is compared against, and the held partial line — because the position
 *  comes from the file size: cutting decoded text at it drifts one character per multibyte
 *  character before it and eats the start of the next line. A character split by a write boundary
 *  stays undecoded in `carry` until the rest of it arrives; 0x0A never occurs inside one. */
export interface LineTail {
  /** New complete lines, or `null` when the file cannot be read right now. */
  read(): string[] | null;
  /** Start over at byte 0 of whatever file is at the path now (rotation, truncation). */
  reset(): void;
}

export function tailLines(path: string, from: number): LineTail {
  let offset = from;
  let carry: Buffer = Buffer.alloc(0);
  const reset = (): void => {
    offset = 0;
    carry = Buffer.alloc(0);
  };
  const read = (): string[] | null => {
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch {
      return null; // gone for a moment (rotation) — the next call finds the new generation
    }
    try {
      const size = fstatSync(fd).size;
      if (size < offset) reset(); // shrank under us: those bytes belong to a previous generation
      if (size === offset) return [];
      const chunk = Buffer.alloc(size - offset);
      const n = readSync(fd, chunk, 0, chunk.length, offset);
      offset += n;
      const bytes = Buffer.concat([carry, chunk.subarray(0, n)]);
      const end = bytes.lastIndexOf(10);
      if (end === -1) {
        carry = bytes;
        return [];
      }
      carry = Buffer.from(bytes.subarray(end + 1));
      return bytes.toString('utf8', 0, end).split('\n');
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  };
  return { read, reset };
}

export interface StreamLineOptions {
  signal?: AbortSignal | undefined;
  /**
   * Optional per-line byte ceiling (excluding a single trailing `\r` before `\n`).
   * Lines exceeding this limit stop buffering in RAM and emit `{ oversized: true, ... }`
   * once `\n` or EOF arrives, keeping peak memory bounded on multi-hundred-MiB lines.
   */
  maxLineBytes?: number;
  /** Literal UTF-8 marker substrings scanned incrementally across oversized lines. */
  markers?: readonly string[];
  /** Number of leading bytes kept in `head` for oversized lines (default 4096). */
  headBytes?: number;
}

export type StreamLineItem =
  | { readonly oversized: false; readonly text: string }
  | {
      readonly oversized: true;
      readonly head: string;
      readonly bytes: number;
      readonly matchedMarkers: ReadonlySet<string>;
    };

function toBufferChunk(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(String(chunk), 'utf8');
}

/**
 * Stream lines from a binary `Readable` split strictly on byte `0x0A` (`\n`), stripping at most
 * one trailing `0x0D` (`\r`). Unlike `node:readline`, unescaped RFC 8259 JSON characters `U+2028`
 * and `U+2029` never split a record, multi-byte UTF-8 sequences split across chunks decode intact,
 * and lines beyond `maxLineBytes` drain in O(1) memory while still tracking `head` and `markers`.
 */
export async function* iterateStreamLines(
  stream: Readable,
  options: StreamLineOptions = {},
): AsyncGenerator<StreamLineItem> {
  const { signal, maxLineBytes, markers = [], headBytes = 4096 } = options;
  if (signal?.aborted) {
    stream.on('error', () => {});
    stream.destroy();
    signal.throwIfAborted();
  }

  const markerBuffers = markers
    .filter((m) => m.length > 0)
    .map((text) => ({ text, buf: Buffer.from(text, 'utf8') }));
  const maxMarkerLen = markerBuffers.reduce((acc, m) => Math.max(acc, m.buf.length), 0);
  const overlapKeep = Math.max(0, maxMarkerLen - 1);

  let pending: Buffer[] = [];
  let pendingBytes = 0;

  let oversized = false;
  let oversizedBytes = 0;
  let headParts: Buffer[] = [];
  let headLen = 0;
  let overlap: Buffer = Buffer.alloc(0);
  let matchedMarkers = new Set<string>();
  let lastOversizedByte = -1;

  const appendHead = (slice: Buffer): void => {
    if (headLen >= headBytes || slice.length === 0) return;
    const take = Math.min(slice.length, headBytes - headLen);
    headParts.push(Buffer.from(slice.subarray(0, take)));
    headLen += take;
  };

  const scanMarkers = (slice: Buffer): void => {
    if (slice.length === 0 || markerBuffers.length === 0) return;
    if (matchedMarkers.size === markerBuffers.length) return;
    const hay = overlap.length > 0 ? Buffer.concat([overlap, slice]) : slice;
    for (const marker of markerBuffers) {
      if (!matchedMarkers.has(marker.text) && hay.indexOf(marker.buf) !== -1) {
        matchedMarkers.add(marker.text);
      }
    }
    overlap =
      overlapKeep === 0
        ? Buffer.alloc(0)
        : Buffer.from(hay.subarray(Math.max(0, hay.length - overlapKeep)));
  };

  const feedOversized = (slice: Buffer): void => {
    if (slice.length === 0) return;
    appendHead(slice);
    scanMarkers(slice);
    oversizedBytes += slice.length;
    lastOversizedByte = slice[slice.length - 1] ?? -1;
  };

  const enterOversized = (extraSlice: Buffer): void => {
    oversized = true;
    oversizedBytes = 0;
    headParts = [];
    headLen = 0;
    overlap = Buffer.alloc(0);
    matchedMarkers = new Set<string>();
    lastOversizedByte = -1;
    for (const part of pending) feedOversized(part);
    pending = [];
    pendingBytes = 0;
    feedOversized(extraSlice);
  };

  const finishOversized = (): StreamLineItem => {
    const bytes = lastOversizedByte === 0x0d ? oversizedBytes - 1 : oversizedBytes;
    const head =
      headParts.length === 0
        ? ''
        : (headParts.length === 1 ? (headParts[0] as Buffer) : Buffer.concat(headParts)).toString(
            'utf8',
          );
    const matched = matchedMarkers;
    oversized = false;
    oversizedBytes = 0;
    headParts = [];
    headLen = 0;
    overlap = Buffer.alloc(0);
    matchedMarkers = new Set<string>();
    lastOversizedByte = -1;
    return { oversized: true, head, bytes, matchedMarkers: matched };
  };

  const onAbort = () => {
    stream.destroy();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for await (const rawChunk of stream) {
      signal?.throwIfAborted();
      const buf = toBufferChunk(rawChunk);
      let start = 0;
      while (start < buf.length) {
        signal?.throwIfAborted();
        const nl = buf.indexOf(0x0a, start);
        if (nl !== -1) {
          const sliceLen = nl - start;
          if (oversized) {
            if (sliceLen > 0) feedOversized(buf.subarray(start, nl));
            yield finishOversized();
          } else if (pending.length === 0) {
            const end = sliceLen > 0 && buf[nl - 1] === 0x0d ? nl - 1 : nl;
            const lineBytes = end - start;
            if (maxLineBytes !== undefined && lineBytes > maxLineBytes) {
              enterOversized(buf.subarray(start, nl));
              yield finishOversized();
            } else {
              yield { oversized: false, text: buf.toString('utf8', start, end) };
            }
          } else {
            if (sliceLen > 0) {
              pending.push(Buffer.from(buf.subarray(start, nl)));
              pendingBytes += sliceLen;
            }
            const lastPart = pending[pending.length - 1] as Buffer;
            const hasCr = lastPart.length > 0 && lastPart[lastPart.length - 1] === 0x0d;
            const lineBytes = hasCr ? pendingBytes - 1 : pendingBytes;
            if (maxLineBytes !== undefined && lineBytes > maxLineBytes) {
              enterOversized(Buffer.alloc(0));
              yield finishOversized();
            } else {
              const combined =
                pending.length === 1
                  ? (pending[0] as Buffer)
                  : Buffer.concat(pending, pendingBytes);
              pending = [];
              pendingBytes = 0;
              yield { oversized: false, text: combined.toString('utf8', 0, lineBytes) };
            }
          }
          start = nl + 1;
          continue;
        }

        const slice = buf.subarray(start);
        if (oversized) {
          feedOversized(slice);
        } else if (maxLineBytes !== undefined && pendingBytes + slice.length > maxLineBytes + 1) {
          enterOversized(slice);
        } else if (slice.length > 0) {
          // Copy tail bytes so upstream chunk buffers (e.g. zstd decompress) cannot alias pending data.
          pending.push(Buffer.from(slice));
          pendingBytes += slice.length;
        }
        break;
      }
    }

    signal?.throwIfAborted();
    if (oversized) {
      yield finishOversized();
    } else if (pendingBytes > 0) {
      const lastPart = pending[pending.length - 1] as Buffer;
      const hasCr = lastPart.length > 0 && lastPart[lastPart.length - 1] === 0x0d;
      const lineBytes = hasCr ? pendingBytes - 1 : pendingBytes;
      if (maxLineBytes !== undefined && lineBytes > maxLineBytes) {
        enterOversized(Buffer.alloc(0));
        yield finishOversized();
      } else {
        const combined =
          pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        yield { oversized: false, text: combined.toString('utf8', 0, lineBytes) };
      }
    }
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stream.destroy();
  }
}
