import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { render } from 'ink';
import { retiredNotice } from '../src/commands/retired.ts';
import {
  loadSessions,
  updateSessionUuid,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import { App, type Intent, type Launcher } from '../src/tui/App.tsx';
import type { Outcome } from '../src/tui/actions.ts';
import { type DashboardMemory, openMemory } from '../src/tui/dashboard/memory.ts';
import type { MachineConfig } from '../src/types.ts';
import { stripAnsi } from '../src/util/ansi.ts';
import { standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

/** The real dashboard over a registry of its own, in a terminal of a chosen size. */

const KEY = {
  home: '\x1b[H',
  down: '\x1b[B',
  left: '\x1b[D',
  enter: '\r',
  escape: '\x1b',
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

class FakeOut extends EventEmitter {
  frame = '';
  first: string | null = null;
  readonly isTTY = true;
  readonly destroyed = false;
  readonly writableEnded = false;
  readonly writable = true;
  readonly writableLength = 0;
  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    super();
  }
  write = (data: string | Uint8Array): boolean => {
    const text = String(data);
    // Mode switches are written straight to the terminal; a frame is what has text in it.
    if (text.startsWith('\x1b[?') || stripAnsi(text).trim() === '') return true;
    this.frame = stripAnsi(text);
    this.first ??= this.frame;
    return true;
  };
}

class FakeIn extends EventEmitter {
  readonly isTTY = true;
  private data: string | null = null;
  setEncoding = () => this;
  setRawMode = () => this;
  resume = () => this;
  pause = () => this;
  ref = () => this;
  unref = () => this;
  read(): string | null {
    const { data } = this;
    this.data = null;
    return data;
  }
  press(data: string): void {
    this.data = data;
    this.emit('readable');
    this.emit('data', Buffer.from(data));
  }
}

async function machine(): Promise<MachineConfig> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dashboard-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const m = makeMachine({ stateDir: dir, tmuxSocket: `dashboard-${process.pid}` });
  const session = (name: string, folder: string, over: object = {}) =>
    makeSession({ name, dir: join(dir, folder), uuid: crypto.randomUUID(), ...over });
  await writeSessionsUnlocked(m, [
    session('alpha-one', 'alpha'),
    session('alpha-two', 'alpha', { agent: 'codex' }),
    session('beta-one', 'beta'),
    session('beta-old', 'beta', { archived: true }),
  ]);
  return m;
}

/** An agent that comes up when the test says so. */
function launcher() {
  const asked: string[] = [];
  let finish: (outcome: Outcome) => void = () => {
    throw new Error('nothing is being brought up');
  };
  const pending = (what: string): Promise<Outcome> => {
    asked.push(what);
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const launch: Launcher = {
    bringUp: (_m, name) => pending(name),
    create: (_m, name, _dir, agent) => pending(`new ${agent} ${name}`),
  };
  return {
    asked,
    launch,
    up: () => finish({ ok: true, text: 'started' }),
    fail: (text: string) => finish({ ok: false, text }),
  };
}

function open(
  m: MachineConfig,
  memory: DashboardMemory,
  cols = 140,
  rows = 30,
  launch: Launcher = launcher().launch,
) {
  const stdout = new FakeOut(cols, rows);
  const stdin = new FakeIn();
  const intents: Intent[] = [];
  const onIntent = (intent: Intent): void => void intents.push(intent);
  const app = render(<App {...{ m, memory, onIntent, launcher: launch }} />, {
    stdout: standIn<NodeJS.WriteStream>(stdout),
    stdin: standIn<NodeJS.ReadStream>(stdin),
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const close = (): void => {
    app.unmount();
    app.cleanup();
  };
  cleanups.push(close);
  const until = async (what: string, holds: () => boolean): Promise<void> => {
    const deadline = Date.now() + 8_000;
    while (!holds()) {
      if (Date.now() > deadline)
        throw new Error(`${what} never happened:\n${stdout.frame}`);
      await Bun.sleep(10);
    }
  };
  return {
    intents,
    close,
    frame: () => stdout.frame,
    first: () => stdout.first,
    shows: (text: string) => until(`"${text}"`, () => stdout.frame.includes(text)),
    hides: (text: string) => until(`no "${text}"`, () => !stdout.frame.includes(text)),
    until,
    press: (...keys: string[]) => {
      for (const key of keys) stdin.press(key);
    },
  };
}

test('three words and enter open the one session they name', async () => {
  const m = await machine();
  const agent = launcher();
  const screen = open(m, openMemory(m), 140, 30, agent.launch);
  await screen.shows('alpha-one');
  screen.press('/');
  await screen.shows('name, project, @profile');
  // All in one breath: a letter that waits for the previous one to be drawn is a letter lost.
  screen.press(...'beta claude stopped', KEY.enter);
  await screen.hides('alpha-one');
  await screen.shows('1 of 3');
  await screen.shows('start & open');
  screen.press(KEY.enter, KEY.enter);
  // The list stays while the session comes up, and says so; a second Enter does not start it twice.
  await screen.shows('starting beta-one…');
  expect(screen.frame()).toContain('1 of 3');
  expect([screen.intents, agent.asked]).toEqual([[], ['beta-one']]);
  agent.up();
  await screen.until('an intent', () => screen.intents.length > 0);
  expect(screen.intents).toEqual([{ type: 'attach', name: 'beta-one' }]);
});

test('a session that came up does not pull in a reader who stopped waiting for it', async () => {
  const m = await machine();
  for (const leave of [KEY.escape, KEY.down, '/']) {
    const agent = launcher();
    const screen = open(m, openMemory(m), 140, 30, agent.launch);
    await screen.shows('alpha-one');
    screen.press('5');
    await screen.shows('[5 Flat]');
    screen.press(KEY.enter);
    await screen.shows('starting alpha-one…');
    screen.press(leave);
    await Bun.sleep(100);
    agent.up();
    if (leave === '/') screen.press(KEY.escape);
    await screen.shows('alpha-one is up: enter opens it');
    expect(screen.intents).toEqual([]);
    screen.close();
  }
});

test('a search typed faster than it is read is the same search, and stray text is no command', async () => {
  const m = await machine();
  const agent = launcher();
  const screen = open(m, openMemory(m), 140, 30, agent.launch);
  await screen.shows('alpha-one');
  screen.press('sD\r');
  screen.press('/beta claude\r');
  await screen.shows('/beta claude');
  await screen.hides('alpha-one');
  screen.press(KEY.enter);
  await screen.shows('starting beta-one…');
  expect(agent.asked).toEqual(['beta-one']);
});

test('keys typed ahead of the frame each act on what the one before has left', async () => {
  const m = await machine();
  const agent = launcher();
  const screen = open(m, openMemory(m), 140, 30, agent.launch);
  await screen.shows('alpha-one');
  screen.press('5');
  await screen.shows('[5 Flat]');
  // One read, as a terminal hands over keys pressed while the last frame was being drawn. Home
  // belongs to the conversation Tab has moved to, and Enter to the session the arrows have reached.
  screen.press(`${KEY.down}\t${KEY.home}\t${KEY.down}${KEY.enter}`);
  await screen.shows('starting beta-one…');
  expect(agent.asked).toEqual(['beta-one']);
});

test('a session that did not come up says why, in the list and on its own row', async () => {
  const m = await machine();
  const agent = launcher();
  const screen = open(m, openMemory(m), 140, 30, agent.launch);
  await screen.shows('alpha-one');
  screen.press('5');
  await screen.shows('[5 Flat]');
  screen.press(KEY.down);
  await screen.shows('stitchmux attach alpha-two');
  screen.press(KEY.enter);
  await screen.shows('starting alpha-two…');
  agent.fail('the agent exited at once');
  await screen.shows('the agent exited at once');
  expect(screen.frame()).toContain('stitchmux attach alpha-two');
  expect(screen.intents).toEqual([]);
});

test('a new session is created without leaving the list, then opened', async () => {
  const m = await machine();
  const agent = launcher();
  const screen = open(m, openMemory(m), 140, 30, agent.launch);
  await screen.shows('alpha-one');
  screen.press('n');
  await screen.shows('new session');
  screen.press(...'fresh', '\t');
  await screen.shows('codex in ');
  screen.press(KEY.enter);
  await screen.shows('creating fresh…');
  expect(agent.asked).toEqual(['new codex fresh']);
  agent.up();
  await screen.until('an intent', () => screen.intents.length > 0);
  expect(screen.intents).toEqual([{ type: 'attach', name: 'fresh' }]);
});

test('coming back finds the same session under the cursor, in another conversation or gone', async () => {
  const m = await machine();
  const memory = openMemory(m);
  const first = open(m, memory);
  await first.shows('alpha-one');
  first.press('5');
  await first.shows('[5 Flat]');
  first.press(KEY.down);
  await first.shows('stitchmux attach alpha-two');
  first.close();
  // The very first frame is the list as it was left, not an empty screen that fills in later.
  await updateSessionUuid(m, 'alpha-two', crypto.randomUUID());
  const again = open(m, memory);
  await again.shows('stitchmux attach alpha-two');
  expect(again.first()).toContain('stitchmux attach alpha-two');
  await Bun.sleep(300);
  expect(again.frame()).toContain('stitchmux attach alpha-two');
  again.close();
  await writeSessionsUnlocked(
    m,
    loadSessions(m).filter((session) => session.name !== 'alpha-two'),
  );
  const later = open(m, memory);
  await later.shows('stitchmux attach beta-one');
});

test('groupings, folds and the archive answer their keys', async () => {
  const m = await machine();
  const screen = open(m, openMemory(m));
  await screen.shows('[1 Project]');
  await screen.shows('1 archived (h)');
  expect(screen.frame()).not.toContain('beta-old');
  screen.press('h');
  await screen.shows('beta-old');
  screen.press('3');
  await screen.shows('[3 Harness]');
  await screen.shows('▼ ✻ codex');
  screen.press(' ');
  await screen.shows('▶ ✳ claude');
  await screen.hides('├─ ✳ alpha-one');
});

test('the screen comes back as it was left, and the grouping outlives the command', async () => {
  const m = await machine();
  const memory = openMemory(m);
  const first = open(m, memory);
  await first.shows('alpha-one');
  first.press('5');
  await first.shows('[5 Flat]');
  first.press(KEY.down);
  await first.shows('stitchmux attach alpha-two');
  first.close();

  const again = open(m, memory);
  await again.shows('stitchmux attach alpha-two');
  expect(again.frame()).toContain('[5 Flat]');
  again.close();

  expect(JSON.parse(readFileSync(join(m.stateDir, 'dashboard.json'), 'utf8'))).toEqual({
    grouping: 'flat',
    inspector: true,
  });
  const later = openMemory(m);
  expect(later.grouping).toBe('flat');
  expect(later.selected).toBeNull();
});

test('a destructive key asks first, and no is no', async () => {
  const m = await machine();
  const screen = open(m, openMemory(m));
  await screen.shows('alpha-one');
  screen.press('5');
  await screen.shows('[5 Flat]');
  screen.press('D');
  await screen.shows('remove alpha-one?');
  screen.press('n');
  await screen.hides('remove alpha-one?');
  expect(screen.frame()).toContain('alpha-one');
});

test('no frame is taller or wider than its terminal, whatever is on it', async () => {
  const m = await machine();
  for (const [cols, rows] of [
    [60, 16],
    [100, 24],
    [140, 30],
    [220, 50],
  ] as const) {
    const screen = open(m, openMemory(m), cols, rows);
    await screen.shows('alpha-one');
    const fits = (): void => {
      const lines = screen.frame().replace(/\n$/, '').split('\n');
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(Math.max(...lines.map((line) => Bun.stringWidth(line)))).toBeLessThanOrEqual(
        cols,
      );
    };
    fits();
    screen.press('?');
    await screen.shows('FIND');
    fits();
    screen.press('?');
    await screen.shows('alpha-one');
    screen.press('5');
    await screen.shows('❯✳ alpha-one');
    screen.press('f');
    await screen.shows('─ conversation');
    fits();
    screen.press(KEY.escape);
    await screen.shows('SESSION');
    screen.close();
  }
});

test('an empty registry says how to begin', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dashboard-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const m = makeMachine({ stateDir: dir, tmuxSocket: `dashboard-${process.pid}` });
  const screen = open(m, openMemory(m));
  await screen.shows('no sessions — n creates one');
  expect(screen.frame()).toContain('nothing selected');
});

test('the removed fullscreen flag names its replacement, bare and with its verb', () => {
  for (const notice of [
    retiredNotice('-f', []),
    retiredNotice('--fullscreen', []),
    retiredNotice('tui', ['-f']),
  ])
    expect(notice).toContain('use instead:  stitchmux\n');
  expect(retiredNotice('restart', ['agent-a', '-f'])).toBeNull();
  expect(retiredNotice('tui', [])).toBeNull();
});
