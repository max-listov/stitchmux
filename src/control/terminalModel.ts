import type { z } from 'zod';
import {
  type ModelPicker,
  modelConfirmation,
  modelPicker,
} from '../agent/claude/modelPicker.ts';
import { inspectChatPane, scanPane } from '../agent/claude/pane.ts';
import type { MachineConfig } from '../types.ts';
import { stripAnsi } from '../util/ansi.ts';
import { refusals } from './schema/refusals.ts';
import {
  TerminalModelReceiptSchema,
  type TerminalModelSchema,
} from './schema/terminalPrompt.ts';
import { TerminalPane } from './terminalPane.ts';

/** More rows than any picker has: a cursor that has not found the name by then goes round. */
const STEPS = 40;
const DRAW_MS = 3_000;
const POLL_MS = 40;
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Claude is between turns, and nobody has begun to write. */
async function composerIsFree(pane: TerminalPane, signal: AbortSignal): Promise<void> {
  // The spinner has blank frames, so one look without it proves nothing.
  for (let look = 0; look < 3; look++) {
    signal.throwIfAborted();
    if (look > 0) await Bun.sleep(120);
    const styled = await pane.capture(true);
    const { state, reason } = inspectChatPane(styled);
    if (state === 'menu')
      throw refusals.errors.MENU_OPEN({ message: 'Claude is asking something' });
    if (state === 'input-busy')
      throw refusals.errors.PRECONDITION_FAILED({
        message: 'There is unsent text in the composer of the terminal',
      });
    if (state !== 'deliverable')
      throw refusals.errors.PRECONDITION_FAILED({ message: reason });
    if (scanPane(stripAnsi(styled)).state === 'working')
      throw refusals.errors.PRECONDITION_FAILED({
        message: 'The model is changed between turns: Claude is working now',
      });
  }
}

const composerShown = (screen: string): boolean =>
  ['deliverable', 'input-busy'].includes(inspectChatPane(screen).state);

/** What Claude wrote under the last `/model`. */
function modelAnswer(screen: string): string | null {
  const lines = screen.split('\n');
  const command = lines.findLastIndex((line) => /^❯\s\/model\s*$/.test(line));
  return lines[command + 1]?.match(/^\s*⎿\s+(\S.*?)\s*$/)?.[1] ?? null;
}

/**
 * Change the model of one running terminal session, and of no other: the choice made in Claude's own
 * picker for this session only. A key is pressed only on a screen that shows what it will do.
 */
export async function chooseTerminalModel(
  m: MachineConfig,
  input: z.infer<typeof TerminalModelSchema>,
  signal: AbortSignal,
) {
  const pane = await TerminalPane.of(m, input.target);
  const generation = await pane.generation();
  const wanted = input.effort?.toLowerCase();

  /** Waits for the screen a key leads to; the pane must still be the same process. */
  async function drawn<T>(read: (screen: string) => T | null, what: string): Promise<T> {
    const deadline = Date.now() + DRAW_MS;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      await Bun.sleep(POLL_MS);
      const seen = read(await pane.capture());
      if (seen !== null) return seen;
    }
    throw refusals.errors.PROMPT_UNCONFIRMED({ message: `Claude did not show ${what}` });
  }
  const picker = (changed: (now: ModelPicker) => boolean) =>
    drawn((screen) => {
      const now = modelPicker(screen);
      return now !== null && changed(now) ? now : null;
    }, 'its choice of models');

  await composerIsFree(pane, signal);
  return pane.held(async () => {
    // Anything typed since is ours to append to no more.
    await composerIsFree(pane, signal);
    await pane.press('-l', '/model');
    await drawn(
      (screen) => (/^❯\s\/model\s*$/m.test(screen) ? true : null),
      'the command',
    );
    await pane.press('Enter');
    try {
      let at = await picker(() => true);
      const seen = new Set<string>();
      for (let step = 0; at.name !== input.model; step++) {
        const row = at.name ?? `more models, ${at.folded ? 'folded' : 'shown'}`;
        if (step >= STEPS || seen.has(row))
          throw refusals.errors.INVALID_OPTION({
            message: `Claude does not offer ${input.model} in this session`,
          });
        seen.add(row);
        await pane.press(at.folded ? 'Enter' : 'Down');
        at = await picker((now) => now.name !== at.name || now.folded !== at.folded);
      }
      while (wanted !== undefined && at.effort?.toLowerCase() !== wanted) {
        const before = at.effort;
        const here = LEVELS.indexOf(before?.toLowerCase() ?? '');
        const there = LEVELS.indexOf(wanted);
        if (here < 0 || there < 0)
          throw refusals.errors.INVALID_OPTION({
            message: `${input.model} does not offer ${input.effort} effort`,
          });
        await pane.press(there > here ? 'Right' : 'Left');
        at = await picker((now) => now.effort !== null && now.effort !== before);
        // A level the model leaves out is stepped over.
        const now = LEVELS.indexOf(at.effort?.toLowerCase() ?? '');
        if (
          now < 0 ||
          (there > here ? now > there || now < here : now < there || now > here)
        )
          throw refusals.errors.INVALID_OPTION({
            message: `${input.model} does not offer ${input.effort} effort`,
          });
      }
      if ((await pane.generation()) !== generation)
        throw refusals.errors.STALE_PROMPT({ message: 'The terminal changed meanwhile' });
      await pane.press('-l', 's');
      const asked = await drawn(
        (screen) =>
          modelPicker(screen) !== null
            ? null
            : (modelConfirmation(screen) ?? (composerShown(screen) ? '' : null)),
        'what became of the choice',
      );
      const isDefault = input.model.startsWith('Default');
      if (asked !== '') {
        if (asked !== input.model && !isDefault)
          throw refusals.errors.PROMPT_UNCONFIRMED({
            message: `Claude asked about ${asked}`,
          });
        await pane.press('Enter');
      }
      const said = await drawn((screen) => {
        const line = composerShown(screen) ? modelAnswer(screen) : null;
        return line !== null && (isDefault || line.includes(input.model)) ? line : null;
      }, 'that the model was changed');
      if (!said.includes('for this session only'))
        throw refusals.errors.PROMPT_UNCONFIRMED({ message: said });
      return TerminalModelReceiptSchema.parse({ ...input, said });
    } catch (error) {
      // Whatever stopped it, a picker of ours is not left open over the composer.
      const screen = await pane.capture().catch(() => '');
      if (modelPicker(screen) !== null || modelConfirmation(screen) !== null)
        await pane.press('Escape').catch(() => {
          // the refusal below is what the caller needs
        });
      throw error;
    }
  });
}
