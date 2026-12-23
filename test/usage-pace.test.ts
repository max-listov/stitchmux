import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdUsage } from '../src/commands/usage.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { appendSession } from '../src/session/registry.ts';
import { USAGE_PACE_MINUTES } from '../src/usage/paceSchema.ts';
import { MachineUsageService } from '../src/usage/summary/service.ts';
import { makeMachine, makeSession } from './helpers.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const MINE = '11111111-1111-4111-8111-111111111111';
const FREE = '22222222-2222-4222-8222-222222222222';

/** One request of a Claude conversation, `minutes` before the moment that is read. */
const request = (
  id: string,
  conversation: string,
  minutes: number,
  input: number,
  model: string,
) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(NOW - minutes * 60_000).toISOString(),
    sessionId: conversation,
    message: { id, model, usage: { input_tokens: input } },
  });

function host(files: Record<string, string[]>) {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-pace-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const projects = join(root, 'claude', 'projects');
  mkdirSync(join(projects, 'a'), { recursive: true });
  for (const [name, lines] of Object.entries(files))
    writeFileSync(join(projects, 'a', `${name}.jsonl`), `${lines.join('\n')}\n`);
  return makeMachine({
    projectsDir: projects,
    codexHome: join(root, 'codex'),
    codexSessionsDir: join(root, 'codex', 'sessions'),
    antigravityDataDir: join(root, 'antigravity'),
    opencodeDataDir: join(root, 'opencode'),
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
  });
}

test('the last hour is told by the minute and by who spent it', async () => {
  const m = host({
    [MINE]: [
      request('old', MINE, 61, 5_000_000, 'claude-opus-5-5'),
      request('a', MINE, 59.5, 1_000_000, 'claude-opus-5-5'),
      request('b', MINE, 0.5, 250_000, 'claude-opus-5-5'),
      request('c', MINE, 0.4, 10, 'invented-model-9'),
    ],
    // A fork carries the requests of its parent along: they are spent once.
    [FREE]: [
      request('b', FREE, 0.5, 250_000, 'claude-opus-5-5'),
      request('d', FREE, 30.5, 500_000, 'claude-opus-5-5'),
    ],
  });
  const service = new MachineUsageService();
  cleanups.push(() => service.close());
  const pace = await service.readPace(
    m,
    [{ name: 'agent-a', provider: 'claude', conversation: MINE }],
    { now: () => NOW },
  );
  expect(pace).toMatchObject({
    machine: 'host-a',
    since: '2026-12-02T09:00:00.000Z',
    until: '2026-12-02T10:00:00.000Z',
    refreshing: false,
    omittedSpenders: 0,
  });
  // $4 a million read.
  const spent = pace.minutes.flatMap(({ costUsd }, at) =>
    costUsd > 0 ? [[at, costUsd]] : [],
  );
  expect(pace.minutes).toHaveLength(USAGE_PACE_MINUTES);
  expect(spent).toEqual([
    [0, 4],
    [29, 2],
    [59, 1],
  ]);
  const [first, second] = pace.spenders;
  expect(pace.spenders).toHaveLength(2);
  expect(first).toMatchObject({
    session: 'agent-a',
    provider: 'claude',
    model: 'claude-opus-5-5',
    // The price of the invented model is not known, which is not the same as nothing.
    unpricedTokens: 10,
    lastAt: '2026-12-02T09:59:36.000Z',
  });
  expect(second).toMatchObject({ session: null, provider: 'claude', unpricedTokens: 0 });
  expect((first?.costUsd ?? 0) + (second?.costUsd ?? 0)).toBe(7);
});

test('an hour without work is sixty empty minutes and nobody', async () => {
  const service = new MachineUsageService();
  cleanups.push(() => service.close());
  const pace = await service.readPace(host({}), [], { now: () => NOW });
  expect(pace.spenders).toEqual([]);
  expect(new Set(pace.minutes.map((minute) => JSON.stringify(minute)))).toEqual(
    new Set(['{"costUsd":0,"tokens":0,"unpricedTokens":0}']),
  );
});

test('the daemon names its own sessions, and passes the question on to another machine', async () => {
  const now = new Date(Date.now() - 1000).toISOString();
  const local = (conversation: string, id: string) =>
    request(id, conversation, 0, 250_000, 'claude-opus-5-5').replace(
      new Date(NOW).toISOString(),
      now,
    );
  const m = {
    ...host({ [MINE]: [local(MINE, 'a')], [FREE]: [local(FREE, 'b')] }),
    fleet: { 'host-b': 'b', 'host-c': 'c' },
  };
  await appendSession(m, makeSession({ name: 'agent-a', dir: '/work', uuid: MINE }));
  const asked: string[][] = [];
  const publisher = new ControlPublisher(m);
  const { server, controls, grantStreams } = createControlServer(
    m,
    publisher,
    undefined,
    () => m,
    undefined,
    {
      runPeer: async (_m, machine, _alias, argv) => {
        asked.push([machine, ...argv]);
        const failed = machine === 'host-c';
        return {
          code: failed ? 1 : 0,
          stdout: failed ? '' : JSON.stringify({ ...here, machine }),
          stderr: failed ? "Unknown option '--pace'" : '',
          transportFailed: false,
          delivery: 'received',
        };
      },
    },
  );
  const client = createControlClient({ socket: controlSocket(m) });
  const here = await client['usage.pace']({});
  try {
    expect(new Set(here.spenders.map(({ session }) => session))).toEqual(
      new Set(['agent-a', null]),
    );
    expect(here.minutes.at(-1)?.costUsd).toBe(2);
    expect((await client['usage.pace']({ machine: 'host-b' })).machine).toBe('host-b');
    expect(asked).toEqual([['host-b', 'stitchmux', 'usage', '--pace', '--json']]);
    await expect(client['usage.pace']({ machine: 'host-c' })).rejects.toThrow(
      /host-c.*older/,
    );
  } finally {
    await client.close();
  }
  // An app is let into what its grant names, and into this machine alone.
  const { token } = await issueAppGrant(m, {
    appId: 'app-all',
    scope: 'all',
    operations: ['usage.pace'],
  });
  const app = createControlClient({ socket: controlSocket(m), grantToken: token });
  try {
    expect((await app['usage.pace']({})).machine).toBe('host-a');
    await expect(app['usage.pace']({ machine: 'host-b' })).rejects.toThrow(
      'its own machine',
    );
  } finally {
    await app.close();
    controls.machineUsage.close();
    grantStreams.close();
    publisher.close();
    await server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
  }
});

test('--pace takes no other question along', async () => {
  const error = spyOn(console, 'error').mockImplementation(() => {});
  cleanups.push(() => error.mockRestore());
  expect(await cmdUsage(['--pace', '--summary'])).toBe(1);
  expect(await cmdUsage(['--pace', '--limit', '3'])).toBe(1);
  expect(error.mock.calls.flat()).toEqual([
    '--pace goes only with --machine and --json',
    '--pace goes only with --machine and --json',
  ]);
});
