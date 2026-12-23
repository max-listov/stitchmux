import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { modelConfirmation, modelPicker } from '../src/agent/claude/modelPicker.ts';
import { chooseTerminalModel } from '../src/control/terminalModel.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { tmuxArgv } from '../src/tmux/argv.ts';
import { capturePane, newTmuxSession } from '../src/tmux/tmux.ts';
import { run } from '../src/util/spawn.ts';
import { makeMachine, makePeer, makeSession } from './helpers.ts';

const PICKER = `  Select model
  Your pick is the default for new sessions. For other models, use --model.

    1.  Default (recommended)  Opus 5.6 · For complex work and everyday tasks
  ❯ 2.  Opus 5.6 ✔             For complex work and everyday tasks
    3.  Fable 5.2              For your toughest challenges
    ▸   More models

  ◐ Medium effort (default) ←/→ to adjust

  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel`;

test('the picker is read by the names it draws', () => {
  expect(modelPicker(PICKER)).toEqual({
    name: 'Opus 5.6',
    folded: false,
    effort: 'Medium',
  });
  const first = PICKER.replace('  ❯ 2.', '    2.').replace('    1.', '  ❯ 1.');
  expect(modelPicker(first)?.name).toBe('Default (recommended)');
  const more = PICKER.replace('  ❯ 2.', '    2.').replace('    ▸', '  ❯ ▸');
  expect(modelPicker(more)).toEqual({ name: null, folded: true, effort: null });
  // It was answered: what is under it now is not the picker.
  expect(modelPicker(`${PICKER}\n❯ \n────`)).toBeNull();
  expect(modelPicker('❯ 2.  Opus 5.6')).toBeNull();
});

test('the second question is recognised by the model it names', () => {
  const asks = `${PICKER}\n  Switch model?\n\n  ❯ 1. Yes, switch to Haiku 5.5\n    2. No, go back\n\n  enter to confirm · esc to cancel`;
  expect(modelConfirmation(asks)).toBe('Haiku 5.5');
  expect(
    modelConfirmation(asks.replace('❯ 1.', '  1.').replace('  2. No', '❯ 2. No')),
  ).toBeNull();
  expect(modelConfirmation(PICKER)).toBeNull();
});

type Choice = { model: string; effort?: string };

async function choose(mode: string, choice: Choice) {
  const root = mkdtempSync('/tmp/stitchmux-model-');
  const m = makeMachine({
    stateDir: root,
    rcPrefix: 'host-a',
    tmuxBin: Bun.which('tmux'),
    tmuxSocket: `model-${crypto.randomUUID()}`,
  });
  const session = makeSession({ name: 'worker', dir: root });
  const log = join(root, 'keys');
  writeFileSync(log, '');
  await writeSessionsUnlocked(m, [session]);
  await newTmuxSession(m, session.name, root, [
    process.execPath,
    join(import.meta.dir, 'fixtures/modelPicker.ts'),
    log,
    mode,
  ]);
  try {
    const signal = AbortSignal.timeout(15_000);
    while (!(await capturePane(m, session.name, 20)).includes('bypass')) {
      signal.throwIfAborted();
      await Bun.sleep(20);
    }
    const answer = await chooseTerminalModel(
      m,
      { target: makePeer(), ...choice },
      signal,
    ).then(
      ({ said }) => said,
      (error) => `${error.code}: ${error.message}`,
    );
    await Bun.sleep(100);
    const inputOff = await run(
      tmuxArgv(m, 'display-message', '-p', '-t', session.name, '#{pane_input_off}'),
    );
    return {
      answer,
      keys: readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => z.string().parse(JSON.parse(line))),
      screen: await capturePane(m, session.name, 20),
      inputOff: inputOff.stdout.trim(),
    };
  } finally {
    await run(tmuxArgv(m, 'kill-server'));
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([
  [
    'plain',
    { model: 'Haiku 5.5' },
    'Set model to Haiku 5.5 for this session only with High effort',
  ],
  [
    'confirm',
    { model: 'Fable 5.2', effort: 'low' },
    'Set model to Fable 5.2 for this session only with Low effort',
  ],
  // Folded away, and past the row that unfolds it.
  [
    'plain',
    { model: 'Opus 5.5', effort: 'xhigh' },
    'Set model to Opus 5.5 for this session only with xHigh effort',
  ],
])('a %s session is set to %o for itself alone', async (mode, choice, said) => {
  const { answer, keys, inputOff } = await choose(mode, choice);
  expect(answer).toBe(said);
  // Enter on a model would make it the default of every new session.
  expect(keys).toContain('s');
  expect(inputOff).toBe('0');
});

test.each([
  ['plain', { model: 'Opus 9' }, 'does not offer Opus 9'],
  ['plain', { model: 'Haiku 4.5', effort: 'low' }, 'does not offer low effort'],
])(
  'a %s session asked for %o keeps its model and its composer',
  async (mode, choice, reason) => {
    const { answer, keys, screen, inputOff } = await choose(mode, choice);
    expect(answer).toStartWith('INVALID_OPTION');
    expect(answer).toContain(reason);
    expect(keys).not.toContain('s');
    expect(screen).toContain('Kept model as Opus 5.6');
    expect(inputOff).toBe('0');
  },
);

test.each([
  ['working', 'between turns'],
  ['typed', 'unsent text'],
])('no key is pressed in a session that is %s', async (mode, reason) => {
  const { answer, keys } = await choose(mode, { model: 'Haiku 5.5' });
  expect(answer).toContain(reason);
  expect(keys).toEqual([]);
});
