import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportedTurn } from '../src/agent/claude/reportedTurn.ts';
import { providerFor } from '../src/agent/index.ts';
import { readTurnState } from '../src/chat/turnProgress.ts';
import {
  INTERRUPTED_MS,
  type ReportedTurn,
  reportInForce,
  SETTLE_MS,
  type TurnFacts,
  turnState,
} from '../src/chat/turnState.ts';
import { resolveLiveState } from '../src/session/status.ts';
import { standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const configDir = mkdtempSync(join(tmpdir(), 'reported-turn-'));
const directory = join(configDir, 'sessions');
const profile = { source: 'machine', name: 'work', configDir } as const;
afterAll(() => rmSync(configDir, { recursive: true, force: true }));
const m = makeMachine({});
let now = 1_000_000;
beforeEach(() => {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  now += 60_000;
});

const write = (name: string, over: Record<string, unknown> = {}, pid = process.pid) =>
  writeFileSync(
    join(directory, `${pid}.json`),
    JSON.stringify({
      ...{ pid, sessionId: crypto.randomUUID(), startedAt: 1, tmux: `${name}:@1.%1` },
      ...{ status: 'idle', statusUpdatedAt: 5_000, updatedAt: 5_000, version: '2.1.356' },
      ...over,
    }),
  );
const told = (name: string) =>
  reportedTurn(makeSession({ name, agent: 'claude', profile }), m, now);

test('a turn is told as its own process tells it', () => {
  const states = [
    ['a1', { status: 'busy' }, { state: 'working', question: null }],
    ['a2', { status: 'idle' }, { state: 'idle', question: null }],
    // The turn is over and a command it started still runs.
    ['a3', { status: 'shell' }, { state: 'idle', question: null }],
    [
      ...['a4', { status: 'waiting', waitingFor: 'permission prompt' }],
      { state: 'waiting', question: 'permission prompt' },
    ],
    [
      ...['a5', { status: 'waiting', waitingFor: 'dialog open' }],
      { state: 'waiting', question: null },
    ],
  ] as const;
  for (const [name, over, expected] of states) {
    write(name, over);
    expect(told(name)).toEqual(
      standIn({
        sinceMs: 5_000,
        ...expected,
      }),
    );
  }
});

test('what cannot be trusted says nothing', () => {
  expect(told('b0')).toBeNull();
  write('b1', { status: 'dreaming' });
  expect(told('b1')).toBeNull();
  write('another');
  expect(told('b2')).toBeNull();
  // Taken a moment ago: the word for the new turn is not written yet.
  write('b3', { promptedAt: 5_001 });
  expect(told('b3')).toBeNull();
  // Killed: the file stays behind. The highest process number there is belongs to nobody.
  rmSync(join(directory, `${process.pid}.json`));
  write('b4', { status: 'busy' }, 2_147_483_647);
  expect(told('b4')).toBeNull();
});

test('the file of a session is followed as it changes, and looked for again when it is gone', () => {
  write('c1', { status: 'busy' });
  expect(told('c1')?.state).toBe('working');
  write('c1', { status: 'idle', statusUpdatedAt: 6_000, more: 'another size' });
  expect(told('c1')).toEqual({ state: 'idle', sinceMs: 6_000, question: null });
  rmSync(join(directory, `${process.pid}.json`));
  expect(told('c1')).toBeNull();
  write('c1', { status: 'busy' });
  expect(told('c1')).toBeNull();
  now += 5_000;
  expect(told('c1')?.state).toBe('working');
});

const report = (state: ReportedTurn['state'], forMs: number) => ({
  ...{ state, forMs, sinceMs: 0, question: null },
});
const facts = (over: Partial<TurnFacts>): TurnFacts => ({
  ...{ paneWorking: false, paneReady: true, atMenu: false, endedOnAssistantText: true },
  ...{ msSinceActivity: 0, ...over },
});

test('the end of a turn is known from its word, not from silence', () => {
  const at = (over: Partial<TurnFacts>) => turnState(facts(over)).why;
  expect(at({ msSinceActivity: 1_500, reported: report('idle', 1_500) })).toBe(
    'turn-ended',
  );
  expect(at({ msSinceActivity: 1_500 })).toBe('settling');
  // Interrupted in the middle of a tool: a minute of silence was needed to say so.
  const cut = { endedOnAssistantText: false, msSinceActivity: 4_000 };
  expect(at({ ...cut, reported: report('idle', 4_000) })).toBe('idle-after-interrupt');
  expect(at(cut)).toBe('quiet-unproven');
  // The last words may still be on their way to the file.
  expect(at({ msSinceActivity: 500, reported: report('idle', 500) })).toBe('settling');
  expect(at({ ...cut, reported: report('idle', 1_500) })).toBe('quiet-unproven');
});

test('a long silence is no end while the process says it works', () => {
  const quiet = { endedOnAssistantText: false, msSinceActivity: INTERRUPTED_MS * 5 };
  expect(turnState(facts({ ...quiet, reported: report('working', 1) })).why).toBe(
    'working',
  );
  expect(turnState(facts({ ...quiet, reported: report('waiting', 1) })).why).toBe(
    'at-menu',
  );
  // What the pane proves stands above it: nothing is typed into a field with words in it.
  const typed = facts({
    paneBlock: 'input-occupied',
    reported: report('idle', SETTLE_MS),
  });
  expect(turnState(typed).why).toBe('input-occupied');
  expect(
    turnState(facts({ paneWorking: true, reported: report('idle', SETTLE_MS) })).why,
  ).toBe('working');
});

test('a report of another moment than the hooks know of is left out', () => {
  const at = (state: 'working' | 'idle', event: string, ts: number) => ({
    state,
    event,
    ts,
  });
  const busy = { state: 'working', sinceMs: 1_000, question: null } as const;
  const idle = { state: 'idle', sinceMs: 1_000, question: null } as const;
  // Its subagents work on after the turn, and it takes a message.
  expect(reportInForce(busy, at('idle', 'Stop', 2_000), 9_000)).toBeNull();
  expect(reportInForce(busy, at('idle', 'Stop', 500), 9_000)?.forMs).toBe(8_000);
  expect(reportInForce(idle, at('working', 'UserPromptSubmit', 2_000), 9_000)).toBeNull();
  expect(reportInForce(idle, at('working', 'UserPromptSubmit', 500), 9_000)?.state).toBe(
    'idle',
  );
});

test('a turn nobody announced is told as work', () => {
  const evidence = turnState(facts({ reported: report('working', 1) }));
  const stopped = { state: 'idle', event: 'Stop', ts: 0 } as const;
  expect(resolveLiveState('indeterminate', stopped, evidence)).toBe('working');
  expect(resolveLiveState('indeterminate', stopped, turnState(facts({})))).toBe('idle');
});

test('the word of the process reaches the state of the session', () => {
  const session = makeSession({ name: 'd1', agent: 'claude', profile });
  const pane = ['❯ ', '  ? for shortcuts'].join('\n');
  const why = () => readTurnState(m, session, providerFor(session), pane, now).why;
  expect(why()).not.toBe('at-menu');
  write('d1', { status: 'waiting', waitingFor: 'permission prompt' });
  now += 5_000;
  expect(why()).toBe('at-menu');
});
