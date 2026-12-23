import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ConversationEntry,
  storedEntries,
  toolState,
} from '../src/conversation/entries.ts';
import {
  Arrangement,
  type ConversationRow,
  type StepDetail,
  summaryOf,
  wordsOf,
} from '../src/conversation/steps.ts';
import type { TranscriptMessage } from '../src/types.ts';
import { present } from './helpers/present.ts';

/**
 * `steps.json` is one list of conversations with the rows they are shown as. The macOS app holds its
 * own arrangement to the same file (`Checks.swift`), so the two cannot come to say different things.
 */
interface Case {
  readonly name: string;
  readonly messages: readonly Partial<TranscriptMessage>[];
  readonly working?: boolean;
  readonly detail?: StepDetail;
  readonly open?: readonly string[];
  readonly rows: readonly string[];
}
const cases: Case[] = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures/conversation/steps.json'), 'utf8'),
);

const message = (index: number, over: Partial<TranscriptMessage>): TranscriptMessage => ({
  id: `${index}:0`,
  seq: index + 1,
  role: 'user',
  kind: 'message',
  text: 'Hello',
  createdAt: null,
  title: null,
  toolName: null,
  toolCallId: null,
  done: true,
  status: null,
  rawType: null,
  result: null,
  input: null,
  image: null,
  usage: null,
  resultText: null,
  doneAt: null,
  agent: null,
  ...over,
});

const entriesOf = (list: Case['messages']): readonly ConversationEntry[] =>
  storedEntries(list.map((over, index) => message(index, over))).entries;

/** A row in one line, the same way the Swift side writes it. */
function told(row: ConversationRow): string {
  switch (row.kind) {
    case 'entry': {
      const { entry, nested } = row;
      const words =
        entry.kind === 'tool'
          ? `${entry.name} ${entry.state}`
          : 'text' in entry
            ? entry.text
            : entry.kind;
      return `${nested ? '  ' : ''}${entry.kind}: ${words}`;
    }
    case 'steps':
      return `steps: ${row.activity === null ? summaryOf(row.steps) : wordsOf(row.activity)}`;
    case 'activity':
      return `activity: ${wordsOf(row.activity)}`;
    case 'changes':
      return `changes: ${row.changes.map((file) => `${file.path} +${file.added} -${file.removed}`).join(', ')}`;
  }
}

for (const {
  name,
  messages,
  working = false,
  detail = 'grouped',
  open = [],
  rows,
} of cases)
  test(name, () => {
    const shown = new Arrangement().rows(entriesOf(messages), {
      detail,
      working,
      open: new Set(open),
    });
    expect(shown.map(told)).toEqual([...rows]);
  });

test('a line of steps that grows upwards keeps its id, and so stays open', () => {
  const list = entriesOf([
    { role: 'assistant', kind: 'thinking', text: 'hm' },
    { role: 'tool', kind: 'tool_call', toolName: 'Bash', text: 'ls' },
  ]);
  const arrangement = new Arrangement();
  const [line] = arrangement.rows(list.slice(1), { detail: 'grouped', working: false });
  const [grown] = arrangement.rows(list, { detail: 'grouped', working: false });
  expect(grown?.id).toBe(present(line?.id, 'line?.id'));
  expect(arrangement.ownerOf(present(list[0]?.id, 'list[0]?.id'))).toBe(
    present(line?.id, 'line?.id'),
  );
  // Its half without the first step known is another one.
  expect(
    new Arrangement().rows(list, { detail: 'grouped', working: false })[0]?.id,
  ).not.toBe(present(line?.id, 'line?.id'));
});

test('a call that is over without a verdict is not called a success', () => {
  expect(toolState('running', 'unknown')).toBe('running');
  expect(toolState('completed', 'unknown')).toBe('unknown');
  expect(toolState('completed', 'succeeded')).toBe('ok');
  expect(toolState('completed', 'declined')).toBe('failed');
  expect(toolState('completed', 'interrupted')).toBe('interrupted');
});
