import { expect, test } from 'bun:test';
import { parseAntigravityTranscript } from '../src/agent/antigravity/transcript.ts';
import { parseClaudeTranscript } from '../src/agent/claude/transcript.ts';
import { parseCodexTranscript } from '../src/agent/codex/transcript.ts';
import { TranscriptMessageSchema } from '../src/agent/transcript/messageSchema.ts';
import { namedChange, stepOf } from '../src/agent/transcript/step.ts';

const line = (value: unknown) => JSON.stringify(value);
const claude = (name: string, input: object, toolUseResult: unknown) => [
  line({
    type: 'assistant',
    uuid: 'a',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't1', name, input }],
    },
  }),
  line({
    type: 'user',
    uuid: 'b',
    toolUseResult,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }],
    },
  }),
];
const hunk = (...lines: string[]) => ({
  oldStart: 1,
  oldLines: 1,
  newStart: 1,
  newLines: 1,
  lines,
});

test('a shell command names the files it changed, those beyond the diff without counts', () => {
  const [call] = parseClaudeTranscript(
    claude(
      'Bash',
      { command: 'python3 edit.py' },
      {
        stdout: '',
        bashEditDiff: {
          files: [
            { filePath: '/w/a.ts', hunks: [hunk(' same', '-old', '+new', '+more')] },
            { filePath: '/w/b.ts', created: true, hunks: [hunk('+one')] },
          ],
          moreFiles: 2,
          changedFiles: ['/w/a.ts', '/w/b.ts', '/w/c.ts', '/w/d.ts'],
          createdFiles: ['/w/b.ts'],
          deletedFiles: ['/w/d.ts'],
        },
      },
    ),
    0,
  );
  expect(call?.changes).toEqual([
    { path: '/w/a.ts', change: 'edited', added: 2, removed: 1 },
    { path: '/w/b.ts', change: 'created', added: 1, removed: 0 },
    { path: '/w/d.ts', change: 'deleted', added: null, removed: null },
    { path: '/w/c.ts', change: 'edited', added: null, removed: null },
  ]);
  expect(TranscriptMessageSchema.parse(call).changes).toHaveLength(4);
});

test('an edit counts its patch, a new file its lines, and a read changes nothing', () => {
  const edit = parseClaudeTranscript(
    claude('Edit', {}, { filePath: '/w/a', structuredPatch: [hunk(' x', '-y', '+z')] }),
    0,
  );
  expect(edit[0]?.changes).toEqual([
    { path: '/w/a', change: 'edited', added: 1, removed: 1 },
  ]);
  const created = parseClaudeTranscript(
    claude(
      'Write',
      {},
      { type: 'create', filePath: '/w/n', content: 'a\nb\n', structuredPatch: [] },
    ),
    0,
  );
  expect(created[0]?.changes).toEqual([
    { path: '/w/n', change: 'created', added: 2, removed: 0 },
  ]);
  expect(
    parseClaudeTranscript(claude('Read', {}, { file: { filePath: '/w/a' } }), 0)[0],
  ).not.toHaveProperty('changes');
});

test('a result whose call is outside the window keeps the changes', () => {
  const lines = claude('Edit', {}, { filePath: '/w/a', structuredPatch: [hunk('+z')] });
  const [result] = parseClaudeTranscript(lines, 2);
  expect(result?.kind).toBe('tool_result');
  expect(result?.changes).toHaveLength(1);
});

test('a Codex change of files belongs to the call that is still open', () => {
  const call = (id: string) =>
    line({
      type: 'response_item',
      payload: { type: 'custom_tool_call', call_id: id, name: 'exec', input: 'patch' },
    });
  const output = (id: string) =>
    line({
      type: 'response_item',
      payload: { type: 'custom_tool_call_output', call_id: id, output: 'ok' },
    });
  const change = (status: string, changes: object) =>
    line({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'FileChange', id: 'x', status, changes },
      },
    });
  const messages = parseCodexTranscript(
    [
      call('c1'),
      output('c1'),
      call('c2'),
      change('completed', {
        '/w/q.sql': {
          type: 'update',
          unified_diff: '@@ -1,2 +1,1 @@\n--- a note\n-x\n+y\n',
        },
        '/w/new.ts': { type: 'add', content: 'a\nb\n' },
      }),
      change('failed', { '/w/never.ts': { type: 'add', content: 'a' } }),
      change('completed', {
        '/w/new.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n+c\n' },
      }),
      output('c2'),
    ],
    0,
  );
  expect(messages.map((message) => message.changes)).toEqual([
    undefined,
    [
      { path: '/w/q.sql', change: 'edited', added: 1, removed: 2 },
      { path: '/w/new.ts', change: 'created', added: 3, removed: 0 },
    ],
  ]);
});

test('an Antigravity edit counts the lines its tool counted, and a new file its own', () => {
  const step = (type: string, extra: object) =>
    line({ type, status: 'DONE', created_at: '2026-09-02T10:00:00Z', ...extra });
  const change = (name: string, args: object, content: string) => {
    const [message] = parseAntigravityTranscript(
      [
        step('PLANNER_RESPONSE', { tool_calls: [{ name, args }] }),
        step('GENERIC', { content }),
      ],
      1,
    );
    if (message === undefined) throw new Error('no call');
    const read = namedChange(
      stepOf(name, message.input, message.text),
      message.result,
      message.resultText,
    );
    return [message.result, read];
  };
  const Path = '/w/a.json';
  const Edits = [{ Target: 'one', Replacement: 'one\ntwo' }];
  expect(
    change(
      'edit_file',
      { Edits, Path },
      'Applied 1 edit (1 replacement) in /w/a.json (+3/-2 lines).',
    ),
  ).toEqual(['+3 −2', [{ path: Path, change: 'edited', added: 3, removed: 2 }]]);
  // Without a count of its own, the lines that were asked for.
  expect(change('edit_file', { Edits, Path }, 'Applied.')[0]).toBe('+2 −1');
  expect(change('write_file', { Content: 'a\nb', Path }, 'Created file.')).toEqual([
    'wrote 2 lines',
    [{ path: Path, change: 'created', added: 2, removed: 0 }],
  ]);
});
