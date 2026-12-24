import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { interruptTerminalTurn } from '../src/control/terminalInterrupt.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { tmuxArgv } from '../src/tmux/argv.ts';
import { capturePane, newTmuxSession } from '../src/tmux/tmux.ts';
import { run } from '../src/util/spawn.ts';
import { makeMachine, makePeer, makeSession } from './helpers.ts';

async function interrupt(mode: string) {
  const root = mkdtempSync('/tmp/stitchmux-stop-');
  const m = makeMachine({
    stateDir: root,
    rcPrefix: 'host-a',
    tmuxBin: Bun.which('tmux'),
    tmuxSocket: `stop-${crypto.randomUUID()}`,
  });
  const session = makeSession({ name: 'worker', dir: root });
  const log = join(root, 'keys');
  writeFileSync(log, '');
  await writeSessionsUnlocked(m, [session]);
  await newTmuxSession(m, session.name, root, [
    process.execPath,
    join(import.meta.dir, 'fixtures/runningTurn.ts'),
    log,
    mode,
  ]);
  try {
    const signal = AbortSignal.timeout(15_000);
    const drawn = mode === 'menu' ? 'proceed' : 'bypass';
    while (!(await capturePane(m, session.name, 20)).includes(drawn)) {
      signal.throwIfAborted();
      await Bun.sleep(20);
    }
    const answer = await interruptTerminalTurn(m, { target: makePeer() }, signal).then(
      ({ outcome }) => outcome,
      (error) => String(error.code),
    );
    const inputOff = await run(
      tmuxArgv(m, 'display-message', '-p', '-t', session.name, '#{pane_input_off}'),
    );
    return {
      answer,
      presses: readFileSync(log, 'utf8').split('\n').filter(Boolean),
      inputOff: inputOff.stdout.trim(),
    };
  } finally {
    await run(tmuxArgv(m, 'kill-server'));
    rmSync(root, { recursive: true, force: true });
  }
}
const ESCAPE = JSON.stringify('\x1b');

test.each([
  ['running', 'interrupted', 1],
  // What waited in the queue takes the first press.
  ['queued', 'interrupted', 2],
  // Nothing is pressed where Escape would mean something else.
  ['idle', 'PRECONDITION_FAILED', 0],
  ['menu', 'MENU_OPEN', 0],
  ['stubborn', 'PROMPT_UNCONFIRMED', 3],
])(
  'a %s session answers a stop with %s after %i presses',
  async (mode, answer, count) => {
    expect(await interrupt(mode)).toEqual({
      answer,
      presses: Array.from({ length: count }, () => ESCAPE),
      inputOff: '0',
    });
  },
);
