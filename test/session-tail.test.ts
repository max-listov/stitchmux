import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  lastActivityMs,
  lastTranscriptMessage,
  lastTurnMessage,
  sessionModel,
  sessionTail,
  transcriptTurnActivityMs,
} from '../src/agent/index.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { makeMachine, makeSession } from './helpers.ts';

const THREAD = '01900000-0000-7000-8000-000000000001';
let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true }));

function codexSession(records: readonly object[]): { m: MachineConfig; s: Session } {
  root = mkdtempSync(join(tmpdir(), 'session-tail-'));
  const day = join(root, 'sessions', '2026', '01', '01');
  mkdirSync(day, { recursive: true });
  writeFileSync(
    join(day, `rollout-2026-01-01T00-00-00-${THREAD}.jsonl`),
    records.map((record) => `${JSON.stringify(record)}\n`).join(''),
  );
  return {
    m: makeMachine({ codexSessionsDir: join(root, 'sessions') }),
    s: makeSession({ agent: 'codex', uuid: THREAD }),
  };
}

const said = (role: 'user' | 'assistant', text: string, timestamp?: string): object => ({
  ...(timestamp === undefined ? {} : { timestamp }),
  type: 'response_item',
  payload: {
    type: 'message',
    role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
  },
});

const oneByOne = (s: Session, m: MachineConfig) => ({
  lastMessage: lastTranscriptMessage(s, m),
  turnMessage: lastTurnMessage(s, m),
  activityMs: lastActivityMs(s, m),
  turnActivityMs: transcriptTurnActivityMs(s, m),
  modelId: sessionModel(s, m),
});

test('the tail asked for once says what its fields say one at a time', () => {
  const { m, s } = codexSession([
    { type: 'turn_context', payload: { model: 'gpt-5' } },
    said('user', 'a question', '2026-01-01T00:00:01.000Z'),
    said('assistant', 'an answer', '2026-01-01T00:00:02.000Z'),
  ]);
  const tail = sessionTail(s, m);
  expect(tail).toEqual(oneByOne(s, m));
  expect(tail.lastMessage?.text).toBe('an answer');
  expect(tail.turnActivityMs).toBe(Date.parse('2026-01-01T00:00:02.000Z'));
});

test('an undated message falls back to the time of the file in both', () => {
  const { m, s } = codexSession([said('assistant', 'an answer')]);
  const tail = sessionTail(s, m);
  expect(tail).toEqual(oneByOne(s, m));
  expect(tail.turnActivityMs).toBeGreaterThan(0);
});

test('a session with no transcript has nothing to say', () => {
  const { m } = codexSession([]);
  const other = makeSession({
    agent: 'codex',
    uuid: '01900000-0000-7000-8000-000000000002',
  });
  expect(sessionTail(other, m)).toEqual({
    lastMessage: null,
    turnMessage: null,
    activityMs: null,
    turnActivityMs: null,
    modelId: null,
  });
});
