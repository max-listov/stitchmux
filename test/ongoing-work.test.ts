import { expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  NodePublication,
  NodeRunFailure,
  NodeRunProgress,
} from 'stitchdevkit/release/run-observation';
import {
  claudeBackgroundWork,
  followClaudeBackground,
  noClaudeBackground,
} from '../src/agent/claude/background.ts';
import { readClaudeBackground } from '../src/agent/claude/backgroundFile.ts';
import { StoredIndexSchema } from '../src/agent/transcript/transcriptIndex.ts';
import { conversationFile } from '../src/context/conversationSource.ts';
import { ongoingWork, runsOf } from '../src/session/ongoing.ts';
import { releasesByAddress } from '../src/session/ongoingReleases.ts';
import { commandsAbove, runsByAddress } from '../src/session/ongoingRuns.ts';
import {
  BackgroundWorkSchema,
  cutCommand,
  type SessionRun,
  SessionRunSchema,
} from '../src/session/ongoingSchema.ts';
import { ongoingLabel, ongoingLines } from '../src/tui/ongoing.ts';
import { deriveStatus } from '../src/tui/status.ts';
import { present, standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const at = (second: number) =>
  new Date(Date.UTC(2030, 0, 1, 10, 0, second)).toISOString();
const START = Date.parse(at(0));

const call = (id: string, name: string, input: object, second = 1) => ({
  type: 'assistant',
  timestamp: at(second),
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const result = (id: string, toolUseResult: unknown) => ({
  type: 'user',
  timestamp: at(2),
  toolUseResult,
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
  },
});
const notice = (task: string, body: string) =>
  `<task-notification>\n<task-id>${task}</task-id>\n${body}\n</task-notification>`;
const ended = (task: string) => notice(task, '<status>completed</status>');

function follow(...entries: Record<string, unknown>[]) {
  const state = noClaudeBackground();
  for (const entry of entries) followClaudeBackground(state, entry);
  return state;
}
const left = (state: ReturnType<typeof follow>, since = START, now = START) =>
  claudeBackgroundWork(state, since, now);

const gate = [
  call('c1', 'Bash', { command: 'make check', description: 'Run the gate' }),
  result('c1', { stdout: '', backgroundTaskId: 'b1' }),
] as const;

test('a command left in the background is told until its end is', () => {
  expect(left(follow(...gate))).toEqual([
    {
      id: 'b1',
      kind: 'command',
      title: 'Run the gate',
      command: 'make check',
      startedAt: at(1),
    },
  ]);
  const own = { type: 'user', message: { role: 'user', content: ended('b1') } };
  const queued = { type: 'queue-operation', operation: 'enqueue', content: ended('b1') };
  const attached = {
    type: 'attachment',
    attachment: { type: 'queued_command', prompt: ended('b1') },
  };
  const blocks = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: ended('b1') }] },
  };
  for (const end of [own, queued, attached, blocks, result('x', { task_id: 'b1' })])
    expect(left(follow(...gate, end))).toEqual([]);
  expect(
    left(follow(...gate, { type: 'user', message: { content: ended('b2') } })),
  ).toHaveLength(1);
});

test('a foreground command, a refused one and a subagent of a subagent leave nothing', () => {
  const plain = call('c1', 'Bash', { command: 'ls' });
  for (const answer of [result('c1', { stdout: 'a' }), result('c1', 'Error: refused')]) {
    const state = follow(plain, answer);
    expect(left(state)).toEqual([]);
    expect(state.calls).toEqual({});
  }
  expect(left(follow(...gate.map((entry) => ({ ...entry, isSidechain: true }))))).toEqual(
    [],
  );
});

test('watches, agents and workflows are told apart, and an event of a watch is not its end', () => {
  const state = follow(
    call('w', 'Monitor', { description: 'Stages', command: 'tail -f log' }),
    result('w', { taskId: 'watch', timeoutMs: 60_000, persistent: false }),
    call('a', 'Agent', { description: 'Read the docs' }),
    result('a', { isAsync: true, status: 'async_launched', agentId: 'agent' }),
    call('f', 'Workflow', { name: 'review' }),
    result('f', { status: 'async_launched', taskId: 'flow' }),
    { type: 'user', message: { content: notice('watch', '<event>stage 2</event>') } },
  );
  expect(left(state).map(({ id, kind, title }) => [id, kind, title])).toEqual([
    ['watch', 'watch', 'Stages'],
    ['agent', 'agent', 'Read the docs'],
    ['flow', 'workflow', 'review'],
  ]);
  // A watch that saw nothing before its time ran out.
  expect(left(state, START, START + 62_000).map((work) => work.id)).toEqual([
    'agent',
    'flow',
  ]);
});

test('work older than the process that would run it is over', () => {
  expect(left(follow(...gate), START + 1_000)).toHaveLength(1);
  expect(left(follow(...gate), START + 1_001)).toEqual([]);
});

const lines = (...entries: object[]) =>
  entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

test('a conversation is read on from where the last reading stopped, whole lines only', () => {
  const path = join(mkdtempSync('/tmp/stitchmux-ongoing-'), 'talk.jsonl');
  expect(readClaudeBackground(path)).toBeNull();
  const text = lines(...gate);
  writeFileSync(path, text.slice(0, -30));
  expect(readClaudeBackground(path)?.running).toEqual({});
  appendFileSync(path, text.slice(-30));
  expect(Object.keys(readClaudeBackground(path)?.running ?? {})).toEqual(['b1']);
  appendFileSync(path, lines({ type: 'user', message: { content: ended('b1') } }));
  expect(readClaudeBackground(path)?.running).toEqual({});
  // Another conversation in its place owes nothing to the first.
  writeFileSync(`${path}.new`, `${'x'.repeat(5000)}\n${text}`);
  renameSync(`${path}.new`, path);
  expect(Object.keys(readClaudeBackground(path)?.running ?? {})).toEqual(['b1']);
});

test('a long conversation is read in slices, and says nothing until the last', () => {
  const path = join(mkdtempSync('/tmp/stitchmux-ongoing-'), 'long.jsonl');
  writeFileSync(path, `${lines(...gate)}${'x'.repeat(20 * 1024 * 1024)}\n`);
  expect(readClaudeBackground(path)).toBeNull();
  let read = readClaudeBackground(path);
  for (let i = 0; i < 3 && read === null; i++) read = readClaudeBackground(path);
  expect(Object.keys(read?.running ?? {})).toEqual(['b1']);
});

test('the shared transcript index keeps its shape: other versions read it strictly', () => {
  expect(Object.keys(StoredIndexSchema.shape)).not.toContain('background');
});

test('a running session tells what it left running; unread runs are not "none"', () => {
  const m = makeMachine({ stateDir: mkdtempSync('/tmp/stitchmux-ongoing-') });
  const session = makeSession({
    name: 'worker',
    agent: 'claude',
    uuid: crypto.randomUUID(),
  });
  const path = present(conversationFile(m, session), 'conversationFile(m, session)');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines(...gate));
  const work = ongoingWork(m, session, START / 1000, null);
  expect(work.background?.map((item) => item.title)).toEqual(['Run the gate']);
  expect(runsOf(null, 'host-a:worker', [])).toBeNull();
  expect(runsOf(new Map(), 'host-a:worker', [])).toEqual([]);
  // Neither is work nobody could tell: a talk not read to its end, a process of unknown age, a runtime that is silent.
  expect(ongoingWork(m, session, undefined, null).background).toBeNull();
  appendFileSync(path, `${'x'.repeat(40 * 1024 * 1024)}\n`);
  expect(ongoingWork(m, session, START / 1000, null).background).toBeNull();
  const silent = makeSession({
    name: 'other',
    agent: 'codex',
    uuid: crypto.randomUUID(),
  });
  expect(ongoingWork(m, silent, START / 1000, null).background).toBeNull();
});

const agent = (address: string) => ({
  kind: 'agent' as const,
  harness: 'x',
  model: null,
  address,
  title: null,
});
const run = (over: object) =>
  standIn<NodeRunProgress>({
    id: 'a',
    parentId: null,
    admissionId: null,
    status: 'running',
    label: 'gate',
    kind: 'gate',
    project: null,
    pid: 10,
    startedAt: at(60),
    finishedAt: null,
    failedStep: null,
    completedSteps: 2,
    totalSteps: 4,
    steps: ['lint', 'types', 'test', 'pack'].map((name, place) => ({
      ...{ name, number: place + 1, wave: 1, durationMs: null },
      status: place < 2 ? 'passed' : place === 2 ? 'running' : 'pending',
      startedAt: place > 2 ? null : at(60 + place),
      finishedAt: place < 2 ? at(61 + place) : null,
    })),
    actor: agent('host-a:worker'),
    ...over,
  });
const summarize = () =>
  standIn<ReturnType<Parameters<typeof runsByAddress>[3]>>({
    activeStepName: 'test',
    activeChildStep: null,
    completedSteps: 2,
    totalSteps: 4,
    percent: 50,
    estimatedRemainingMs: null,
  });
const seen = (
  runs: NodeRunProgress[],
  queue: object = {},
  now = START + 120_000,
  unplanned: NodeRunFailure[] = [],
) =>
  runsByAddress(
    runs,
    unplanned,
    standIn({ holders: [], waiters: [], ...queue }),
    summarize,
    new Map([[10, ['zshcbunruncheck']]]),
    now,
  ).get('host-a:worker') ?? [];

test('a run belongs to the session that started it, and a run inside another is not a second one', () => {
  const own = seen([
    run({}),
    run({ id: 'b', parentId: 'a' }),
    run({ id: 'c', parentId: 'gone' }),
    run({ id: 'd', status: 'passed' }),
    run({ id: 'e', actor: { kind: 'human', name: 'user' } }),
  ]);
  expect(own.map(({ id, state, percent }) => [id, state, percent])).toEqual([
    ['a', 'running', 50],
    ['c', 'running', 50],
  ]);
});

test('a run in line waits at its place, and one that has a place and no steps has no percent', () => {
  const waiter = {
    ...{
      position: 2,
      label: 'gate',
      kind: 'gate',
      project: null,
      pid: 11,
      waitingSince: at(90),
    },
    actor: agent('host-a:worker'),
  };
  const holder = { ...waiter, id: 'h', pid: 12, label: 'acceptance', admittedAt: at(80) };
  const own = seen([run({ admissionId: 'm' })], {
    holders: [holder, { ...holder, id: 'm', label: 'gate' }],
    waiters: [waiter],
  });
  expect(
    own.map(({ label, state, place, percent }) => [label, state, place, percent]),
  ).toEqual([
    ['gate', 'running', null, 50],
    ['acceptance', 'running', null, null],
    ['gate', 'waiting', 2, null],
  ]);
});

test('a failure is told with its step until it is run again or ten minutes old', () => {
  const failed = run({ status: 'failed', finishedAt: at(100), failedStep: 'lint' });
  expect(
    seen([failed]).map(({ state, step, percent }) => [state, step, percent]),
  ).toEqual([['failed', 'lint', null]]);
  expect(seen([failed], {}, START + 100_000 + 11 * 60_000)).toEqual([]);
  expect(
    seen([failed, run({ id: 'b', startedAt: at(110) })]).map(({ state }) => state),
  ).toEqual(['running']);
  expect(
    seen([
      failed,
      run({ id: 'b', status: 'passed', startedAt: at(110), finishedAt: at(115) }),
    ]),
  ).toEqual([]);
});

test('a run is tied to the background command it was started within, and to no other', () => {
  const behind = (id: string, command: string) => ({
    ...{ id, kind: 'command' as const, title: id, command, startedAt: at(1) },
  });
  const runs = new Map([['host-a:worker', seen([run({})])]]);
  const works = [behind('gate', "bun run 'check'"), behind('watch', 'tail -f gate.log')];
  expect(runsOf(runs, 'host-a:worker', works)?.map((item) => item.workId)).toEqual([
    'gate',
  ]);
  expect(
    runsOf(runs, 'host-a:worker', works.slice(1))?.map((item) => item.workId),
  ).toEqual([null]);
  const processes = new Map([
    [10, { parent: 9, args: 'bun gate.ts' }],
    [9, { parent: 1, args: "zsh -c eval 'cd app\\012bun run check'" }],
  ]);
  expect(commandsAbove(10, processes)).toEqual(['bungatets', 'zshcevalcdappbunruncheck']);
});

test('the terminal screen says what goes on, a run in the line of its command', () => {
  const base = seen([run({})]).map(({ within: _, ...item }) => ({
    ...item,
    workId: 'gate',
  }))[0];
  if (!base) throw new Error('no run');
  const work = {
    releases: [],
    background: [
      {
        id: 'gate',
        kind: 'command' as const,
        title: 'Gate',
        command: 'x',
        startedAt: at(1),
      },
      {
        id: 'watch',
        kind: 'watch' as const,
        title: 'Stages',
        command: 'y',
        startedAt: at(1),
      },
    ],
    runs: [
      base,
      {
        ...base,
        id: 'l',
        state: 'failed' as const,
        step: 'lint',
        label: 'quality',
        workId: null,
      },
    ],
  };
  expect(
    ongoingLines(work).map((line) => [line.title, line.figures, line.failed]),
  ).toEqual([
    ['quality', 'failed at lint', true],
    ['Gate', 'test · 2/4 · 50%', false],
    ['Stages', '', false],
  ]);
  const idle = { running: true, isWorking: false, lastMessage: null };
  expect(deriveStatus({ ...idle, ongoing: ongoingLabel(work) })).toMatchObject({
    label: 'gate 50% +1',
    presence: 'working',
    active: true,
  });
  const waiting = {
    ...base,
    id: 'q',
    state: 'waiting' as const,
    place: 2,
    percent: null,
    workId: null,
  };
  expect(ongoingLabel({ releases: [], background: [], runs: [waiting] })).toBe(
    'waits, no. 2',
  );
  expect(ongoingLabel({ releases: [], background: [], runs: [waiting, base] })).toBe(
    'gate 50% +1',
  );
  expect(ongoingLabel({ ...work, runs: null })).toBe('Gate +1');
  expect(
    ongoingLabel({ releases: [], background: null, runs: [{ ...base, percent: null }] }),
  ).toBe('gate');
  expect(ongoingLabel({ releases: [], background: null, runs: null })).toBeNull();
  const own = { ...base, label: 'shop-gate', project: 'shop' };
  expect(ongoingLabel({ releases: [], background: [], runs: [own] })).toBe('gate 50%');
  const long = { ...base, label: 'storefront-acceptance' };
  expect(ongoingLabel({ releases: [], background: [], runs: [long] })).toEndWith(' 50%');
  // A failure alone is over.
  expect(
    ongoingLabel({ releases: [], background: [], runs: work.runs.slice(1) }),
  ).toBeNull();
  expect(deriveStatus({ ...idle, ongoing: null }).presence).toBe('idle');
});

test('a run without a plan that failed is told too, until it is run again', () => {
  const failure = {
    ...{
      id: 'u',
      label: 'deploy',
      kind: null,
      project: null,
      cwd: null,
      status: 'failed' as const,
    },
    ...{ startedAt: at(90), finishedAt: at(100), durationMs: 10_000 },
    actor: agent('host-a:worker'),
  };
  const told = (runs: NodeRunProgress[], ...unplanned: NodeRunFailure[]) =>
    seen(runs, {}, START + 120_000, unplanned).map(({ id, state, step }) => [
      id,
      state,
      step,
    ]);
  expect(told([], failure)).toEqual([['u', 'failed', null]]);
  expect(told([], failure, { ...failure, id: 'v', startedAt: at(105) })).toEqual([
    ['v', 'failed', null],
  ]);
  expect(told([run({ label: 'deploy', startedAt: at(105) })], failure)).toEqual([
    ['a', 'running', 'test'],
  ]);
});

const planned = (from: string | null, to: string | null = null) => ({
  ...{ startedAt: from, finishedAt: to, durationMs: null },
});
const stages: NodePublication['stages'] = [
  { name: 'check', number: 1, status: 'passed', ...planned(at(10), at(30)) },
  { name: 'build', number: 2, status: 'unrecorded', ...planned(null) },
  { name: 'ci', number: 3, status: 'running', ...planned(at(40)) },
  { name: 'npm', number: 4, status: 'pending', ...planned(null) },
];
const publication = (over: Partial<NodePublication> = {}): NodePublication => ({
  ...{ invocationId: 'r1', projectId: 'shop', registry: 'npm', packageName: 'shop' },
  ...{
    version: '1.2.0',
    tag: 'v1.2.0',
    sha: 'abc',
    attemptNumber: 1,
    publisher: 'alive',
  },
  ...{
    state: 'running',
    stage: 'ci',
    plannedStages: ['check', 'build', 'ci', 'npm'],
    stages,
  },
  ...{ completedStages: 2, startedAt: at(10), stageStartedAt: at(40), updatedAt: at(40) },
  ...{ finishedAt: null, expectedFinishAt: at(500), detail: null, mirrors: [] },
  actor: agent('host-a:worker'),
  ...over,
});
const releases = (...all: NodePublication[]) =>
  releasesByAddress(all).get('host-a:worker') ?? [];

test('a release belongs to the session that conducts it, with its stage and no invented percent', () => {
  expect(releases(publication())).toEqual([
    {
      ...{
        id: 'r1',
        label: 'shop 1.2.0',
        kind: 'release',
        project: 'shop',
        state: 'running',
      },
      ...{
        place: null,
        startedAt: at(10),
        finishedAt: null,
        step: 'ci',
        completedSteps: 2,
      },
      ...{ totalSteps: 4, percent: null, expectedAt: at(500), workId: null },
      steps: [
        { name: 'check', state: 'passed', startedAt: at(10), finishedAt: at(30) },
        { name: 'build', state: 'unrecorded', startedAt: null, finishedAt: null },
        { name: 'ci', state: 'running', startedAt: at(40), finishedAt: null },
        { name: 'npm', state: 'pending', startedAt: null, finishedAt: null },
      ],
    },
  ]);
  expect(releases(publication({ actor: null }))).toEqual([]);
  expect(releases(publication({ actor: agent('host-a:other') }))).toEqual([]);
  expect(releases(publication({ state: 'verified', finishedAt: at(90) }))).toEqual([]);
  // Its beginning is older than the journal read: the first moment known stands for it.
  expect(releases(publication({ startedAt: null }))[0]?.startedAt).toBe(at(40));
});

test('a run and a release tell every step of their plan', () => {
  const states = (told: SessionRun | undefined) =>
    told?.steps?.map((step) => step.state).join(' ');
  const [going] = seen([run({})]);
  expect(going?.steps?.map((step) => [step.name, step.state, step.startedAt])).toEqual([
    ['lint', 'passed', at(60)],
    ['types', 'passed', at(61)],
    ['test', 'running', at(62)],
    ['pack', 'pending', null],
  ]);
  // It was gone without a word: the stage it was at goes on no more.
  expect(states(releases(publication({ state: 'aborted' }))[0])).toBe(
    'passed unrecorded failed pending',
  );
  const long = Array.from({ length: 70 }, (_, place) => ({
    ...{ name: `stage-${place}`, number: place + 1, status: 'pending' as const },
    ...planned(null),
  }));
  const [many] = releases(
    publication({
      plannedStages: long.map(({ name }) => name),
      stages: long,
      stage: 'stage-3',
    }),
  );
  expect([many?.steps?.length, many?.totalSteps]).toEqual([64, 70]);
  expect(SessionRunSchema.safeParse(many).success).toBe(true);
});

test('a long command is cut where it says so, within what the contract takes', () => {
  expect(cutCommand('bun test')).toBe('bun test');
  const cut = cutCommand('x'.repeat(5_000));
  expect(cut.endsWith('x…')).toBe(true);
  expect(BackgroundWorkSchema.shape.command.safeParse(cut).success).toBe(true);
});

test('a release that stopped is told until the next attempt at the same package', () => {
  const failed = publication({ state: 'failed', finishedAt: at(60) });
  const gone = publication({ state: 'aborted' });
  const states = (...all: NodePublication[]) =>
    releases(...all).map(({ id, state, step, finishedAt }) => [
      id,
      state,
      step,
      finishedAt,
    ]);
  expect(states(failed)).toEqual([['r1', 'failed', 'ci', at(60)]]);
  expect(states(gone)).toEqual([['r1', 'failed', 'ci', null]]);
  const next = publication({ invocationId: 'r2', startedAt: at(70), stage: 'check' });
  expect(states(next, failed)).toEqual([['r2', 'running', 'check', null]]);
  // An attempt at another package says nothing of this one.
  expect(states(publication({ ...next, packageName: 'cart' }), failed)).toHaveLength(2);
  expect(states({ ...next, state: 'verified' }, failed)).toEqual([]);
});

test('the terminal screen puts a release before the runs it consists of', () => {
  const work = {
    releases: releases(publication()),
    runs: seen([run({})]).map(({ within: _, ...item }) => ({ ...item, workId: null })),
    background: [
      {
        id: 'w',
        kind: 'watch' as const,
        title: 'Release',
        command: null,
        startedAt: at(1),
      },
    ],
  };
  expect(ongoingLabel(work)).toBe('release 1.2.0 3/4 +2');
  expect(ongoingLines(work).map((line) => [line.title, line.figures])).toEqual([
    ['Release shop 1.2.0', 'ci · 3/4'],
    ['gate', 'test · 2/4 · 50%'],
    ['Release', ''],
  ]);
  const other = releases(publication({ packageName: 'cart' }));
  expect(ongoingLabel({ ...work, releases: other })).toBe('release cart 1… 3/4 +2');
  const stopped = releases(publication({ state: 'failed', finishedAt: at(60) }));
  expect(ongoingLabel({ releases: stopped, runs: [], background: [] })).toBeNull();
  expect(ongoingLines({ releases: stopped, runs: [], background: [] })[0]).toMatchObject({
    figures: 'failed at ci',
    failed: true,
  });
});
