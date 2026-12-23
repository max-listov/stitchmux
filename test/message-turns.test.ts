import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAntigravitySavedHistory } from '../src/agent/antigravity/savedHistory.ts';
import { parseAntigravityTranscript } from '../src/agent/antigravity/transcript.ts';
import { antigravityTurns } from '../src/agent/antigravity/turns.ts';
import { claudeProvider } from '../src/agent/claude/index.ts';
import { buildClaudeSavedHistory } from '../src/agent/claude/savedHistory.ts';
import { codexProvider } from '../src/agent/codex/index.ts';
import { readTranscriptFile } from '../src/agent/transcript/transcriptRead.ts';
import type { Steers } from '../src/agent/transcript/turns.ts';
import type { TranscriptMessage } from '../src/types.ts';

/**
 * A stored message names its turn by the id the live feed gives it, wherever the window that it is
 * read in begins.
 */

type Parser = Parameters<typeof readTranscriptFile>[1];
const antigravity: Parser = {
  id: 'antigravity',
  parse: parseAntigravityTranscript,
  turns: antigravityTurns,
};
const at = (n: number) => new Date(Date.UTC(2026, 11, 22, 10) + n * 1000).toISOString();
const stored = (lines: readonly object[]) => {
  const path = join(mkdtempSync(join(tmpdir(), 'stitchmux-turns-')), 'log.jsonl');
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  return path;
};
/** The result of a call above a window stands in it alone, and only there: it is not compared. */
const turnsOf = (messages: readonly TranscriptMessage[]) =>
  messages
    .filter(({ kind }) => kind !== 'tool_result')
    .map(({ seq, kind, turnId, model }) => ({ seq, kind, turnId, model }));

/** Read whole, then from every line: a window begins in the middle of a turn, and says the same. */
function sameFromAnywhere(path: string, provider: Parser, steers?: Steers) {
  const read = (tail: number) =>
    turnsOf(readTranscriptFile(path, provider, { tail }, steers).messages);
  const whole = read(100_000);
  const last = readTranscriptFile(path, provider, { tail: 1 }).totalLines;
  for (let tail = 1; tail <= last; tail += last > 200 ? 97 : 1)
    expect(read(tail)).toEqual(whole.filter(({ seq }) => seq > last - tail));
  return whole;
}

const user = (n: number, uuid: string, text: string, over: object = {}) => ({
  type: 'user',
  uuid,
  timestamp: at(n),
  message: { role: 'user', content: [{ type: 'text', text }] },
  ...over,
});
const answer = (n: number, text: string, model = 'claude-opus-5-6') => ({
  type: 'assistant',
  uuid: `a-${n}`,
  timestamp: at(n),
  message: {
    id: `msg-${n}`,
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
  },
});
const used = (n: number) => [
  {
    type: 'assistant',
    uuid: `c-${n}`,
    timestamp: at(n),
    message: {
      id: `msg-${n}`,
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [
        { type: 'tool_use', id: `tool-${n}`, name: 'Bash', input: { command: 'ls' } },
      ],
    },
  },
  {
    type: 'user',
    uuid: `r-${n}`,
    timestamp: at(n),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `tool-${n}`, content: 'a' }],
    },
  },
];

test('a Claude message names the turn its saved history puts it in, and the model that answered', () => {
  const steers = new Map([['joined', 'first']]);
  const lines = [
    user(1, 'first', 'Begin'),
    answer(2, 'On it'),
    ...used(3),
    // None of these is somebody beginning a turn.
    user(5, 'summary', 'What was said before', { isCompactSummary: true }),
    user(6, 'told', '<task-notification>done</task-notification>'),
    user(7, 'joined', 'And this too'),
    answer(8, 'Both'),
    user(9, 'second', 'Next'),
    answer(10, 'Done', 'claude-sonnet-5-5'),
  ];
  const whole = sameFromAnywhere(stored(lines), claudeProvider, steers);
  expect(
    new Set(whole.map(({ seq, turnId }) => `${turnId} ${seq > 8 ? 'late' : 'early'}`)),
  ).toEqual(new Set(['first early', 'second late']));
  const history = buildClaudeSavedHistory(
    lines.map((line) => JSON.stringify(line)),
    { activeTurnId: null, steerTurns: steers },
  );
  const answers = history.records.filter(({ kind }) => kind === 'assistant');
  const said = readTranscriptFile(
    stored(lines),
    claudeProvider,
    { tail: 100 },
    steers,
  ).messages;
  expect(answers.map(({ text, turnId }) => [text, turnId])).toEqual(
    said
      .filter(({ role, kind }) => role === 'assistant' && kind === 'message')
      .map(({ text, turnId }) => [text, turnId ?? null]),
  );
  expect(
    whole.filter(({ model }) => model === 'claude-sonnet-5-5').map(({ seq }) => seq),
  ).toEqual([lines.length]);
});

test('a turn much longer than a window is known in it, and is not taken for the one after it', () => {
  const lines = [
    user(0, 'long', 'Begin'),
    ...Array.from({ length: 700 }, (_, n) => used(n)).flat(),
  ];
  const path = stored(lines);
  const tail = () =>
    readTranscriptFile(path, claudeProvider, { tail: 3 }).messages.at(-1);
  expect(tail()?.turnId).toBe('long');
  sameFromAnywhere(path, claudeProvider);
  // What was found once is kept, and a turn that began since is not in it.
  appendFileSync(path, `${JSON.stringify(user(9_000, 'after', 'Next'))}\n`);
  for (let n = 0; n < 5; n++)
    appendFileSync(path, `${JSON.stringify(answer(9_001 + n, 'x'))}\n`);
  expect(tail()?.turnId).toBe('after');
  sameFromAnywhere(path, claudeProvider);
});

test('a Codex message names the turn of its rollout and the model set for it', () => {
  const turn = (n: number, id: string, model: string) => [
    {
      timestamp: at(n),
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: id },
    },
    { timestamp: at(n), type: 'turn_context', payload: { turn_id: id, model } },
    ...['user', 'assistant', 'assistant'].map((role, index) => ({
      timestamp: at(n + index),
      type: 'response_item',
      payload: {
        type: 'message',
        role,
        content: [{ type: 'output_text', text: `${id} ${index}` }],
      },
    })),
  ];
  const whole = sameFromAnywhere(
    stored([...turn(1, 'one', 'gpt-6'), ...turn(10, 'two', 'gpt-6.1')]),
    codexProvider,
  );
  expect(whole.map(({ turnId, model }) => [turnId, model])).toEqual([
    ['one', undefined],
    ['one', 'gpt-6'],
    ['one', 'gpt-6'],
    ['two', undefined],
    ['two', 'gpt-6.1'],
    ['two', 'gpt-6.1'],
  ]);
});

test('an Antigravity message names the turn its saved history puts it in', () => {
  const id = '98e4ada2-11f9-445c-891a-03a24498606a';
  const joined = '11111111-2222-4333-8444-555555555555';
  const letter = (step: number, messageId: string, text: string) => ({
    step_index: step,
    type: 'USER_INPUT',
    created_at: at(step),
    content: `<USER_REQUEST>\n[application input via stitchmux/app:example@host-a · application: example · channel: relay · attributed author: human · id: ${messageId}] ${text}\n</USER_REQUEST>`,
  });
  const reply = (step: number, content: string) => ({
    step_index: step,
    type: 'PLANNER_RESPONSE',
    created_at: at(step),
    model: 'gemini-4-pro',
    content,
  });
  const lines = [
    letter(0, id, 'Hello'),
    reply(1, 'One'),
    letter(2, joined, 'Also'),
    reply(3, 'Two'),
    { step_index: 4, type: 'USER_INPUT', created_at: at(4), content: 'Typed there' },
    reply(5, 'Three'),
  ];
  const steers = new Map([[joined, id]]);
  const whole = sameFromAnywhere(stored(lines), antigravity, steers);
  const history = buildAntigravitySavedHistory(
    lines.map((line) => JSON.stringify(line)),
    { activeTurnId: null, steerTurns: steers },
  );
  expect(
    history.records.filter(({ kind }) => kind === 'assistant').map((r) => r.turnId),
  ).toEqual(
    whole.filter(({ model }) => model !== undefined).map(({ turnId }) => turnId ?? null),
  );
  expect(whole.map(({ turnId }) => turnId)).toEqual([
    id,
    id,
    id,
    id,
    'agy-turn-4',
    'agy-turn-4',
  ]);
});
