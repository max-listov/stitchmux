import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCodexImage } from '../src/agent/codex/images.ts';
import { parseCodexTranscript } from '../src/agent/codex/transcript.ts';
import {
  indexTranscript,
  StoredIndexSchema,
  transcriptIndexPath,
} from '../src/agent/transcript/transcriptIndex.ts';
import { storedEntries } from '../src/conversation/entries.ts';
import { UsageStore } from '../src/usage/store.ts';

const record = (payload: unknown) =>
  JSON.stringify({ type: 'response_item', timestamp: '2026-09-30T00:00:00Z', payload });
const call = record({
  type: 'custom_tool_call',
  call_id: 'call-A',
  name: 'exec',
  input: 'await tools.read({ path: "example.txt" });',
});
const result = record({
  type: 'custom_tool_call_output',
  call_id: 'call-A',
  output: [{ type: 'input_text', text: 'verified output' }, { type: 'input_image' }],
});

test('custom code calls preserve raw input and fold structured output exactly once', () => {
  const messages = parseCodexTranscript([call, result], 1);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    kind: 'tool_call',
    toolName: 'exec',
    toolCallId: 'call-A',
    rawType: 'custom_tool_call',
    input: 'await tools.read({ path: "example.txt" });',
    done: true,
    resultText: 'verified output [image]',
    doneAt: '2026-09-30T00:00:00Z',
  });
});

test('custom results outside the call window remain readable and unmatched calls stay open', () => {
  expect(parseCodexTranscript([call], 12, 6000, undefined, 12)[0]).toMatchObject({
    seq: 12,
    done: false,
    resultText: null,
  });
  expect(parseCodexTranscript([result], 13, 6000, undefined, 13)[0]).toMatchObject({
    seq: 13,
    kind: 'tool_result',
    toolCallId: 'call-A',
    text: 'verified output [image]',
  });
});

test('custom errors, text limits and ordinary function calls keep independent identities', () => {
  const messages = parseCodexTranscript(
    [
      call,
      record({
        type: 'function_call',
        call_id: 'call-B',
        name: 'read',
        arguments: '{"path":"x"}',
      }),
      record({
        type: 'function_call_output',
        call_id: 'call-B',
        output: 'ordinary output',
      }),
      // The form the code-mode host really writes (from a live rollout): a status line, no `success`.
      record({
        type: 'custom_tool_call_output',
        call_id: 'call-A',
        output: [
          { type: 'input_text', text: 'Script failed\nWall time 0.7 seconds\nOutput:\n' },
        ],
      }),
    ],
    1,
    8,
  );
  expect(messages).toHaveLength(2);
  expect(messages[0]).toMatchObject({
    done: true,
    status: 'error',
    resultText: 'Script f…',
  });
  expect(messages[0]?.input).toBe('await to…');
  expect(messages[1]).toMatchObject({
    done: true,
    status: null,
    resultText: 'ordinary…',
  });
});

test('unsupported records do not invent actions, malformed custom input does not crash', () => {
  const messages = parseCodexTranscript(
    [
      record({ type: 'unrecognized', input: 'discard' }),
      record({ type: 'custom_tool_call', name: 'x', input: 7 }),
    ],
    1,
  );
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ text: 'x', done: false, toolCallId: null });
});

test('a derived index from the preceding parser is rebuilt rather than keeping incomplete tool counts', async () => {
  const root = mkdtempSync('/tmp/stitchmux-custom-index-');
  const path = join(root, 'rollout.jsonl');
  const accumulate = (lines: string[]) => ({
    messages: 0,
    user: 0,
    assistant: 0,
    thinking: 0,
    toolCalls: parseCodexTranscript(lines, 1).filter(
      (message) => message.kind === 'tool_call',
    ).length,
  });
  try {
    writeFileSync(path, `${call}\n${result}\n`);
    expect(indexTranscript(path, 'codex', accumulate)?.stats.toolCalls).toBe(1);
    const store = new UsageStore(transcriptIndexPath(path, 'codex'));
    try {
      const index = store.read('index', StoredIndexSchema);
      if (!index) throw new Error('missing derived index');
      store.write('index', {
        ...index,
        version: 1,
        stats: { ...index.stats, toolCalls: 0 },
      });
    } finally {
      store.close();
    }
    expect(indexTranscript(path, 'codex', accumulate)?.stats.toolCalls).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the code-mode host status line decides a custom result, and only a failure line is an error', () => {
  const status = (output: unknown) =>
    parseCodexTranscript(
      [call, record({ type: 'custom_tool_call_output', call_id: 'call-A', output })],
      1,
    )[0]?.status ?? null;
  expect(
    status([{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\n' }]),
  ).toBeNull();
  expect(status('aborted by user after 30.9s')).toBe('error');
  expect(
    status('failed to spawn code-mode host /x/codex-code-mode-host: No such file'),
  ).toBe('error');
  expect(status('Script running with cell ID 8\nWall time 0.0 seconds\n')).toBeNull();
  expect(status('a tool that printed the words Script failed later on')).toBeNull();
});

test('what Codex is told besides the conversation is a note about instructions', () => {
  const text =
    '<permissions instructions>\nAsk before you write.\nMore.\n</permissions instructions>';
  const told = (role: string) =>
    parseCodexTranscript(
      [record({ type: 'message', role, content: [{ type: 'input_text', text }] })],
      1,
    );
  expect(storedEntries(told('developer')).entries).toMatchObject([
    {
      kind: 'notice',
      text: 'Ask before you write.',
      note: { kind: 'instructions', text },
    },
  ]);
  expect(told('assistant')[0]).not.toHaveProperty('parts');
});

test('the pictures a call looked at are on the call, and one that was attached is a message', () => {
  const png = (bytes: number[]) => Buffer.from(bytes).toString('base64');
  const image = (data: string) => ({
    type: 'input_image',
    image_url: `data:image/png;base64,${data}`,
  });
  const [one, two, attached] = [png([1, 2, 3]), png([4, 5, 6]), png([7, 8, 9])];
  const lines = [
    record({
      ...{ type: 'message', id: 'msg-A', role: 'user' },
      content: [{ type: 'input_text', text: 'Look' }, image(attached)],
    }),
    call,
    record({
      ...{ type: 'custom_tool_call_output', call_id: 'call-A' },
      output: [
        { type: 'input_text', text: 'two pictures' },
        image(one),
        image(two),
        { type: 'input_image', image_url: 'https://example.com/a.png' },
      ],
    }),
  ];
  const [, picture, looked] = parseCodexTranscript(lines, 1);
  expect(picture).toMatchObject({
    role: 'user',
    kind: 'image',
    image: { address: 'msg-A#1' },
  });
  expect(looked?.resultImages).toMatchObject([
    { address: 'call-A#1', mediaType: 'image/png', bytes: 3, unavailable: null },
    { address: 'call-A#2' },
    { address: 'call-A#3', unavailable: 'unsupported-source' },
  ]);
  expect(readCodexImage(lines, 'call-A#2')).toEqual({
    mediaType: 'image/png',
    data: two,
  });
  expect(readCodexImage(lines, 'msg-A#1')).toEqual({
    mediaType: 'image/png',
    data: attached,
  });
  expect(readCodexImage(lines, 'call-A#0')).toEqual({ unavailable: 'malformed' });
  expect(readCodexImage(lines, 'call-A#3')).toEqual({
    unavailable: 'unsupported-source',
  });
});
