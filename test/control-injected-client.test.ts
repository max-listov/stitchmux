import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import vm from 'node:vm';
import { ApiError, StreamLineLimitError, StreamTruncatedLineError } from 'stitchkit';
import { contractFingerprint } from 'stitchkit/contract';
import {
  APP_GRANT_HEADER,
  type ControlFailureClassification,
  type ControlNativeSnapshot,
  type ControlSnapshot,
  type ControlUnaryClient,
  classifyControlFailure,
  controlContract,
  controlEventsContract,
  controlHostContract,
  createInjectedControlClient,
  createUnaryControlClient,
  defaultMonotonicNow,
  EXTERNAL_CLOCK_MAX_AGE_MS,
  type ExternalStatusSnapshot,
  externalClockNow,
  isNonRetryableControlFailure,
  type MessageOperationRead,
  type MessageOperationResult,
  NON_RETRYABLE_CONTROL_CODES,
  projectValidUntil,
  reconcileUnknownDelivery,
  sampleExternalClock,
  type UnknownDeliveryOutcome,
} from '../src/client.ts';

const ROOT = join(import.meta.dir, '..');
const THREAD_ID = '11111111-1111-4111-8111-111111111111';
const GENERATION_1 = '22222222-2222-4222-8222-222222222222';
const GENERATION_2 = '33333333-3333-4333-8333-333333333333';
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';
const REG_GEN = '55555555-5555-4555-8555-555555555555';

const TARGET = {
  kind: 'managed' as const,
  source: 'stitchmux' as const,
  machine: 'host-a',
  agent: 'codex' as const,
  session: 'agent-a',
  threadId: THREAD_ID,
};

function makeControlSnapshot(sequence: number): ControlSnapshot {
  return {
    protocol: 1,
    version: '1.0.0',
    machine: 'host-a',
    generation: GENERATION_1,
    sequence,
    status: 'live',
    reason: null,
    observedAt: '2026-11-28T10:00:00.000Z',
    expiresAt: '2026-11-28T10:00:05.000Z',
    omitted: 0,
    sessions: [],
  };
}

function makeNativeSnapshot(
  sequence: number,
  options: {
    generation?: string;
    reset?: ControlNativeSnapshot['reset'];
    text?: string;
  } = {},
): ControlNativeSnapshot {
  const generation = options.generation ?? GENERATION_1;
  const reset = options.reset ?? null;
  const record = {
    sequence,
    at: '2026-11-28T10:00:00.000Z',
    kind: 'assistant' as const,
    operation: 'replace' as const,
    turnId: 'turn-1',
    itemId: `item-${sequence}`,
    revision: 1,
    offsetBytes: 0,
    prefixKnown: true,
    text: options.text ?? `chunk-${sequence}`,
    totalBytes: (options.text ?? `chunk-${sequence}`).length,
    omittedBytes: 0,
    complete: true,
    status: null,
    tool: null,
  };
  return {
    protocol: 1,
    target: TARGET,
    registrationGeneration: REG_GEN,
    nativeId: 'native-thread-1',
    generation,
    sequence,
    omittedRecords: 0,
    status: 'live',
    reset,
    records: reset === null ? [record] : [],
    baseline: reset === null ? [] : [record],
    observedAt: '2026-11-28T10:00:00.000Z',
    expiresAt: '2026-11-28T10:00:05.000Z',
    pending: [],
    omittedPending: 0,
    selection: null,
    nativeSelection: null,
  };
}

function makeExternalSnapshot(sequence: number): ExternalStatusSnapshot {
  return {
    protocol: 1,
    version: '1.0.0',
    machine: 'host-a',
    generation: GENERATION_1,
    sequence,
    source: 'codex-app-server',
    status: 'live',
    reason: null,
    observedAt: '2026-11-28T10:00:00.000Z',
    expiresAt: '2026-11-28T10:00:05.000Z',
    truncated: false,
    omitted: 0,
    sessions: [],
  };
}

function ndjsonResponse(lines: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${line}\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

function makeMessageOpInput(): MessageOperationRead {
  return {
    target: TARGET,
    registrationGeneration: REG_GEN,
    messageId: MESSAGE_ID,
  };
}

function makeMessageOpResult(
  outcome: MessageOperationResult['outcome'],
  state?: NonNullable<MessageOperationResult['evidence']>['state'],
  turnId: string | null = 'turn-42',
): MessageOperationResult {
  if (outcome !== 'available' || state === undefined) {
    return {
      ...makeMessageOpInput(),
      outcome,
      evidence: null,
    };
  }
  const terminal = state === 'completed' || state === 'interrupted' || state === 'failed';
  const hasTurn = state !== 'queued' && state !== 'uncertain';
  return {
    ...makeMessageOpInput(),
    outcome: 'available',
    evidence: {
      state,
      nativeSession: { runtime: 'codex', id: 'native-1' },
      turnId: hasTurn ? turnId : null,
      continuations: [],
      pendingApprovals: [],
      observedAt: '2026-11-28T10:00:00.000Z',
      expiresAt: terminal ? '2026-12-05T10:00:00.000Z' : null,
      hold: null,
    },
  };
}

describe('createInjectedControlClient & createUnaryControlClient', () => {
  test('streams watch, watchNative (cursor + reset + AbortSignal), and watchExternal over injected fetch', async () => {
    const requests: Array<{ path: string; body: unknown; headers: Headers }> = [];
    let abortedOnTransport = false;

    const client = createInjectedControlClient(
      async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        requests.push({ path: url.pathname, body, headers });

        if (url.pathname === '/control-events') {
          return ndjsonResponse([
            JSON.stringify({ type: 'data', data: makeControlSnapshot(1) }),
            '',
            JSON.stringify({ type: 'data', data: makeControlSnapshot(2) }),
            JSON.stringify({ type: 'end' }),
          ]);
        }

        if (url.pathname === '/control-events/external') {
          return ndjsonResponse([
            JSON.stringify({ type: 'data', data: makeExternalSnapshot(7) }),
            JSON.stringify({ type: 'end' }),
          ]);
        }

        if (url.pathname === '/control-events/native') {
          const cursor = (body as { cursor?: { sequence?: number } | null })?.cursor ?? null;
          if (cursor?.sequence === 5) {
            // Open-ended stream that stays alive until caller aborts.
            const encoder = new TextEncoder();
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    `${JSON.stringify({
                      type: 'data',
                      data: makeNativeSnapshot(6, {
                        generation: GENERATION_2,
                        reset: 'generation',
                      }),
                    })}\n`,
                  ),
                );
                init?.signal?.addEventListener(
                  'abort',
                  () => {
                    abortedOnTransport = true;
                    controller.error(new DOMException('Aborted', 'AbortError'));
                  },
                  { once: true },
                );
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'content-type': 'application/x-ndjson' },
            });
          }
          return ndjsonResponse([
            JSON.stringify({ type: 'data', data: makeNativeSnapshot(1, { reset: 'initial' }) }),
            JSON.stringify({ type: 'data', data: makeNativeSnapshot(2, { reset: null }) }),
            JSON.stringify({ type: 'end' }),
          ]);
        }

        return new Response('not found', { status: 404 });
      },
      { grantToken: 'grant-stream-token' },
    );

    const snapshots: number[] = [];
    for await (const frame of await client.watch()) {
      snapshots.push(frame.sequence);
    }
    expect(snapshots).toEqual([1, 2]);

    const externalFrames: number[] = [];
    for await (const frame of await client.watchExternal()) {
      externalFrames.push(frame.sequence);
    }
    expect(externalFrames).toEqual([7]);

    const nativeFrames: Array<{ seq: number; reset: ControlNativeSnapshot['reset'] }> = [];
    for await (const frame of await client.watchNative({ target: TARGET, cursor: null })) {
      nativeFrames.push({ seq: frame.sequence, reset: frame.reset });
    }
    expect(nativeFrames).toEqual([
      { seq: 1, reset: 'initial' },
      { seq: 2, reset: null },
    ]);

    // Cursor resumption + reset frame + AbortSignal cancellation.
    const abort = new AbortController();
    const resumed = await client.watchNative.withOptions(
      { target: TARGET, cursor: { generation: GENERATION_1, sequence: 5 } },
      { signal: abort.signal },
    );
    const first = await resumed.next();
    expect(first.done).toBe(false);
    expect(first.value?.generation).toBe(GENERATION_2);
    expect(first.value?.reset).toBe('generation');

    const pendingNext = resumed.next().then(
      () => 'value',
      () => 'aborted',
    );
    abort.abort();
    expect(await pendingNext).toBe('aborted');
    expect(abortedOnTransport).toBe(true);
    await resumed.return?.();

    expect(requests.length).toBe(4);
    expect(requests[3]?.body).toEqual({
      target: TARGET,
      cursor: { generation: GENERATION_1, sequence: 5 },
    });
    for (const req of requests) {
      expect(req.headers.get(APP_GRANT_HEADER)).toBe('grant-stream-token');
    }
  });

  test('injects grantToken and caller headers without mutation on unary, host, stream, and identity()', async () => {
    const seen: Array<{ path: string; grant: string | null; custom: string | null }> = [];
    const callerHeaders = new Headers({ 'x-caller-trace': 'trace-1' });
    const expectedServerIdentity = contractFingerprint([
      controlContract,
      controlEventsContract,
      controlHostContract,
    ]);

    const client = createInjectedControlClient(
      async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        seen.push({
          path: url.pathname,
          grant: headers.get(APP_GRANT_HEADER),
          custom: headers.get('x-caller-trace'),
        });

        if (url.pathname === '/control/directories') {
          return Response.json({ path: '/srv', parent: null, entries: [], nextCursor: null });
        }
        if (url.pathname === '/control-host/grants/list') {
          return Response.json({ grants: [] });
        }
        if (url.pathname === '/control-events') {
          return ndjsonResponse([
            JSON.stringify({ type: 'data', data: makeControlSnapshot(10) }),
            JSON.stringify({ type: 'end' }),
          ]);
        }
        if (url.pathname === '/contract-identity') {
          return Response.json(expectedServerIdentity);
        }
        return new Response('unexpected', { status: 404 });
      },
      {
        baseUrl: 'https://relay.example.test',
        grantToken: 'grant-secret-42',
        headers: async () => callerHeaders,
      },
    );

    const dir = await client['directory.list']({ path: '/srv' });
    expect(dir.path).toBe('/srv');

    const grants = await client['grant.list']({});
    expect(grants.grants).toEqual([]);

    const frames: ControlSnapshot[] = [];
    for await (const frame of await client.watch()) frames.push(frame);
    expect(frames).toHaveLength(1);

    const identity = await client.identity();
    expect(identity.server?.fingerprint).toBe(expectedServerIdentity.fingerprint);
    expect(identity.client.fingerprint).toBe(expectedServerIdentity.fingerprint);

    expect(seen).toEqual([
      { path: '/control/directories', grant: 'grant-secret-42', custom: 'trace-1' },
      { path: '/control-host/grants/list', grant: 'grant-secret-42', custom: 'trace-1' },
      { path: '/control-events', grant: 'grant-secret-42', custom: 'trace-1' },
      { path: '/contract-identity', grant: 'grant-secret-42', custom: 'trace-1' },
    ]);
    // Caller-supplied Headers instance must not be mutated with grant header.
    expect(callerHeaders.has(APP_GRANT_HEADER)).toBe(false);
  });

  test('identity() handles 404 legacy servers and respects AbortSignal', async () => {
    let fetchCalls = 0;
    const legacyClient = createInjectedControlClient(async () => {
      fetchCalls += 1;
      return new Response('not found', { status: 404 });
    });

    const identity = await legacyClient.identity();
    expect(identity.server).toBeUndefined();
    expect(identity.client.fingerprint.length).toBeGreaterThan(0);
    expect(fetchCalls).toBe(1);

    // Already-aborted signal short-circuits before calling fetch.
    const preAborted = new AbortController();
    preAborted.abort('cancelled-before-start');
    await expect(legacyClient.identity(preAborted.signal)).rejects.toMatchObject({
      code: 'REQUEST_ABORTED',
    });
    expect(fetchCalls).toBe(1);

    // Mid-flight abort cancels the underlying request signal and rejects with REQUEST_ABORTED.
    let signalAborted = false;
    const slowClient = createInjectedControlClient(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              signalAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    const inFlight = new AbortController();
    const pending = slowClient.identity(inFlight.signal);
    inFlight.abort();
    await expect(pending).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(signalAborted).toBe(true);
  });

  test('validates stream items strictly and surfaces contract error frames as non-retryable ApiError', async () => {
    const badItemClient = createInjectedControlClient(async () =>
      ndjsonResponse([JSON.stringify({ type: 'data', data: { invalid: true } })]),
    );
    const badStream = await badItemClient.watch();
    let caughtInvalid: unknown;
    try {
      for await (const _ of badStream) {
        // unreachable
      }
    } catch (error) {
      caughtInvalid = error;
    }
    expect(ApiError.is(caughtInvalid)).toBe(true);
    expect((caughtInvalid as ApiError).code).toBe('RESPONSE_CONTRACT_MISMATCH');
    expect((caughtInvalid as ApiError).retryable).toBe(false);
    expect(isNonRetryableControlFailure(caughtInvalid)).toBe(true);

    const errorFrameClient = createInjectedControlClient(async () =>
      ndjsonResponse([
        JSON.stringify({
          type: 'error',
          error: {
            code: 'IDENTITY_MISMATCH',
            message: 'The exact managed session is unavailable',
            retryable: false,
          },
        }),
      ]),
    );
    const errorStream = await errorFrameClient.watchNative({ target: TARGET, cursor: null });
    let caughtRefusal: unknown;
    try {
      for await (const _ of errorStream) {
        // unreachable
      }
    } catch (error) {
      caughtRefusal = error;
    }
    expect(ApiError.is(caughtRefusal)).toBe(true);
    expect((caughtRefusal as ApiError).code).toBe('IDENTITY_MISMATCH');
    expect(isNonRetryableControlFailure(caughtRefusal)).toBe(true);
  });

  test('ControlUnaryClient stays unary-only and backwards-compatible numeric timeout has zero retries', async () => {
    let calls = 0;
    const unary: ControlUnaryClient = createUnaryControlClient(async () => {
      calls += 1;
      throw new Error('wire uncertainty');
    }, 5_000);

    // Unary client does not expose stream or host methods at runtime.
    expect('watch' in unary).toBe(false);
    expect('grant.list' in unary).toBe(false);
    expect('identity' in unary).toBe(false);

    await expect(unary['directory.list']({})).rejects.toThrow('wire uncertainty');
    expect(calls).toBe(1);

    // Full injected client satisfies ControlUnaryClient as a supertype.
    const full = createInjectedControlClient(async () => new Response('{}'), 5_000);
    const asUnary: ControlUnaryClient = full;
    expect(typeof asUnary['message.operation']).toBe('function');
  });
});

describe('classifyControlFailure & isNonRetryableControlFailure', () => {
  test('classifies deterministic HTTP ApiErrors and refusal codes as non-retryable', () => {
    for (const code of [
      'UNAUTHORIZED',
      'FORBIDDEN',
      'IDENTITY_MISMATCH',
      'NOT_FOUND',
      'UNSUPPORTED',
      'INVALID_INPUT',
      'INVALID_WORKSPACE',
      'PERMISSION_DENIED',
      'RESPONSE_CONTRACT_MISMATCH',
      'STREAM_ITEM_INVALID',
      'STREAM_PROTOCOL_ERROR',
    ] as const) {
      expect(NON_RETRYABLE_CONTROL_CODES.has(code)).toBe(true);
      const err = new ApiError(code, {
        status: code.startsWith('STREAM_') || code === 'RESPONSE_CONTRACT_MISMATCH' ? 0 : 400,
      });
      const result: ControlFailureClassification = classifyControlFailure(err);
      expect(result.retryable).toBe(false);
      expect(result.code).toBe(code);
      expect(isNonRetryableControlFailure(err)).toBe(true);
    }

    // Proxied 502 RESPONSE_CONTRACT_MISMATCH stays non-retryable even without explicit retryable: false.
    const proxiedMismatch = new ApiError('RESPONSE_CONTRACT_MISMATCH', { status: 502 });
    expect(classifyControlFailure(proxiedMismatch)).toMatchObject({
      retryable: false,
      code: 'RESPONSE_CONTRACT_MISMATCH',
      status: 502,
      channel: 'http',
    });
    expect(isNonRetryableControlFailure(proxiedMismatch)).toBe(true);

    for (const status of [401, 403, 404, 422]) {
      const err = new ApiError('HTTP_ERROR', { status, message: `HTTP ${status}` });
      const result = classifyControlFailure(err);
      expect(result.retryable).toBe(false);
      expect(result.status).toBe(status);
      expect(result.channel).toBe('http');
      expect(isNonRetryableControlFailure(err)).toBe(true);
    }

    const lineTooLarge = new StreamLineLimitError(65_536, 70_000);
    expect(classifyControlFailure(lineTooLarge)).toMatchObject({
      retryable: false,
      code: 'FRAME_UNREPRESENTABLE',
      channel: 'stream',
    });
  });

  test('classifies CLI stream JSON frames and stderr strings accurately', () => {
    expect(
      classifyControlFailure('stitchmux: STREAM_UNAVAILABLE for session agent-a'),
    ).toMatchObject({
      retryable: false,
      code: 'STREAM_UNAVAILABLE',
      channel: 'stream',
    });
    expect(classifyControlFailure('FRAME_UNREPRESENTABLE')).toMatchObject({
      retryable: false,
      code: 'FRAME_UNREPRESENTABLE',
      channel: 'stream',
    });
    expect(
      classifyControlFailure('Error: framed producer line exceeds the bounded parser buffer'),
    ).toMatchObject({
      retryable: false,
      code: 'FRAME_UNREPRESENTABLE',
      channel: 'stream',
    });
    expect(classifyControlFailure('The exact managed session is unavailable')).toMatchObject({
      retryable: false,
      code: 'IDENTITY_MISMATCH',
      channel: 'stream',
    });
    expect(
      classifyControlFailure('{"error":"FRAME_UNREPRESENTABLE","retryable":false}'),
    ).toMatchObject({
      retryable: false,
      code: 'FRAME_UNREPRESENTABLE',
      channel: 'stream',
    });
    expect(classifyControlFailure({ error: 'STREAM_UNAVAILABLE', retryable: false })).toMatchObject(
      {
        retryable: false,
        code: 'STREAM_UNAVAILABLE',
        channel: 'stream',
      },
    );
    expect(
      classifyControlFailure('{"type":"error","error":{"code":"FORBIDDEN","retryable":false}}'),
    ).toMatchObject({
      retryable: false,
      code: 'FORBIDDEN',
      channel: 'stream',
    });

    // Sleeping session refusals (bare and prefixed) preserve code, retryable: false, and stream channel.
    expect(classifyControlFailure('{"error":"SESSION_SLEEPING","retryable":false}')).toMatchObject({
      retryable: false,
      code: 'SESSION_SLEEPING',
      channel: 'stream',
    });
    expect(classifyControlFailure('{"error":"SESSION_SLEEPING"}')).toMatchObject({
      retryable: false,
      code: 'SESSION_SLEEPING',
      channel: 'stream',
    });
    expect(
      classifyControlFailure(
        'producer exited with code 1: {"error":"SESSION_SLEEPING","retryable":false}',
      ),
    ).toMatchObject({
      retryable: false,
      code: 'SESSION_SLEEPING',
      channel: 'stream',
    });
    expect(
      classifyControlFailure(
        '[worker {id=1}] failed: {"error":"SESSION_SLEEPING","retryable":false}',
      ),
    ).toMatchObject({
      retryable: false,
      code: 'SESSION_SLEEPING',
      channel: 'stream',
    });
    expect(
      classifyControlFailure(
        'wire: {"type":"error","error":{"code":"SESSION_SLEEPING","retryable":false}}',
      ),
    ).toMatchObject({
      retryable: false,
      code: 'SESSION_SLEEPING',
      channel: 'stream',
    });

    // Structured owner policy (`retryable: true`) wins over the plain substring on that line
    // (including when prefixed), while non-refusal JSON beside a non-retryable marker or a
    // subsequent non-retryable line in the same stderr still terminates retries.
    expect(classifyControlFailure('{"error":"STREAM_UNAVAILABLE","retryable":true}')).toMatchObject(
      {
        retryable: true,
        code: 'STREAM_UNAVAILABLE',
        channel: 'stream',
      },
    );
    expect(
      classifyControlFailure('wire failed: {"error":"STREAM_UNAVAILABLE","retryable":true}'),
    ).toMatchObject({
      retryable: true,
      code: 'STREAM_UNAVAILABLE',
      channel: 'stream',
    });
    expect(
      classifyControlFailure(
        'Error: framed producer line exceeds the bounded parser buffer {"bytes":70000}',
      ),
    ).toMatchObject({
      retryable: false,
      code: 'FRAME_UNREPRESENTABLE',
      channel: 'stream',
    });
    expect(
      isNonRetryableControlFailure(
        '{"error":"STREAM_UNAVAILABLE","retryable":true}\nError: framed producer line exceeds the bounded parser buffer',
      ),
    ).toBe(true);
    expect(
      isNonRetryableControlFailure(
        'wire failed: {"error":"STREAM_UNAVAILABLE","retryable":true}\nproducer exited: {"error":"SESSION_SLEEPING","retryable":false}',
      ),
    ).toBe(true);
  });

  test('classifies transient HTTP, transport, abort, and EOF errors as retryable (negative control)', () => {
    for (const code of ['UNAVAILABLE', 'BUSY', 'TIMEOUT'] as const) {
      expect(NON_RETRYABLE_CONTROL_CODES.has(code)).toBe(false);
      const err = new ApiError(code, { status: 503 });
      expect(classifyControlFailure(err).retryable).toBe(true);
      expect(isNonRetryableControlFailure(err)).toBe(false);
    }

    for (const status of [502, 503, 504]) {
      const err = new ApiError('HTTP_ERROR', { status });
      expect(classifyControlFailure(err).retryable).toBe(true);
      expect(isNonRetryableControlFailure(err)).toBe(false);
    }

    const abortDom = new DOMException('The operation was aborted.', 'AbortError');
    expect(classifyControlFailure(abortDom)).toMatchObject({
      retryable: true,
      code: 'REQUEST_ABORTED',
      channel: 'transport',
      reason: 'aborted',
    });

    const abortApi = new ApiError('REQUEST_ABORTED', { status: 0 });
    expect(classifyControlFailure(abortApi)).toMatchObject({
      retryable: true,
      code: 'REQUEST_ABORTED',
      reason: 'aborted',
    });

    const resetErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(isNonRetryableControlFailure(resetErr)).toBe(false);
    expect(isNonRetryableControlFailure(new Error('unexpected EOF while reading body'))).toBe(
      false,
    );
    expect(isNonRetryableControlFailure(new StreamTruncatedLineError(128))).toBe(false);
  });
});

describe('clock-domain freshness helpers', () => {
  const localBase = Date.parse('2026-11-28T12:00:00.000Z');

  test('maps +5m and -5m producer clock skew accurately with conservative RTT deduction', () => {
    for (const skewMs of [300_000, -300_000, 0]) {
      const producerNow = localBase + skewMs;
      const producerExpiresAt = producerNow + 5_000;
      const sample = sampleExternalClock(
        new Date(producerNow).toISOString(),
        150,
        localBase,
        1_000,
      );

      expect(externalClockNow(sample, localBase, 1_000)).toBe(producerNow + 150);
      expect(externalClockNow(sample, localBase + 1_000, 2_000)).toBe(producerNow + 1_150);

      const validUntil = projectValidUntil(new Date(producerExpiresAt).toISOString(), sample, {
        localWallNowMs: localBase,
        localMonoNowMs: 1_000,
      });
      // Skew cancels out; full RTT (150ms) is deducted conservatively.
      expect(validUntil).toBe(localBase + 4_850);

      // 4.9s later (past the 4.85s conservative lease), deadline is already in the past.
      const laterValidUntil = projectValidUntil(producerExpiresAt, sample, {
        localWallNowMs: localBase + 4_900,
        localMonoNowMs: 5_900,
      });
      expect(laterValidUntil).toBe(localBase + 4_850);
      expect(laterValidUntil !== null && laterValidUntil <= localBase + 4_900).toBe(true);
    }
  });

  test('never marks delayed high-RTT snapshots fresh and clamps RTT to [0, 60_000]', () => {
    const producerNow = localBase + 200;
    const producerExpiresAt = producerNow + 5_000;
    const slowSample = sampleExternalClock(producerNow, 6_000, localBase, 1_000);
    const validUntil = projectValidUntil(producerExpiresAt, slowSample, {
      localWallNowMs: localBase,
      localMonoNowMs: 1_000,
    });
    expect(validUntil).toBe(localBase - 1_000);
    expect(validUntil !== null && validUntil <= localBase).toBe(true);

    const clampedHigh = sampleExternalClock(producerNow, 95_000, localBase, 1_000);
    expect(clampedHigh.roundTripMs).toBe(EXTERNAL_CLOCK_MAX_AGE_MS);
    expect(externalClockNow(clampedHigh, localBase + 1, 1_001)).toBeNull();

    const clampedLow = sampleExternalClock(producerNow, -25, localBase, 1_000);
    expect(clampedLow.roundTripMs).toBe(0);
    expect(() => sampleExternalClock('not-a-date', 10)).toThrow(RangeError);
  });

  test('guards against local wall-clock rollback, monotonic drift, stale samples, and future observedAt', () => {
    const sample = sampleExternalClock(localBase, 100, localBase, 5_000);

    // Local wall clock jumped backwards by 10s while monotonic advanced by 2s.
    expect(externalClockNow(sample, localBase - 10_000, 7_000)).toBe(localBase + 2_100);
    const validUntil = projectValidUntil(localBase + 5_000, sample, {
      localWallNowMs: localBase - 10_000,
      localMonoNowMs: 7_000,
    });
    // Remaining budget is 2.9s from the stepped local wall clock — never extended by 10s.
    expect(validUntil).toBe(localBase - 10_000 + 2_900);

    // Sample older than 60s fails closed.
    expect(externalClockNow(sample, localBase + 60_001, 65_001)).toBeNull();
    expect(
      projectValidUntil(localBase + 120_000, sample, {
        localWallNowMs: localBase + 60_001,
        localMonoNowMs: 65_001,
      }),
    ).toBeNull();

    // Future-dated producerObservedAt indicates clock skew and fails closed.
    expect(
      projectValidUntil(localBase + 5_000, sample, {
        localWallNowMs: localBase,
        localMonoNowMs: 5_000,
        producerObservedAt: localBase + 1_000,
      }),
    ).toBeNull();

    // Explicit safetyMarginMs reduces projected validity conservatively.
    expect(
      projectValidUntil(localBase + 5_000, sample, {
        localWallNowMs: localBase,
        localMonoNowMs: 5_000,
        safetyMarginMs: 250,
      }),
    ).toBe(localBase + 4_650);
  });

  test('defaultMonotonicNow falls back to Date.now() when performance is unavailable', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'performance');
    try {
      expect(Number.isFinite(defaultMonotonicNow())).toBe(true);
      Object.defineProperty(globalThis, 'performance', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const before = Date.now();
      const reading = defaultMonotonicNow();
      const after = Date.now();
      expect(reading).toBeGreaterThanOrEqual(before);
      expect(reading).toBeLessThanOrEqual(after);
    } finally {
      if (original !== undefined) {
        Object.defineProperty(globalThis, 'performance', original);
      }
    }
  });
});

describe('reconcileUnknownDelivery', () => {
  const noSleep = async () => {};

  test('resolves delivered immediately and pending -> delivered across retries', async () => {
    const deliveredClient = createUnaryControlClient(async () =>
      Response.json(makeMessageOpResult('available', 'admitted', 'turn-77')),
    );
    const immediate: UnknownDeliveryOutcome = await reconcileUnknownDelivery(
      deliveredClient,
      makeMessageOpInput(),
      { sleep: noSleep },
    );
    expect(immediate.status).toBe('delivered');
    if (immediate.status === 'delivered') {
      expect(immediate.attempts).toBe(1);
      expect(immediate.turnId).toBe('turn-77');
    }

    let step = 0;
    const transitioningClient = createUnaryControlClient(async () => {
      step += 1;
      if (step === 1) return Response.json(makeMessageOpResult('available', 'queued'));
      if (step === 2) return Response.json(makeMessageOpResult('available', 'uncertain'));
      return Response.json(makeMessageOpResult('available', 'completed', 'turn-88'));
    });
    const transitioned = await reconcileUnknownDelivery(transitioningClient, makeMessageOpInput(), {
      maxAttempts: 5,
      sleep: noSleep,
    });
    expect(transitioned.status).toBe('delivered');
    if (transitioned.status === 'delivered') {
      expect(transitioned.attempts).toBe(3);
      expect(transitioned.turnId).toBe('turn-88');
    }
  });

  test('resolves rejected on terminal failed state and pending/unknown on timeout budget', async () => {
    const rejectedClient = createUnaryControlClient(async () =>
      Response.json(makeMessageOpResult('available', 'failed', 'turn-99')),
    );
    const rejected = await reconcileUnknownDelivery(rejectedClient, makeMessageOpInput(), {
      sleep: noSleep,
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.attempts).toBe(1);

    let clock = 1_000;
    const pendingClient = createUnaryControlClient(async () =>
      Response.json(makeMessageOpResult('available', 'queued')),
    );
    const timedOutPending = await reconcileUnknownDelivery(pendingClient, makeMessageOpInput(), {
      maxAttempts: 10,
      deadlineMs: 500,
      pollIntervalMs: 250,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(timedOutPending.status).toBe('pending');
    expect(timedOutPending.attempts).toBe(2);

    const unavailableClient = createUnaryControlClient(async () =>
      Response.json(makeMessageOpResult('unavailable')),
    );
    const timedOutUnknown = await reconcileUnknownDelivery(
      unavailableClient,
      makeMessageOpInput(),
      { maxAttempts: 3, sleep: noSleep },
    );
    expect(timedOutUnknown.status).toBe('unknown');
    expect(timedOutUnknown.attempts).toBe(3);

    const expiredClient = createUnaryControlClient(async () =>
      Response.json(makeMessageOpResult('expired')),
    );
    const expired = await reconcileUnknownDelivery(expiredClient, makeMessageOpInput(), {
      maxAttempts: 5,
      sleep: noSleep,
    });
    expect(expired.status).toBe('unknown');
    expect(expired.attempts).toBe(1);
  });

  test('short-circuits immediately on non-retryable refusals and retries transient failures', async () => {
    let notFoundCalls = 0;
    const notFoundClient = createUnaryControlClient(async () => {
      notFoundCalls += 1;
      return Response.json(
        {
          error: {
            code: 'IDENTITY_MISMATCH',
            message: 'The exact managed session is unavailable',
            retryable: false,
          },
        },
        { status: 409 },
      );
    });
    const notFound = await reconcileUnknownDelivery(notFoundClient, makeMessageOpInput(), {
      maxAttempts: 5,
      sleep: noSleep,
    });
    expect(notFound.status).toBe('not-found');
    expect(notFound.attempts).toBe(1);
    expect(notFoundCalls).toBe(1);

    let forbiddenCalls = 0;
    const forbiddenClient = createUnaryControlClient(async () => {
      forbiddenCalls += 1;
      return Response.json(
        { error: { code: 'UNAUTHORIZED', message: 'Invalid grant', retryable: false } },
        { status: 401 },
      );
    });
    const failed = await reconcileUnknownDelivery(forbiddenClient, makeMessageOpInput(), {
      maxAttempts: 5,
      sleep: noSleep,
    });
    expect(failed.status).toBe('failed');
    expect(failed.attempts).toBe(1);
    expect(forbiddenCalls).toBe(1);

    // Transient 503 followed by admitted resolves delivered.
    let transientCalls = 0;
    const recoveringClient = createUnaryControlClient(async () => {
      transientCalls += 1;
      if (transientCalls === 1) {
        return Response.json(
          { error: { code: 'UNAVAILABLE', message: 'Busy', retryable: true } },
          { status: 503 },
        );
      }
      return Response.json(makeMessageOpResult('available', 'admitted', 'turn-101'));
    });
    const recovered = await reconcileUnknownDelivery(recoveringClient, makeMessageOpInput(), {
      maxAttempts: 4,
      sleep: noSleep,
    });
    expect(recovered.status).toBe('delivered');
    expect(recovered.attempts).toBe(2);

    // Pre-aborted signal returns immediately with zero calls.
    const abort = new AbortController();
    abort.abort('cancelled');
    let abortedCalls = 0;
    const abortedClient = createUnaryControlClient(async () => {
      abortedCalls += 1;
      return Response.json(makeMessageOpResult('unavailable'));
    });
    const abortedOutcome = await reconcileUnknownDelivery(abortedClient, makeMessageOpInput(), {
      signal: abort.signal,
    });
    expect(abortedOutcome.status).toBe('unknown');
    if (abortedOutcome.status === 'unknown') {
      expect(abortedOutcome.aborted).toBe(true);
    }
    expect(abortedCalls).toBe(0);
  });
});

describe('browser VM execution proof', () => {
  test('bundled @stitchmux/client runs streams, grantToken, freshness, classifier, and reconciliation in a bare browser VM', async () => {
    const built = await Bun.build({
      entrypoints: [join(ROOT, 'src/client.ts')],
      target: 'browser',
      format: 'esm',
    });
    expect(built.success).toBe(true);
    const code = await (built.outputs[0] as Bun.BuildArtifact).text();
    const exportBlock = /export\s*\{([^}]*)\};?\s*$/.exec(code);
    if (exportBlock?.index === undefined) throw new Error('the browser build has no export list');
    const names = (exportBlock[1] as string)
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => {
        const [local, exported] = name.split(/\s+as\s+/);
        return `${JSON.stringify(exported ?? local)}: ${local}`;
      });

    // Zero Node globals: no process, no Buffer, no require, no performance.
    const context = vm.createContext({
      console,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Headers,
      Request,
      Response,
      ReadableStream,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      structuredClone,
      crypto: globalThis.crypto,
    });

    vm.runInContext(
      `${code.slice(0, exportBlock?.index)}globalThis.__client = {${names.join(', ')}};`,
      context,
    );

    const mod = (context as { __client: Record<string, unknown> }).__client;
    const createClientFn = mod.createInjectedControlClient as typeof createInjectedControlClient;
    const sampleFn = mod.sampleExternalClock as typeof sampleExternalClock;
    const projectFn = mod.projectValidUntil as typeof projectValidUntil;
    const monoFn = mod.defaultMonotonicNow as typeof defaultMonotonicNow;
    const nonRetryFn = mod.isNonRetryableControlFailure as typeof isNonRetryableControlFailure;
    const reconcileFn = mod.reconcileUnknownDelivery as typeof reconcileUnknownDelivery;

    const observedGrants: Array<string | null> = [];
    const browserClient = createClientFn(
      async (input, init) => {
        const url = new URL(String(input));
        observedGrants.push(new Headers(init?.headers).get(APP_GRANT_HEADER));
        if (url.pathname === '/control-events/native') {
          return ndjsonResponse([
            JSON.stringify({ type: 'data', data: makeNativeSnapshot(3, { reset: 'initial' }) }),
            JSON.stringify({ type: 'end' }),
          ]);
        }
        if (url.pathname === '/control/message/operation') {
          return Response.json(makeMessageOpResult('available', 'admitted', 'turn-vm'));
        }
        return new Response('not found', { status: 404 });
      },
      { grantToken: 'browser-grant-1' },
    );

    const received: number[] = [];
    for await (const frame of await browserClient.watchNative({ target: TARGET, cursor: null })) {
      received.push(frame.sequence);
    }
    expect(received).toEqual([3]);
    expect(observedGrants).toEqual(['browser-grant-1']);

    const nowMs = Date.parse('2026-11-28T12:00:00.000Z');
    const mono = monoFn();
    expect(Number.isFinite(mono)).toBe(true);
    const sample = sampleFn(nowMs + 300_000, 100, nowMs, mono);
    expect(
      projectFn(nowMs + 305_000, sample, { localWallNowMs: nowMs, localMonoNowMs: mono }),
    ).toBe(nowMs + 4_900);

    expect(nonRetryFn('{"error":"FRAME_UNREPRESENTABLE","retryable":false}')).toBe(true);
    expect(nonRetryFn('{"error":"STREAM_UNAVAILABLE","retryable":true}')).toBe(false);

    const outcome = await reconcileFn(browserClient, makeMessageOpInput());
    expect(outcome.status).toBe('delivered');
  });
});
