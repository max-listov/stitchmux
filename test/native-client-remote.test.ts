import { describe, expect, test } from 'bun:test';
import {
  type StreamItem,
  type WireClient,
  WireClientError,
  type WireFeed,
  WireServiceError,
} from '@stitchwire/client';
import { AppError } from 'stitchkit/contract';
import type { ControlNativeSnapshot } from '../src/control/schema/native.ts';
import {
  encodeControlNativeStreamCursor,
  NativeStreamFrameUnrepresentable,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  STITCHMUX_NATIVE_STREAM_PROFILE,
} from '../src/control/schema/nativeStreamWire.ts';
import {
  createRemoteNativeTransport,
  REMOTE_NATIVE_STREAM_TIMEOUT_MS,
} from '../src/tui/native/clientTransport.ts';
import {
  BoundedNdjsonSplitter,
  classifyRemoteStreamEnd,
  classifyRemoteWireError,
  REMOTE_COMPLETED_BACKOFF_MS,
} from '../src/tui/native/remoteStream.ts';
import {
  GEN_REMOTE,
  MSG_UUID_1,
  makeSnapshot,
  REMOTE_TARGET,
} from './helpers/nativeClientStateFixture.ts';
import { instance, standIn } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

function asWireFeed(
  gen: AsyncGenerator<StreamItem, void, unknown>,
): WireFeed<StreamItem> {
  return Object.assign(gen, { close() {} });
}

describe('remote transport (src/tui/native/clientTransport.ts)', () => {
  test('BoundedNdjsonSplitter handles mid-UTF-8 chunk splits and rejects >64KiB frames', () => {
    const splitter = new BoundedNdjsonSplitter(STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES);
    const bytes = new TextEncoder().encode('{"msg":"Café 🚀"}\n');
    const emojiIdx = bytes.indexOf(0xf0);
    expect(emojiIdx).toBeGreaterThan(0);
    expect(splitter.push(bytes.subarray(0, emojiIdx + 2))).toEqual([]);
    expect(splitter.push(bytes.subarray(emojiIdx + 2))).toEqual(['{"msg":"Café 🚀"}']);

    const oversized = new Uint8Array(STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES + 10);
    oversized.fill(0x61);
    expect(() => splitter.push(oversized)).toThrow(NativeStreamFrameUnrepresentable);
  });

  test('rejects unconfigured remote peer and returns actionable ORIGIN_REFUSED when remoteOrigin is null', async () => {
    const m = makeMachine({ rcPrefix: 'host-a' });
    expect(() =>
      createRemoteNativeTransport({ m, target: REMOTE_TARGET, remoteOrigin: null }),
    ).toThrow(/not configured in remoteTransport\.peers/);

    const fakeWire: Pick<WireClient, 'invokeService' | 'stream' | 'close'> = {
      invokeService: async () => {
        throw new Error('should not invoke');
      },
      stream: () =>
        asWireFeed(
          (async function* () {
            /* empty */
          })(),
        ),
      close: async () => {},
    };
    const transport = createRemoteNativeTransport({
      m,
      target: REMOTE_TARGET,
      remoteOrigin: null,
      wireClient: fakeWire,
    });
    await expect(
      transport.sendMessage({ messageId: MSG_UUID_1, body: 'hi' }),
    ).rejects.toMatchObject({
      code: 'ORIGIN_REFUSED',
      retryable: false,
      message: expect.stringContaining('terminalClient.remoteOrigin'),
    });
  });

  test('passes explicit timeoutMs: 900_000, reconnects on clean timeout preserving cursor, and stops on SESSION_SLEEPING stderr', async () => {
    const m = makeMachine({ rcPrefix: 'host-a' });
    const streamCalls: Array<{
      to: string;
      profile: string | undefined;
      timeoutMs: number | undefined;
      cursor: string | null | undefined;
    }> = [];
    const snap1 = makeSnapshot({
      target: REMOTE_TARGET,
      generation: GEN_REMOTE,
      sequence: 10,
    });
    const cursor1 = encodeControlNativeStreamCursor(REMOTE_TARGET, {
      generation: GEN_REMOTE,
      sequence: 10,
    });
    const frameLine1 = `${JSON.stringify({ channel: 'data', data: JSON.stringify(snap1), cursor: cursor1 })}\n`;

    let callIdx = 0;
    const fakeWire: Pick<WireClient, 'invokeService' | 'stream' | 'close'> = {
      invokeService: async () => {
        throw new Error('unused');
      },
      stream(request) {
        const prof = 'profile' in request ? request.profile : undefined;
        const cur = 'cursor' in request ? request.cursor : undefined;
        streamCalls.push({
          to: request.to,
          profile: prof,
          timeoutMs: request.timeoutMs,
          cursor: cur,
        });
        const idx = callIdx++;
        return asWireFeed(
          (async function* (): AsyncGenerator<StreamItem, void, unknown> {
            if (idx === 0) {
              yield standIn<StreamItem>({
                kind: 'chunk',
                frame: {
                  channel: 'stdout',
                  encoding: 'base64' as const,
                  seq: 1,
                  cursor: null,
                },
                data: new TextEncoder().encode(frameLine1),
              });
              yield standIn<StreamItem>({
                kind: 'end',
                frame: { code: 0, reason: 'timeout', cursor: cursor1 },
              });
              return;
            }
            yield standIn<StreamItem>({
              kind: 'chunk',
              frame: {
                channel: 'stderr',
                encoding: 'base64' as const,
                seq: 1,
                cursor: null,
              },
              data: new TextEncoder().encode(
                '{"error":"SESSION_SLEEPING","retryable":false,"message":"The session is sleeping; wake it first"}\n',
              ),
            });
            yield standIn<StreamItem>({
              kind: 'end',
              frame: { code: 1, reason: 'completed' as const, cursor: null },
            });
          })(),
        );
      },
      close: async () => {},
    };

    const transport = createRemoteNativeTransport({
      m,
      target: REMOTE_TARGET,
      remoteOrigin: { applicationId: 'app-x', channelId: 'attach' },
      wireClient: fakeWire,
    });
    const received: ControlNativeSnapshot[] = [];
    let caught: unknown = null;
    try {
      for await (const s of transport.watchNative(null, new AbortController().signal)) {
        received.push(s);
      }
    } catch (e) {
      caught = e;
    }

    expect(received).toHaveLength(1);
    expect(received[0]?.sequence).toBe(10);
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[0]).toEqual({
      to: 'host-b',
      profile: STITCHMUX_NATIVE_STREAM_PROFILE,
      timeoutMs: REMOTE_NATIVE_STREAM_TIMEOUT_MS,
      cursor: null,
    });
    expect(streamCalls[1]?.cursor).toBe(cursor1);
    expect(caught).toBeInstanceOf(AppError);
    expect(instance(caught, AppError).code).toBe('SESSION_SLEEPING');
    expect(instance(caught, AppError).retryable).toBe(false);

    for (const code of ['ARCHIVED', 'SESSION_BLOCKED', 'DELEGATION_REFUSED'] as const) {
      const endVerdict = classifyRemoteStreamEnd(
        { code: 1, reason: 'exit' },
        `${JSON.stringify({ error: code, retryable: false })}\n`,
      );
      expect(endVerdict.reconnect).toBe(false);
      expect(endVerdict.retryable).toBe(false);
      expect(endVerdict.code).toBe(code);
    }
  });

  test('classifies permanent WireServiceError and WireClientError as non-retryable surfacing detail', () => {
    const svcDenied = new WireServiceError({
      status: 'failure',
      code: 'denied',
      delivery: 'not-dispatched',
      refusal: 'policy',
      detail: 'Peer ACL forbids native stream',
      transportCause: null,
      retryAfterMs: null,
    });
    const v1 = classifyRemoteWireError(svcDenied);
    expect(v1.retryable).toBe(false);
    expect(v1.message).toBe('Peer ACL forbids native stream');

    const svcUnsup = new WireServiceError({
      status: 'failure',
      code: 'unsupported',
      delivery: 'not-dispatched',
      refusal: 'request',
      detail: 'Operation not supported',
      transportCause: null,
      retryAfterMs: null,
    });
    const v2 = classifyRemoteWireError(svcUnsup);
    expect(v2.retryable).toBe(false);
    expect(v2.code).toBe('UNSUPPORTED');
    expect(v2.message).toBe('Operation not supported');

    const cliPerm = new WireClientError('permission', 'Socket mode mismatch', 'not-sent');
    const v3 = classifyRemoteWireError(cliPerm);
    expect(v3.retryable).toBe(false);
    expect(v3.message).toBe('Socket mode mismatch');

    const cliVer = new WireClientError('version', 'Protocol v2 required', 'not-sent');
    const v4 = classifyRemoteWireError(cliVer);
    expect(v4.retryable).toBe(false);
    expect(v4.message).toBe('Protocol v2 required');
  });

  test('parses channel:data chunks (single JSON and multi-line NDJSON) and applies bounded backoff on reason:completed reset by data frames', async () => {
    const m = makeMachine({ rcPrefix: 'host-a' });
    const snap1 = makeSnapshot({
      target: REMOTE_TARGET,
      generation: GEN_REMOTE,
      sequence: 1,
    });
    const snap2 = makeSnapshot({
      target: REMOTE_TARGET,
      generation: GEN_REMOTE,
      sequence: 2,
    });
    const snap3 = makeSnapshot({
      target: REMOTE_TARGET,
      generation: GEN_REMOTE,
      sequence: 3,
    });
    const cur1 = encodeControlNativeStreamCursor(REMOTE_TARGET, {
      generation: GEN_REMOTE,
      sequence: 1,
    });
    const cur2 = encodeControlNativeStreamCursor(REMOTE_TARGET, {
      generation: GEN_REMOTE,
      sequence: 2,
    });
    const cur3 = encodeControlNativeStreamCursor(REMOTE_TARGET, {
      generation: GEN_REMOTE,
      sequence: 3,
    });

    const sleepCalls: number[] = [];
    let streamIdx = 0;
    const abort = new AbortController();
    const fakeWire: Pick<WireClient, 'invokeService' | 'stream' | 'close'> = {
      invokeService: async () => {
        throw new Error('unused');
      },
      stream() {
        const idx = streamIdx++;
        return asWireFeed(
          (async function* (): AsyncGenerator<StreamItem, void, unknown> {
            if (idx === 0) {
              // Raw snapshot on channel:'data' with frame.cursor (no outer wrapper) + multi-line NDJSON on channel:'data'
              yield standIn<StreamItem>({
                kind: 'chunk',
                frame: {
                  channel: 'data',
                  encoding: 'base64' as const,
                  seq: 1,
                  cursor: cur1,
                },
                data: new TextEncoder().encode(JSON.stringify(snap1)),
              });
              yield standIn<StreamItem>({
                kind: 'chunk',
                frame: {
                  channel: 'data',
                  encoding: 'base64' as const,
                  seq: 2,
                  cursor: cur2,
                },
                data: new TextEncoder().encode(`${JSON.stringify(snap2)}\n`),
              });
              yield standIn<StreamItem>({
                kind: 'end',
                frame: { code: 0, reason: 'completed', cursor: cur2 },
              });
              return;
            }
            if (idx >= 1 && idx <= 4) {
              // Repeated clean EOF with no data -> must escalate backoff 500 -> 1000 -> 2000 -> 5000 -> 5000
              yield standIn<StreamItem>({
                kind: 'end',
                frame: { code: 0, reason: 'completed', cursor: cur2 },
              });
              return;
            }
            if (idx === 5) {
              // Yielding a data frame resets backoff back to 500ms!
              yield standIn<StreamItem>({
                kind: 'chunk',
                frame: {
                  channel: 'data',
                  encoding: 'base64' as const,
                  seq: 3,
                  cursor: cur3,
                },
                data: new TextEncoder().encode(JSON.stringify(snap3)),
              });
              yield standIn<StreamItem>({
                kind: 'end',
                frame: { code: 0, reason: 'completed', cursor: cur3 },
              });
              return;
            }
            abort.abort();
          })(),
        );
      },
      close: async () => {},
    };

    const transport = createRemoteNativeTransport({
      m,
      target: REMOTE_TARGET,
      remoteOrigin: { applicationId: 'app-x', channelId: 'attach' },
      wireClient: fakeWire,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });
    const got: number[] = [];
    for await (const s of transport.watchNative(null, abort.signal)) {
      got.push(s.sequence);
    }
    expect(got).toEqual([1, 2, 3]);
    expect(sleepCalls).toEqual([
      REMOTE_COMPLETED_BACKOFF_MS[0],
      REMOTE_COMPLETED_BACKOFF_MS[1],
      REMOTE_COMPLETED_BACKOFF_MS[2],
      REMOTE_COMPLETED_BACKOFF_MS[3],
      REMOTE_COMPLETED_BACKOFF_MS[3],
      REMOTE_COMPLETED_BACKOFF_MS[0],
    ]);
  });
});
