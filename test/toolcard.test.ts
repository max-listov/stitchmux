import { expect, test } from 'bun:test';
import { parseClaudeTranscript } from '../src/agent/claude/transcript.ts';
import { stepKind, stepOf } from '../src/agent/transcript/step.ts';
import { toolDisplayName, toolLabel } from '../src/agent/transcript/toolMeta.ts';
import { countLines, resultSummary } from '../src/agent/transcript/toolSummary.ts';

test('stepKind names what a tool does, whichever runtime made the call', () => {
  const kinds = (names: string[]) => [...new Set(names.map(stepKind))];
  expect(
    kinds(['Bash', 'exec_command', 'run_command', 'commandExecution', 'Monitor']),
  ).toEqual(['command']);
  expect(
    kinds([
      'Edit',
      'Write',
      'apply_patch',
      'fileChange',
      'write_to_file',
      'replace_file_content',
    ]),
  ).toEqual(['edit']);
  expect(kinds(['Read', 'view_file', 'view_image', 'imageView'])).toEqual(['read']);
  expect(
    kinds(['Grep', 'Glob', 'LS', 'grep_search', 'find_by_name', 'list_dir']),
  ).toEqual(['search']);
  expect(
    kinds(['WebSearch', 'WebFetch', 'webSearch', 'search_web', 'read_url_content']),
  ).toEqual(['web']);
  expect(kinds(['Agent', 'Task', 'SendMessage', 'collabAgentToolCall'])).toEqual([
    'agent',
  ]);
  expect(kinds(['TodoWrite', 'TaskUpdate', 'update_plan', 'ExitPlanMode'])).toEqual([
    'plan',
  ]);
  expect(kinds(['AskUserQuestion', 'request_user_input'])).toEqual(['question']);
  expect(stepKind('mcp__firecrawl__firecrawl_search')).toBe('server');
  expect(kinds(['SomethingElse', 'Skill', 'CronCreate'])).toEqual(['other']);
});

test('stepOf names the file or the server, and nothing it does not know', () => {
  const input = JSON.stringify({ file_path: '/code/a "b".ts', old_string: 'x' }, null, 2);
  expect(stepOf('Edit', input)).toEqual({ kind: 'edit', subject: '/code/a "b".ts' });
  // Cut to the display limit, the input is no longer JSON; its first line still is what it was.
  expect(stepOf('Write', `${input.slice(0, 40)}…`).subject).toBe('/code/a "b".ts');
  expect(stepOf('fileChange', null, '/code/b.ts').subject).toBe('/code/b.ts');
  expect(stepOf('apply_patch', null, '*** Begin Patch').subject).toBeNull();
  expect(stepOf('mcp__linear__list_issues', '{}')).toEqual({
    kind: 'server',
    subject: 'linear',
  });
  expect(
    stepOf('Bash', JSON.stringify({ command: 'cat a', path: '/x' }, null, 2)).subject,
  ).toBe(null);
});

test('toolDisplayName strips mcp prefix + tidies known names', () => {
  expect(toolDisplayName('mcp__firecrawl__firecrawl_search')).toBe('firecrawl_search');
  expect(toolDisplayName('AskUserQuestion')).toBe('Ask');
  expect(toolDisplayName('Bash')).toBe('Bash');
});

test('toolLabel inflects verb tense for verb-categories, keeps identity for others', () => {
  expect(toolLabel('Edit', true)).toBe('Editing');
  expect(toolLabel('Edit', false)).toBe('Edited');
  expect(toolLabel('Read', false)).toBe('Read');
  expect(toolLabel('mcp__x__y', false)).toBe('y'); // identity, not a verb
});

test('resultSummary: edit diff, write/read/run line counts, error short-circuit', () => {
  expect(
    resultSummary('Edit', { old_string: 'a\nb\nc', new_string: 'x' }, 'ok', false),
  ).toBe('+1 −3');
  expect(
    resultSummary(
      'MultiEdit',
      {
        edits: [
          { old_string: 'a', new_string: 'x\ny' },
          { old_string: 'b\nc', new_string: 'z' },
        ],
      },
      '',
      false,
    ),
  ).toBe('+3 −3');
  expect(resultSummary('Write', { content: 'l1\nl2\nl3' }, '', false)).toBe(
    'wrote 3 lines',
  );
  expect(resultSummary('Read', null, '1\n2\n3\n4\n5', false)).toBe('5 lines');
  expect(resultSummary('Bash', null, 'only one line', false)).toBe('1 line');
  expect(resultSummary('Bash', null, '', false)).toBe('ok');
  expect(resultSummary('Bash', null, 'boom: command not found', true)).toBe(
    'boom: command not found',
  );
  expect(resultSummary('mcp__x__y', null, '{"big":"json"}', false)).toBe('1 line'); // JSON → line count, not raw "{"
});

test('countLines ignores trailing blank', () => {
  expect(countLines('a\nb\n')).toBe(2);
  expect(countLines('')).toBe(0);
});

test('parse folds tool_result into its tool_call (one card, no stray result)', () => {
  const callId = 'toolu_123';
  const lines = [
    JSON.stringify({
      type: 'assistant',
      uuid: 'u1',
      timestamp: 't1',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: callId,
            name: 'Edit',
            input: { file_path: '/foo.ts', old_string: 'a\nb', new_string: 'c' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'u2',
      timestamp: 't2',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: callId,
            is_error: false,
            content: 'The file /foo.ts has been updated.',
          },
        ],
      },
    }),
  ];
  const msgs = parseClaudeTranscript(lines, 1);
  const calls = msgs.filter((m) => m.kind === 'tool_call');
  const strays = msgs.filter((m) => m.kind === 'tool_result');
  expect(calls.length).toBe(1);
  expect(strays.length).toBe(0); // result folded into the call, not left dangling
  expect(calls[0]?.done).toBe(true);
  expect(calls[0]?.status).toBe(null);
  expect(calls[0]?.text).toBe('/foo.ts'); // request = file_path
  expect(calls[0]?.result).toBe('+1 −2'); // outcome = diff
  expect(calls[0]?.input).toContain('"file_path": "/foo.ts"'); // full input for expanded card
  expect(calls[0]?.input).toContain('"new_string": "c"');
  expect(calls[0]?.resultText).toBe('The file /foo.ts has been updated.'); // full output
});

test("parse leaves a tool_call PENDING when its result hasn't arrived yet", () => {
  const lines = [
    JSON.stringify({
      type: 'assistant',
      uuid: 'u1',
      timestamp: 't1',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tc',
            name: 'Bash',
            input: { command: 'sleep 5', description: 'long job' },
          },
        ],
      },
    }),
  ];
  const call = parseClaudeTranscript(lines, 1).find((m) => m.kind === 'tool_call');
  expect(call?.done).toBe(false);
  expect(call?.result).toBe(null);
  expect(call?.input).toContain('"command": "sleep 5"'); // input present even while pending
  expect(call?.resultText).toBe(null); // no output yet
});

test('transcript composition — the counts stats sums (folded result is not a message)', () => {
  const asst = (uuid: string, blocks: unknown[]) =>
    JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: uuid,
      message: { role: 'assistant', content: blocks },
    });
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      timestamp: 'u1',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    }),
    asst('a1', [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'reply' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    ]),
    JSON.stringify({
      type: 'user',
      uuid: 'u2',
      timestamp: 'u2',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
    }),
    asst('a2', [{ type: 'text', text: 'done' }]),
  ];
  const msgs = parseClaudeTranscript(lines, 1);
  const count = (pred: (m: (typeof msgs)[number]) => boolean) => msgs.filter(pred).length;
  expect(count((m) => m.kind === 'tool_call')).toBe(1);
  expect(count((m) => m.kind === 'thinking')).toBe(1);
  expect(count((m) => m.kind === 'message' && m.role === 'user')).toBe(1);
  expect(count((m) => m.kind === 'message' && m.role === 'assistant')).toBe(2); // "reply" + "done"
  expect(count((m) => m.kind === 'tool_result')).toBe(0); // folded, never double-counted
});

test('parse honors endLine — bounded window for backward pagination', () => {
  const line = (uuid: string, text: string) =>
    JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: uuid,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
  const lines = [line('u1', 'one'), line('u2', 'two'), line('u3', 'three')];
  const texts = (start: number, endLine?: number) =>
    parseClaudeTranscript(lines, start, undefined, endLine).map((m) => m.text);
  expect(texts(1)).toEqual(['one', 'two', 'three']); // no bound → through end
  expect(texts(1, 2)).toEqual(['one', 'two']); // upper bound drops line 3
  expect(texts(2, 2)).toEqual(['two']); // a single-line older page [2..2]
});
