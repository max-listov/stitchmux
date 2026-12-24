import type { z } from 'zod';
import { inspectChatPane, scanPane } from '../agent/claude/pane.ts';
import type { MachineConfig } from '../types.ts';
import { stripAnsi } from '../util/ansi.ts';
import { refusals } from './schema/refusals.ts';
import {
  TerminalInterruptReceiptSchema,
  type TerminalPromptReadSchema,
} from './schema/terminalPrompt.ts';
import { TerminalPane } from './terminalPane.ts';

/** The first Escape may only take messages that wait in Claude's queue back into its composer. */
const PRESSES = 3;
const ANSWER_MS = 1_500;
const POLL_MS = 60;

/** Whether a turn runs. The spinner has blank frames, so one look without it proves nothing. */
async function turnRuns(pane: TerminalPane, signal: AbortSignal): Promise<boolean> {
  for (let look = 0; look < 3; look++) {
    signal.throwIfAborted();
    if (look > 0) await Bun.sleep(120);
    const styled = await pane.capture(true);
    if (inspectChatPane(styled).state === 'menu')
      throw refusals.errors.MENU_OPEN({
        message: 'Claude is asking something: answer it, or refuse it there',
      });
    if (scanPane(stripAnsi(styled)).state === 'working') return true;
  }
  return false;
}

/**
 * Stop the turn of one terminal session of Claude, as a person does it there: with Escape. It is
 * pressed only while a turn is seen on the screen. Between turns the same key, pressed twice, opens
 * the list of messages to go back to.
 */
export async function interruptTerminalTurn(
  m: MachineConfig,
  input: z.infer<typeof TerminalPromptReadSchema>,
  signal: AbortSignal,
) {
  const pane = await TerminalPane.of(m, input.target);
  return pane.held(async () => {
    if (!(await turnRuns(pane, signal)))
      throw refusals.errors.PRECONDITION_FAILED({ message: 'No turn is running' });
    for (let press = 0; press < PRESSES; press++) {
      await pane.press('Escape');
      const until = Date.now() + ANSWER_MS;
      while (Date.now() < until) {
        await Bun.sleep(POLL_MS);
        if (!(await turnRuns(pane, signal)))
          return TerminalInterruptReceiptSchema.parse({
            target: input.target,
            outcome: 'interrupted',
          });
      }
    }
    throw refusals.errors.PROMPT_UNCONFIRMED({
      message: 'Claude goes on with its turn',
    });
  });
}
