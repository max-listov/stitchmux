import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { ApiError } from 'stitchkit/http';
import { z } from 'zod';
import { streamRefusal } from '../src/commands/controlNativeStream.ts';
import {
  controlNativeStreamFrame,
  controlNativeStreamFrames,
} from '../src/control/schema/nativeStreamContract.ts';
import {
  controlNativeStreamFrameBytes,
  NativeStreamFrameUnrepresentable,
  readControlNativeStreamCursor,
  STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES,
} from '../src/control/schema/nativeStreamWire.ts';
import { refusals } from '../src/control/schema/refusals.ts';

const target = {
  kind: 'managed',
  source: 'stitchmux',
  agent: 'claude',
  machine: 'host-a',
  session: 'agent-a',
  threadId: '11111111-1111-4111-8111-111111111111',
} as const;

// Text that is escaped twice over — it is JSON, inside a JSON string, inside a JSON line. This is
// what real thread content looks like when it carries code, and it is why the remote transport size cannot be
// predicted from the payload size by multiplying.
const nasty = (size: number) =>
  JSON.stringify({ code: 'const x = "a\\b"; // "quoted"', more: 'y'.repeat(size) });

const record = (sequence: number, size: number) => ({
  sequence,
  at: '2026-09-02T09:00:00.000Z',
  kind: 'assistant' as const,
  operation: 'append' as const,
  turnId: 't1',
  itemId: `i${sequence}`,
  revision: 1,
  offsetBytes: 0,
  prefixKnown: true,
  text: nasty(size),
  totalBytes: size,
  omittedBytes: 0,
  complete: true,
  status: null,
  tool: null,
});

const snapshot = (records: number, size: number, omittedRecords = 0) => ({
  protocol: 1 as const,
  target,
  registrationGeneration: null,
  nativeId: 'n1',
  generation: '22222222-2222-4222-8222-222222222222',
  sequence: 900,
  omittedRecords,
  omittedPending: 0,
  status: 'live' as const,
  records: Array.from({ length: records }, (_, i) => record(i + 1, size)),
  baseline: Array.from({ length: 8 }, (_, i) => record(10_000 + i, size)),
  reset: null,
  observedAt: '2026-09-02T09:00:00.000Z',
  expiresAt: '2026-09-02T09:00:10.000Z',
  pending: [],
  selection: null,
  nativeSelection: null,
});

const rawLineBytes = (value: unknown) =>
  controlNativeStreamFrameBytes({
    channel: 'data',
    data: JSON.stringify(value),
    cursor: `ccn_${'A'.repeat(400)}`,
  });

test('the frame budget is measured on the line a consumer reads, not on the payload', () => {
  // The two quantities the one number was asked to answer. `data` is itself JSON, so serializing
  // the frame escapes it a second time — the line is always larger, and by how much depends on what
  // the text contains.
  const value = snapshot(20, 100);
  const payload = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  expect(rawLineBytes(value)).toBeGreaterThan(payload);
});

test('an ordinary snapshot passes through whole', () => {
  const value = snapshot(4, 60);
  expect(rawLineBytes(value)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  );
  const frame = controlNativeStreamFrame(value);
  const sent = z
    .looseObject({ records: z.array(z.unknown()), omittedRecords: z.number() })
    .parse(JSON.parse(frame.data));
  expect(sent.records).toHaveLength(4);
  // Nothing was shed, so nothing is counted as shed. A shed count invented for a shed that did not
  // happen is the same lie as any other invented number.
  expect(sent.omittedRecords).toBe(0);
});

test('a snapshot too large for the line is shed until it fits, and says how much', () => {
  const value = snapshot(512, 300, 7);
  // The fixture has to actually reach the condition: a probe that never crosses the budget would
  // report success without exercising anything. This threw during development, twice.
  expect(rawLineBytes(value)).toBeGreaterThan(STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES);

  const frame = controlNativeStreamFrame(value);
  expect(controlNativeStreamFrameBytes(frame)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  );

  const sent = z
    .looseObject({
      records: z.array(z.looseObject({ sequence: z.number() })),
      omittedRecords: z.number(),
    })
    .parse(JSON.parse(frame.data));
  expect(sent.records.length).toBeGreaterThan(0);
  expect(sent.records.length).toBeLessThan(512);
  // Exactly what was dropped, added to what the snapshot already carried.
  expect(sent.omittedRecords).toBe(7 + (512 - sent.records.length));
  // The NEWEST survive: an observation cache that shed its latest entries would be reporting the
  // past as the present.
  expect(sent.records[sent.records.length - 1]?.sequence).toBe(512);
  expect(sent.records[0]?.sequence).toBe(512 - sent.records.length + 1);
});

test('shedding is found by halving, not by dropping one at a time', () => {
  // Not a preference. Dropping singly re-serializes the whole snapshot each step and cost 4.5
  // seconds on a two-megabyte frame — on a path that emits frames continuously. This bound is
  // generous enough not to fail on a loaded machine and far below what the linear form took.
  const value = snapshot(512, 300);
  const started = performance.now();
  controlNativeStreamFrame(value);
  expect(performance.now() - started).toBeLessThan(1_500);
});

test("the budget comes from the remote transport under it, not from this project's own constant", () => {
  // Read from the transport's source rather than inferred: it buffers the producer's NDJSON at
  // `maxChunkBytes * 2` and separately refuses a framed chunk whose `data` exceeds `maxChunkBytes`.
  // That knob's schema maximum and its default are both 32 KiB, so no deployment carries more.
  expect(STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES).toBe(32 * 1024);
  expect(STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES).toBe(
    2 * STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );

  // The earlier value was this project's own 513 KiB — eight times what the remote transport carries — and a
  // frame sized against it satisfied the contract and died on the remote transport. This pins the relationship
  // so the number cannot drift back to one nobody on the remote transport enforces.
  expect(STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES).toBeLessThan(512 * 1024);
});

test('both ceilings are enforced, because the transport applies both', () => {
  const value = snapshot(512, 300);
  const frame = controlNativeStreamFrame(value);
  // The line, which is what the parser buffers.
  expect(controlNativeStreamFrameBytes(frame)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  );
  // And the payload, which the chunk check measures separately. A frame can clear one alone, so
  // clearing one is not evidence about the other.
  expect(new TextEncoder().encode(frame.data).byteLength).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );
});

// A pending request is bounded but not small: four questions of thirty-two options each is a legal
// approval prompt, and one of them is larger on its own than the whole frame is allowed to be.
const question = {
  id: 'q1',
  header: 'h'.repeat(256),
  question: 'q'.repeat(2_048),
  isOther: false,
  isSecret: false,
  options: Array.from({ length: 32 }, () => ({
    label: 'L'.repeat(256),
    description: 'D'.repeat(1_024),
  })),
};

const pendingRequest = (index: number, questions: number) => ({
  requestId: `r${index}`,
  kind: 'approval' as const,
  approvalKind: 'command' as const,
  turnId: 't1',
  itemId: `i${index}`,
  reason: 'x'.repeat(2_048),
  scope: null,
  decisions: ['accept', 'decline'] as const,
  questions: Array.from({ length: questions }, () => question),
  requestedAt: '2026-09-02T09:00:00.000Z',
});

test('pending requests too large for the line are shed, and the frame says how many', () => {
  const value = {
    ...snapshot(0, 0),
    records: [],
    baseline: [],
    pending: Array.from({ length: 16 }, (_, i) => pendingRequest(i, 4)),
  };
  // The fixture has to actually reach the condition, and before this shed existed it did not merely
  // exceed the budget — it exceeded it forty-fold, from data the schema calls legal.
  expect(rawLineBytes(value)).toBeGreaterThan(STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES);

  const frame = controlNativeStreamFrame(value);
  expect(controlNativeStreamFrameBytes(frame)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  );
  const sent = z
    .looseObject({ pending: z.array(z.unknown()), omittedPending: z.number() })
    .parse(JSON.parse(frame.data));
  // Every request had to go — one alone is over the budget — and the count says so. An empty
  // `pending` with no count would read as "the session is asking nothing" while it sits blocked.
  expect(sent.pending).toHaveLength(0);
  expect(sent.omittedPending).toBe(16);
});

test('content comes back once the pending list that displaced it has been shed', () => {
  const value = {
    ...snapshot(6, 60),
    pending: Array.from({ length: 16 }, (_, i) => pendingRequest(i, 4)),
  };
  const frame = controlNativeStreamFrame(value);
  const sent = z
    .looseObject({ records: z.array(z.unknown()), omittedPending: z.number() })
    .parse(JSON.parse(frame.data));
  // The records fit easily; they were only shed because the search ran against a pending list that
  // no frame could carry. Searching once and stopping would leave them shed for a reason that no
  // longer applies — an empty conversation beside a shed count, with room to spare.
  expect(sent.omittedPending).toBe(16);
  expect(sent.records).toHaveLength(6);
});

test('a small pending request survives while the content around it is shed', () => {
  const value = {
    ...snapshot(512, 300),
    pending: [pendingRequest(0, 0)],
  };
  const frame = controlNativeStreamFrame(value);
  const sent = z
    .looseObject({
      records: z.array(z.unknown()),
      pending: z.array(z.unknown()),
      omittedPending: z.number(),
    })
    .parse(JSON.parse(frame.data));
  // Pending is shed last, because it is the only part of the frame a human can act on.
  expect(sent.pending).toHaveLength(1);
  expect(sent.omittedPending).toBe(0);
  expect(sent.records.length).toBeGreaterThan(0);
});

test('a frame with nothing left to shed is refused, not emitted', () => {
  // What is over budget here is identity, which no shed can touch: the peer's session name carries
  // no length bound in its schema, so this snapshot is legal and has no smaller honest form.
  const value = {
    ...snapshot(4, 60),
    target: { ...target, session: `a${'b'.repeat(70_000)}` },
  };
  expect(() => controlNativeStreamFrame(value)).toThrow(NativeStreamFrameUnrepresentable);
});

test('a refusal says whether repeating it can help', () => {
  // The two failures want opposite answers from a consumer. A stream that could not be opened is
  // worth another attempt; a frame the remote transport cannot carry is not — the reconnect fetches the same
  // line and dies on it again. That loop showed a live conversation as merely queued for
  // twenty-two hours, and nothing in the failure said which of the two it was.
  expect(streamRefusal(new NativeStreamFrameUnrepresentable(1))).toEqual({
    error: 'FRAME_UNREPRESENTABLE',
    retryable: false,
  });
  expect(streamRefusal(new Error('Native stream input exceeds its byte budget'))).toEqual(
    {
      error: 'INPUT_TOO_LARGE',
      retryable: false,
    },
  );
  expect(streamRefusal(refusals.errors.SESSION_SLEEPING())).toEqual({
    error: 'SESSION_SLEEPING',
    retryable: false,
  });
  expect(
    streamRefusal(new ApiError('IDENTITY_MISMATCH', { status: 409, retryable: false })),
  ).toEqual({
    error: 'IDENTITY_MISMATCH',
    retryable: false,
  });
  expect(streamRefusal(refusals.errors.UNAVAILABLE())).toEqual({
    error: 'UNAVAILABLE',
    retryable: true,
  });
  expect(streamRefusal(new Error('connect ENOENT'))).toEqual({
    error: 'STREAM_UNAVAILABLE',
    retryable: true,
  });
});

test('the producer prints that refusal on stderr and exits non-zero', async () => {
  // Through the real process, because the classification is only worth anything if it reaches the
  // consumer: the shape above is what a transport reads back from a producer that gave up.
  const child = Bun.spawn(['bun', 'src/cli.ts', 'control-native-stream'], {
    cwd: resolve('.'),
    stdin: new TextEncoder().encode(
      'a'.repeat(STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES + 1),
    ),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [err, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code).toBe(1);
  expect(JSON.parse(err)).toEqual({ error: 'INPUT_TOO_LARGE', retryable: false });
});

test('many small append records for one assistant item coalesce instead of dropping the start under reset null', () => {
  // Reproduces the reconnect catch-up incident: 141 small append deltas (~14.5 KiB UTF-8 total,
  // > 32 KiB in JSON because of per-record envelope overhead) for a single assistant message.
  const chunks = Array.from(
    { length: 141 },
    (_, i) => `chunk-${String(i).padStart(3, '0')}: ${'éééée '.repeat(8)}\n`,
  );
  let offset = 0;
  const appendRecords = chunks.map((chunk, i) => {
    const start = offset;
    offset += Buffer.byteLength(chunk, 'utf8');
    return {
      sequence: 92 + i,
      at: '2026-11-29T10:55:00.000Z',
      kind: 'assistant' as const,
      operation: 'append' as const,
      turnId: 'turn-1',
      itemId: 'message:9',
      revision: 1,
      offsetBytes: start,
      prefixKnown: true,
      text: chunk,
      totalBytes: offset,
      omittedBytes: 0,
      complete: i === chunks.length - 1,
      status: null,
      tool: null,
    };
  });
  const fullText = chunks.join('');
  const fullBytes = Buffer.byteLength(fullText, 'utf8');
  expect(fullBytes).toBeLessThan(16 * 1024);

  const value = {
    ...snapshot(0, 0),
    sequence: 92 + chunks.length - 1,
    records: appendRecords,
    baseline: [],
    reset: null,
  };
  expect(new TextEncoder().encode(JSON.stringify(value)).byteLength).toBeGreaterThan(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );

  const frame = controlNativeStreamFrame(value);
  expect(controlNativeStreamFrameBytes(frame)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  );
  expect(new TextEncoder().encode(frame.data).byteLength).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );

  const sent = z
    .looseObject({
      reset: z.string().nullable(),
      omittedRecords: z.number(),
      records: z.array(
        z.looseObject({
          itemId: z.string(),
          offsetBytes: z.number(),
          omittedBytes: z.number(),
          prefixKnown: z.boolean(),
          text: z.string().nullable(),
          totalBytes: z.number(),
          complete: z.boolean(),
          sequence: z.number(),
        }),
      ),
      baseline: z.array(
        z.looseObject({
          itemId: z.string(),
          offsetBytes: z.number(),
          omittedBytes: z.number(),
          prefixKnown: z.boolean(),
          text: z.string().nullable(),
          totalBytes: z.number(),
          complete: z.boolean(),
          sequence: z.number(),
        }),
      ),
    })
    .parse(JSON.parse(frame.data));
  const delivered = sent.reset === null ? sent.records : sent.baseline;
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({
    itemId: 'message:9',
    offsetBytes: 0,
    omittedBytes: 0,
    prefixKnown: true,
    text: fullText,
    totalBytes: fullBytes,
    complete: true,
    sequence: 92 + chunks.length - 1,
  });
  expect(sent.omittedRecords).toBe(0);
});

test('mid-message reconnect preserves the starting byte offset when coalescing append deltas', () => {
  const initialOffset = 1_024;
  const chunks = Array.from(
    { length: 120 },
    (_, i) => `seg-${String(i).padStart(3, '0')}:${'x'.repeat(80)}\n`,
  );
  let offset = initialOffset;
  const appendRecords = chunks.map((chunk, i) => {
    const start = offset;
    offset += Buffer.byteLength(chunk, 'utf8');
    return {
      sequence: 200 + i,
      at: '2026-11-29T10:55:00.000Z',
      kind: 'assistant' as const,
      operation: 'append' as const,
      turnId: 'turn-1',
      itemId: 'message:9',
      revision: 1,
      offsetBytes: start,
      prefixKnown: true,
      text: chunk,
      totalBytes: offset,
      omittedBytes: 0,
      complete: i === chunks.length - 1,
      status: null,
      tool: null,
    };
  });
  const value = {
    ...snapshot(0, 0),
    sequence: 200 + chunks.length - 1,
    records: appendRecords,
    baseline: [],
    reset: null,
  };
  expect(new TextEncoder().encode(JSON.stringify(value)).byteLength).toBeGreaterThan(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );
  const frame = controlNativeStreamFrame(value);
  const sent = z
    .looseObject({
      reset: z.string().nullable(),
      omittedRecords: z.number(),
      records: z.array(
        z.looseObject({
          operation: z.string(),
          offsetBytes: z.number(),
          omittedBytes: z.number(),
          prefixKnown: z.boolean(),
          text: z.string().nullable(),
          totalBytes: z.number(),
          complete: z.boolean(),
        }),
      ),
    })
    .parse(JSON.parse(frame.data));
  expect(sent.reset).toBeNull();
  expect(sent.omittedRecords).toBe(0);
  expect(sent.records).toHaveLength(1);
  expect(sent.records[0]).toMatchObject({
    operation: 'append',
    offsetBytes: initialOffset,
    omittedBytes: 0,
    prefixKnown: true,
    text: chunks.join(''),
    totalBytes: offset,
    complete: true,
  });
});

test('controlNativeStreamFrames paginates >32 KiB coalesced messages without skipping sequences or losing prefix', () => {
  // 50 KiB single assistant message (> 32 KiB chunk limit, <= 64 KiB CONTENT_ITEM_BYTES).
  const chunks = Array.from(
    { length: 160 },
    (_, i) => `line-${String(i).padStart(3, '0')}: ${'abcdefghij'.repeat(30)}\n`,
  );
  let offset = 0;
  const appendRecords = chunks.map((chunk, i) => {
    const start = offset;
    offset += Buffer.byteLength(chunk, 'utf8');
    return {
      sequence: 100 + i,
      at: '2026-11-29T10:55:00.000Z',
      kind: 'assistant' as const,
      operation: 'append' as const,
      turnId: 'turn-1',
      itemId: 'message:big',
      revision: 1,
      offsetBytes: start,
      prefixKnown: true,
      text: chunk,
      totalBytes: offset,
      omittedBytes: 0,
      complete: i === chunks.length - 1,
      status: null,
      tool: null,
    };
  });
  const fullText = chunks.join('');
  expect(Buffer.byteLength(fullText, 'utf8')).toBeGreaterThan(45 * 1024);

  const value = {
    ...snapshot(0, 0),
    sequence: 100 + chunks.length - 1,
    records: appendRecords,
    baseline: [],
    reset: null,
  };
  const frames = controlNativeStreamFrames(value);
  expect(frames.length).toBeGreaterThanOrEqual(2);

  // Replay pages through a consumer reducer matching byte-offset append materialization.
  let assembledText = '';
  let assembledBytes = 0;
  let lastSequence = -1;
  let finalComplete = false;
  for (const frame of frames) {
    expect(controlNativeStreamFrameBytes(frame)).toBeLessThanOrEqual(
      STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
    );
    expect(new TextEncoder().encode(frame.data).byteLength).toBeLessThanOrEqual(
      STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
    );
    const parsed = z
      .looseObject({
        generation: z.string(),
        sequence: z.number(),
        reset: z.string().nullable(),
        omittedRecords: z.number(),
        records: z.array(
          z.looseObject({
            operation: z.string(),
            offsetBytes: z.number(),
            omittedBytes: z.number(),
            prefixKnown: z.boolean(),
            text: z.string().nullable(),
            complete: z.boolean(),
          }),
        ),
      })
      .parse(JSON.parse(frame.data));
    const decodedCursor = readControlNativeStreamCursor(frame.cursor, target);
    expect(decodedCursor).toEqual({
      generation: parsed.generation,
      sequence: parsed.sequence,
    });
    expect(parsed.sequence).toBeGreaterThan(lastSequence);
    lastSequence = parsed.sequence;
    expect(parsed.reset).toBeNull();
    expect(parsed.omittedRecords).toBe(0);
    expect(parsed.records).toHaveLength(1);
    const rec = parsed.records[0];
    if (rec === undefined) throw new Error('expected compacted page record');
    expect(rec.offsetBytes).toBe(assembledBytes);
    expect(rec.omittedBytes).toBe(0);
    expect(rec.prefixKnown).toBe(true);
    assembledText += rec.text ?? '';
    assembledBytes = Buffer.byteLength(assembledText, 'utf8');
    finalComplete = rec.complete;
  }
  expect(lastSequence).toBe(value.sequence);
  expect(assembledText).toBe(fullText);
  expect(finalComplete).toBe(true);
});

test('controlNativeStreamFrames paginates multi-item baseline across initial + gap frames without dropping items', () => {
  const baselineItems = Array.from({ length: 6 }, (_, i) => ({
    sequence: 10 * (i + 1),
    at: '2026-11-29T10:55:00.000Z',
    kind: 'assistant' as const,
    operation: 'replace' as const,
    turnId: 'turn-1',
    itemId: `message:${i}`,
    revision: 1,
    offsetBytes: 0,
    prefixKnown: true,
    text: `item-${i}-${'z'.repeat(8_000)}`,
    totalBytes: 8_007,
    omittedBytes: 0,
    complete: true,
    status: null,
    tool: null,
  }));
  const value = {
    ...snapshot(0, 0),
    sequence: 60,
    records: [],
    baseline: baselineItems,
    reset: 'initial' as const,
  };
  expect(new TextEncoder().encode(JSON.stringify(value)).byteLength).toBeGreaterThan(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );
  const frames = controlNativeStreamFrames(value);
  expect(frames.length).toBeGreaterThanOrEqual(2);
  const receivedIds: string[] = [];
  frames.forEach((frame, index) => {
    const parsed = z
      .looseObject({
        reset: z.string().nullable(),
        baseline: z.array(
          z.looseObject({
            itemId: z.string(),
            offsetBytes: z.number(),
            omittedBytes: z.number(),
          }),
        ),
      })
      .parse(JSON.parse(frame.data));
    expect(parsed.reset).toBe(index === 0 ? 'initial' : 'gap');
    for (const item of parsed.baseline) {
      expect(item.offsetBytes).toBe(0);
      expect(item.omittedBytes).toBe(0);
      receivedIds.push(item.itemId);
    }
  });
  expect(receivedIds).toEqual(baselineItems.map((item) => item.itemId));
});
