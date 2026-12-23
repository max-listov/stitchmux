import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  expectedSelection,
  menuFingerprint,
  navigationKey,
} from '../agent/claude/menuStep.ts';
import { liveFrame, terminalMenu } from '../agent/claude/prompts.ts';
import { withSessionRegistryLock } from '../session/registryLock.ts';
import type { MachineConfig, ManagedPeer } from '../types.ts';
import { refusals } from './schema/refusals.ts';
import {
  TerminalPromptReceiptSchema,
  type TerminalPromptRespondSchema,
} from './schema/terminalPrompt.ts';
import { controlTarget } from './target.ts';
import { TerminalPane } from './terminalPane.ts';

/** The menu on screen now; a screen whose footer belongs to a frame drawn over is not one. */
const menuOf = (text: string) => {
  const frame = liveFrame(text);
  return frame === null ? null : terminalMenu(frame);
};

/** A client that knows only the startup menus still reads a permission, and can answer it. */
function onWire(menu: ReturnType<typeof menuOf>) {
  if (menu === null) return null;
  const { kind, ...rest } = menu;
  return { ...rest, kind: kind === 'permission' ? ('unrecognised' as const) : kind };
}

type Observation = {
  id: string;
  pane: string;
  generation: string;
  fingerprint: string;
  expires: number;
  consumed: boolean;
};

/** One short-lived, single-use observation per exact session. Terminal input is not a provider CAS. */
export class TerminalPrompts {
  private observations = new Map<string, Observation>();
  constructor(private m: MachineConfig) {}
  async read(target: ManagedPeer) {
    const pane = await TerminalPane.of(this.m, target);
    const generation = await pane.generation();
    const text = await pane.capture();
    if (generation !== (await pane.generation()))
      throw refusals.errors.STALE_PROMPT({
        message: 'The terminal changed during observation',
      });
    const menu = onWire(menuOf(text));
    const now = Date.now();
    for (const [key, value] of this.observations)
      if (!value.consumed && value.expires <= now) this.observations.delete(key);
    const previous = this.observations.get(target.threadId);
    if (
      previous &&
      previous.pane === pane.id &&
      previous.generation === generation &&
      previous.fingerprint === menuFingerprint(text)
    ) {
      return {
        target,
        menu,
        observationId: previous.consumed ? null : previous.id,
        expiresAt: previous.consumed ? null : new Date(previous.expires).toISOString(),
      };
    }
    this.observations.delete(target.threadId);
    if (!menu?.options.length)
      return { target, menu, observationId: null, expiresAt: null };
    if (this.observations.size >= 256)
      throw refusals.errors.CAPACITY({
        message: 'Terminal observation capacity reached',
      });
    const observation = {
      id: randomUUID(),
      pane: pane.id,
      generation,
      fingerprint: menuFingerprint(text),
      expires: now + 30_000,
      consumed: false,
    };
    this.observations.set(target.threadId, observation);
    return {
      target,
      menu,
      observationId: observation.id,
      expiresAt: new Date(observation.expires).toISOString(),
    };
  }
  async respond(input: z.infer<typeof TerminalPromptRespondSchema>, signal: AbortSignal) {
    return withSessionRegistryLock(this.m, async () => {
      const { target } = input;
      const observation = this.observations.get(target.threadId);
      const stale = () =>
        refusals.errors.STALE_PROMPT({
          message: 'Read the current terminal menu before responding',
        });
      if (
        !observation ||
        observation.consumed ||
        observation.id !== input.observationId ||
        observation.expires <= Date.now()
      )
        throw stale();
      const pane = await TerminalPane.of(this.m, target);
      if (
        pane.id !== observation.pane ||
        (await pane.generation()) !== observation.generation
      )
        throw stale();
      return pane.held(async () => {
        for (let step = 0; step < 20; step++) {
          signal.throwIfAborted();
          controlTarget(this.m, target);
          if ((await pane.generation()) !== observation.generation) throw stale();
          const text = await pane.capture();
          const menu = menuOf(text);
          if (
            menuFingerprint(text) !== observation.fingerprint ||
            !menu ||
            menu.selected === null
          )
            throw stale();
          const desired = menu.options.findIndex((o) => o.id === input.optionId);
          if (desired < 0)
            throw refusals.errors.INVALID_OPTION({
              message: 'The menu does not offer that option',
            });
          observation.consumed = true;
          const key = navigationKey(menu.selected, desired);
          await pane.press(key);
          if (key === 'Enter')
            return TerminalPromptReceiptSchema.parse({ ...input, outcome: 'submitted' });
          // Wait for this single navigation key to render; never repeat it against the old selection.
          const deadline = Date.now() + 1_000;
          let moved = false;
          while (Date.now() < deadline) {
            signal.throwIfAborted();
            await Bun.sleep(20);
            const next = await pane.capture();
            const nextMenu = menuOf(next);
            if (menuFingerprint(next) !== observation.fingerprint || !nextMenu)
              throw stale();
            // Exactly one option nearer: a jump, a wrap past the end or an unrelated change is not
            // the key's doing, and pressing again from there would be navigating a menu we lost.
            if (nextMenu.selected === expectedSelection(menu.selected, key)) {
              moved = true;
              break;
            }
            if (nextMenu.selected !== menu.selected) throw stale();
          }
          if (!moved)
            throw refusals.errors.PROMPT_UNCONFIRMED({
              message: 'Terminal selection did not advance',
            });
        }
        throw refusals.errors.PROMPT_UNCONFIRMED({
          message: 'Terminal navigation budget exhausted',
        });
      });
    });
  }
}
