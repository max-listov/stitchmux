import {
  extractWireClientError,
  extractWireServiceError,
  type StreamItem,
  WireClientError,
  WireServiceError,
} from '@stitchwire/client';
import { classifyControlFailure } from '../../control/client/errors.ts';
import {
  type ControlNativeSnapshot,
  ControlNativeSnapshotSchema,
} from '../../control/schema/native.ts';
import {
  ControlNativeStreamFrameSchema,
  NativeStreamFrameUnrepresentable,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
} from '../../control/schema/nativeStreamWire.ts';
import { utf8ByteLength } from '../../util/redactText.ts';
import type { RemoteFailureVerdict, StreamEndVerdict } from './types.ts';

export const REMOTE_COMPLETED_BACKOFF_MS = [500, 1_000, 2_000, 5_000] as const;

const PERM_SVC = new Set(['denied', 'invalid-request', 'unsupported']);
const PERM_CLI = new Set(['permission', 'invalid-request', 'unsupported', 'version']);

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Bounded UTF-8 NDJSON splitter enforcing `STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES`. */
export class BoundedNdjsonSplitter {
  private readonly dec = new TextDecoder('utf-8');
  private buf = '';
  private bufBytes = 0;
  constructor(private readonly maxBytes = STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES) {}
  get hasPending(): boolean {
    return this.buf.length > 0;
  }
  push(chunk: Uint8Array): string[] {
    return chunk.byteLength === 0
      ? []
      : this.consume(this.dec.decode(chunk, { stream: true }));
  }
  flush(): string[] {
    return this.consume(`${this.dec.decode()}\n`);
  }
  private consume(text: string): string[] {
    const lines: string[] = [];
    for (let pos = 0; ; ) {
      const nl = text.indexOf('\n', pos);
      const seg = nl === -1 ? text.slice(pos) : text.slice(pos, nl);
      const bytes = this.bufBytes + utf8ByteLength(seg) + (nl === -1 ? 0 : 1);
      if (bytes > this.maxBytes) {
        this.buf = '';
        this.bufBytes = 0;
        throw new NativeStreamFrameUnrepresentable(bytes);
      }
      if (nl === -1) {
        this.buf += seg;
        this.bufBytes = bytes;
        return lines;
      }
      const line = this.buf + seg;
      this.buf = '';
      this.bufBytes = 0;
      if (line.trim()) lines.push(line);
      pos = nl + 1;
    }
  }
}

/** Validate one remote stream frame (`ControlNativeStreamFrameSchema` -> `ControlNativeSnapshotSchema`). */
export function parseRemoteNativeStreamFrame(
  rawLine: string,
  chunkCursor: string | null = null,
): { readonly snapshot: ControlNativeSnapshot; readonly cursor: string } {
  const parsed: unknown = JSON.parse(rawLine);
  const direct = ControlNativeStreamFrameSchema.safeParse(parsed);
  if (direct.success) {
    return {
      snapshot: ControlNativeSnapshotSchema.parse(JSON.parse(direct.data.data)),
      cursor: direct.data.cursor,
    };
  }
  const wrapped = ControlNativeStreamFrameSchema.parse(
    chunkCursor !== null
      ? { channel: 'data', data: rawLine, cursor: chunkCursor }
      : parsed,
  );
  return { snapshot: ControlNativeSnapshotSchema.parse(parsed), cursor: wrapped.cursor };
}

function verdict(perm: boolean, unsup: boolean, message: string): RemoteFailureVerdict {
  const code = unsup ? 'UNSUPPORTED' : perm ? 'FORBIDDEN' : 'UNAVAILABLE';
  return { retryable: !perm, code, status: perm ? 403 : 503, message };
}

/** Classify `WireServiceError`, `WireClientError`, or control failures, surfacing `detail`. */
export function classifyRemoteWireError(error: unknown): RemoteFailureVerdict {
  const svc = error instanceof WireServiceError ? error : extractWireServiceError(error);
  if (svc) {
    const perm =
      PERM_SVC.has(svc.outcome.code) || ['policy', 'request'].includes(svc.refusal);
    return verdict(
      perm,
      perm && svc.outcome.code === 'unsupported',
      svc.detail ?? (svc.message || `StitchWire service failure (${svc.outcome.code})`),
    );
  }
  const cli = error instanceof WireClientError ? error : extractWireClientError(error);
  if (cli) {
    const perm = PERM_CLI.has(cli.code);
    return verdict(
      perm,
      perm && cli.code === 'unsupported',
      cli.message || `StitchWire client failure (${cli.code})`,
    );
  }
  const c = classifyControlFailure(error);
  return {
    retryable: c.retryable,
    code: c.code ?? (c.retryable ? 'UNAVAILABLE' : 'FORBIDDEN'),
    status: c.status ?? (c.retryable ? 503 : 409),
    message: c.reason,
  };
}

function toStreamEnd(
  reconnect: boolean,
  retryable: boolean,
  code: string | null,
  status: number,
  message: string,
): StreamEndVerdict {
  return { reconnect, retryable, code, status, message };
}

/** Classify a remote `StreamItem` `end` + buffered `stderr` via `classifyControlFailure`. */
export function classifyRemoteStreamEnd(
  end: { readonly code: number; readonly reason: string },
  stderrText: string,
): StreamEndVerdict {
  if (end.code === 0 && ['timeout', 'limit', 'completed'].includes(end.reason))
    return toStreamEnd(true, true, null, 200, end.reason);
  if (end.reason === 'unsupported')
    return toStreamEnd(
      false,
      false,
      'UNSUPPORTED',
      409,
      'Remote native stream is unsupported on this peer',
    );
  const lines = stderrText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let last: ReturnType<typeof classifyControlFailure> | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    last = classifyControlFailure(lines[i]);
    if (!last.retryable)
      return toStreamEnd(
        false,
        false,
        last.code ?? 'STREAM_UNAVAILABLE',
        last.status ?? 409,
        last.reason,
      );
  }
  return toStreamEnd(
    false,
    true,
    last?.code ?? 'STREAM_UNAVAILABLE',
    last?.status ?? 503,
    last?.reason ?? `Remote native stream exited with code ${end.code} (${end.reason})`,
  );
}

export function classifyRemoteStreamErrorFrame(f: {
  readonly failure: string;
  readonly refusal: string;
  readonly detail: string;
  readonly reason: string;
}): RemoteFailureVerdict {
  const perm =
    ['denied', 'rejected'].includes(f.failure) ||
    f.reason === 'unsupported' ||
    ['policy', 'request'].includes(f.refusal);
  return verdict(
    perm,
    f.reason === 'unsupported',
    f.detail || `Remote stream failed (${f.failure}/${f.reason})`,
  );
}

export function chunkLines(
  splitter: BoundedNdjsonSplitter,
  item: Extract<StreamItem, { kind: 'chunk' }>,
): string[] {
  if (
    item.frame.channel === 'data' &&
    item.frame.cursor !== null &&
    !splitter.hasPending
  ) {
    const text = new TextDecoder('utf-8').decode(item.data);
    if (utf8ByteLength(text) > STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES) {
      throw new NativeStreamFrameUnrepresentable(utf8ByteLength(text));
    }
    return text.includes('\n') ? splitter.push(item.data) : text.trim() ? [text] : [];
  }
  return splitter.push(item.data);
}
