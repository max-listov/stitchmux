import { expect, test } from 'bun:test';
import {
  isHarnessText,
  messageParts,
  pastedParts,
} from '../src/agent/transcript/messageParts.ts';
import { MessagePartSchema } from '../src/agent/transcript/messagePartsSchema.ts';

const notes = (text: string) =>
  messageParts(text).map((part) => (part.type === 'note' ? part.note.kind : part.type));
const only = (text: string) => {
  const [part, ...rest] = messageParts(text);
  expect(rest).toEqual([]);
  if (part?.type !== 'note') throw new Error(`not a note: ${JSON.stringify(part)}`);
  MessagePartSchema.parse(part);
  return part;
};

test('the three tags of a command are one command, typed or written down', () => {
  const written =
    '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>';
  expect(only(written)).toEqual({
    type: 'note',
    note: { kind: 'command', name: '/model', args: 'opus' },
    line: '/model opus',
  });
  expect(only('/model opus').note).toEqual(only(written).note);
  expect(
    only(
      '<command-message>deploy</command-message>\n<command-name>/deploy</command-name>',
    ).line,
  ).toBe('/deploy');
  // A sentence that begins with a slash, and a path, are what the user said.
  expect(messageParts('/compact now, then look at the log')[0]?.type).toBe('text');
  expect(messageParts('/Users/user/code/a.ts')[0]?.type).toBe('text');
});

test('the end of a task gives its fields, whole or cut', () => {
  const body =
    '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/b1.out</output-file>\n<status>failed</status>\n<summary>Command "bun test" failed</summary>\n<result>two tests\nfailed</result>\n</task-notification>';
  const whole = only(body);
  expect(whole.line).toBe('Command "bun test" failed');
  expect(whole.note).toEqual({
    kind: 'task',
    taskIds: ['b1'],
    status: 'failed',
    summary: 'Command "bun test" failed',
    outputFile: '/tmp/b1.out',
    toolCallId: 'toolu_1',
    details: [{ name: 'result', text: 'two tests\nfailed' }],
    truncated: false,
  });
  const cut = only(`${body.slice(0, body.indexOf('failed</result>'))}…`).note;
  expect(cut).toMatchObject({
    truncated: true,
    toolCallId: 'toolu_1',
    details: [{ name: 'result', text: 'two tests\n…' }],
  });
});

test('what a user said stands apart from what a runtime added to it', () => {
  const parts = messageParts(
    'Look at this\n<pasted_content id="1a">\nline one\nline two\n</pasted_content>\nand fix it\n<system-reminder>\nToday is Monday\n</system-reminder>',
  );
  expect(parts).toEqual([
    { type: 'text', text: 'Look at this' },
    { type: 'pasted', text: 'line one\nline two' },
    { type: 'text', text: 'and fix it' },
    {
      type: 'note',
      note: { kind: 'reminder', text: 'Today is Monday' },
      line: 'Today is Monday',
    },
  ]);
});

test('a tag inside a sentence belongs to the sentence', () => {
  const text = 'Why does <system-reminder>x</system-reminder> reach the model?';
  expect(messageParts(text)).toEqual([{ type: 'text', text }]);
  // Left open in the middle of a text, it is not a record cut short.
  expect(notes('I saw this:\n<task-notification> what is it?')).toEqual(['text']);
});

test('output loses its colors and keeps its brackets', () => {
  const esc = String.fromCharCode(27);
  const text = `<local-command-stdout>${esc}[1mSet${esc}[22m model [1] to b</local-command-stdout>`;
  expect(only(text).note).toEqual({
    kind: 'output',
    stream: 'out',
    text: 'Set model [1] to b',
  });
});

test('every record a runtime writes is a note, and says so in one line or not at all', () => {
  const written: Array<[string, string, string | null]> = [
    ['<system-reminder>\nBe brief\n</system-reminder>', 'reminder', 'Be brief'],
    ['<bash-input>ls -la</bash-input>', 'shell', 'ls -la'],
    ['<bash-stderr>no such file</bash-stderr>', 'output', 'no such file'],
    ['<user-prompt-submit-hook>checked</user-prompt-submit-hook>', 'hook', 'checked'],
    [
      '<environment_context>\n<cwd>/code</cwd>\n</environment_context>',
      'environment',
      '/code',
    ],
    [
      '# AGENTS.md instructions for /code\nBe brief',
      'instructions',
      '# AGENTS.md instructions for /code',
    ],
    ['<user_instructions>Be brief</user_instructions>', 'instructions', 'Be brief'],
    ['<turn_aborted>stopped</turn_aborted>', 'interrupted', 'stopped'],
    [
      '[Request interrupted by user for tool use]',
      'interrupted',
      '[Request interrupted by user for tool use]',
    ],
    [
      'This session is being continued from a previous conversation that ran out.',
      'compaction',
      'Summary of the earlier conversation',
    ],
    ['<local-command-caveat>Do not answer</local-command-caveat>', 'caveat', null],
    ['[Image: original 10x10, displayed at 5x5]', 'picture', null],
    ['Base directory for this skill: /skills/a\n\n# A', 'skill', null],
    ['<external_codex_apps_open>x</external_codex_apps_open>', 'other', 'x'],
  ];
  for (const [text, kind, line] of written) {
    const part = only(text);
    expect([part.note.kind, part.line]).toEqual([kind, line]);
    expect(isHarnessText(text)).toBe(true);
  }
  expect(only('Base directory for this skill: /skills/a\n\n# A').note).toEqual({
    kind: 'skill',
    folder: '/skills/a',
    text: '# A',
  });
});

test('in a letter only a paste is set apart', () => {
  const quoted = 'It wrote:\n<system-reminder>\nx\n</system-reminder>';
  expect(pastedParts(quoted)).toEqual([{ type: 'text', text: quoted }]);
  expect(pastedParts('See\n<pasted_content id="1">\na\n</pasted_content>')).toEqual([
    { type: 'text', text: 'See' },
    { type: 'pasted', text: 'a' },
  ]);
});

test('a paste is closed by its own id, and a tag may follow another on its line', () => {
  const paste =
    '<pasted_content id="1a">\nsee </pasted_content id="2b">\n</pasted_content id="1a">';
  const expected = [
    { type: 'text', text: 'Look' },
    { type: 'pasted', text: 'see </pasted_content id="2b">' },
    { type: 'text', text: 'and fix it' },
  ] as const;
  expect(messageParts(`Look\n${paste}\nand fix it`)).toEqual([...expected]);
  expect(pastedParts(`Look\n${paste}\nand fix it`)).toEqual([...expected]);
  expect(
    only('<command-name>/compact</command-name><command-args>short</command-args>').note,
  ).toEqual({ kind: 'command', name: '/compact', args: 'short' });
});

test('the summary of a compacted conversation is one note, whatever it quotes', () => {
  const summary = [
    'This session is being continued from a previous conversation that ran out of context.',
    '<system-reminder>',
    'quoted rules',
    '</system-reminder>',
    '1. What the user asked for',
    '<task-notification><task-id>t</task-id></task-notification>',
    'the end',
  ].join('\n');
  const note = { type: 'note', note: { kind: 'compaction', text: summary } };
  expect(messageParts(summary)).toMatchObject([note]);
  // A reminder may stand before it, and is a note of its own.
  expect(
    messageParts(`<system-reminder>now</system-reminder>\n${summary}`),
  ).toMatchObject([{ type: 'note', note: { kind: 'reminder', text: 'now' } }, note]);
  // Said by somebody, the same words are a quotation.
  expect(
    messageParts(`Look:\n<system-reminder>x</system-reminder>\n${summary}`)[0],
  ).toEqual({
    type: 'text',
    text: 'Look:',
  });
});
