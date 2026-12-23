import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  boundedOpenCodeFetch,
  OPENCODE_HTTP_MAX_BYTES,
} from '../src/agent/opencode/http.ts';
import { InlineImageElider } from '../src/agent/opencode/imageElision.ts';
import { V2UserMessageSchema } from '../src/agent/opencode/v2/wire.ts';

function project(value: string, chunk = 1) {
  const elider = new InlineImageElider();
  const bytes = Buffer.from(value);
  const output: number[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunk)
    for (const byte of bytes.subarray(offset, offset + chunk))
      elider.feed(byte, (part) => output.push(part));
  elider.finish((byte) => output.push(byte));
  return Buffer.from(output).toString();
}

test('native image elision preserves JSON byte boundaries and unrelated strings', () => {
  const original = {
    info: { id: 'msg_example', role: 'user' },
    parts: [
      {
        type: 'file',
        mime: 'image/png',
        url: 'data:image/png;base64,Aa0+/==',
        filename: 'fixture.png',
      },
      { type: 'text', text: '🙂 "url":"data:image/png;base64,Aa"' },
      { type: 'file', url: 'file:///example.png' },
      { type: 'file', url: 'https://example.invalid/image.png' },
      { url: 'url', after: 'data:image/png;base64,keep' },
    ],
  };
  const expected = structuredClone(original);
  assert(expected.parts[0]);
  expected.parts[0].url = 'stitchmux-inline-image:omitted';
  for (const chunk of [1, 2, 7, 31, 1024])
    expect(JSON.parse(project(JSON.stringify(original), chunk))).toEqual(expected);
  for (const value of ['url', '', 'data:', 'data:image/webp;base64,AA', 'url\\"🙂'])
    expect(project(JSON.stringify({ url: value }))).toBe(JSON.stringify({ url: value }));
});

test('native elision rejects malformed/truncated image values', () => {
  expect(() => project('{"url":"data:image/png;base64,AAA')).toThrow('truncated');
  expect(() => project('{"url":"data:image/png;base64,AA?"}')).toThrow('encoding');
  expect(() => project('{"url":"data:image/jpeg;base64,AA\\nAA"}')).toThrow('encoding');
});

test('large native image echo is bounded before SDK JSON without widening non-image bytes', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const key = new URL(request.url).pathname === '/text' ? 'text' : 'url';
      return Response.json({
        type: 'file',
        [key]: `data:image/png;base64,${'A'.repeat(3 * 1024 * 1024)}`,
        mime: 'image/png',
      });
    },
  });
  try {
    const result = await (await boundedOpenCodeFetch(server.url)).json();
    expect(result).toEqual({
      type: 'file',
      url: 'stitchmux-inline-image:omitted',
      mime: 'image/png',
    });
    expect(JSON.stringify(result).length).toBeLessThan(OPENCODE_HTTP_MAX_BYTES);
    await expect(
      (await boundedOpenCodeFetch(new URL('/text', server.url))).text(),
    ).rejects.toThrow('bounded frame');
  } finally {
    await server.stop(true);
  }
});

test('OpenCode 2.4 answers an inline image as bare base64 in `data` with no `uri`', async () => {
  // The shape a sandboxed session read back after an image turn: `files[0]` carries the bytes of
  // the file itself, signature first, and only `name` identifies the attachment.
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(3 * 1024 * 1024, 7),
  ]).toString('base64');
  const message = {
    type: 'user',
    id: 'msg_example',
    time: { created: 1 },
    text: 'what is in the image?',
    files: [
      { data: png, mime: 'image/png', source: { type: 'inline' }, name: 'ref.png' },
      { data: '/9j/4AAQ', mime: 'image/jpeg', name: 'small.jpg' },
      { data: 'not an image', name: 'notes.txt' },
    ],
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json(message),
  });
  try {
    const result = V2UserMessageSchema.parse(
      await (await boundedOpenCodeFetch(server.url)).json(),
    );
    expect(result.files).toEqual([
      { name: 'ref.png' },
      { name: 'small.jpg' },
      { name: 'notes.txt' },
    ]);
  } finally {
    await server.stop(true);
  }
  expect(project(JSON.stringify({ data: '/9j/AA' }))).toBe(
    '{"data":"stitchmux-inline-image:omitted"}',
  );
  for (const value of ['', 'not an image', 'iVBOR', '/9'])
    expect(project(JSON.stringify({ data: value }))).toBe(
      JSON.stringify({ data: value }),
    );
});
