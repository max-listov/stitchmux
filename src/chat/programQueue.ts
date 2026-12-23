import type { AgentProvider } from '../agent/index.ts';
import {
  capturePaneStyled,
  clientTypingRecently,
  setPaneInputEnabled,
  submitKeys,
} from '../tmux/tmux.ts';
import type { MachineConfig } from '../types.ts';
import { log } from '../util/log.ts';

/**
 * A letter that was typed into a running turn and may stand in the program's own queue.
 *
 * Typing is not reading: Claude Code keeps the text until the running tool ends. A letter that
 * breaks in is followed until the program has let go of it. Kept in memory only, because after a
 * restart of the daemon the letter is where it would have been without this.
 */
const followed = new Map<string, number>();
/** The program draws its queue at once. Later than this, what stands there is somebody else's. */
const FOLLOW_MS = 15_000;
const LOOKS = 5;
const LOOK_EVERY_MS = 300;

type Seen = 'sent' | 'absent' | 'blocked';

async function look(
  m: MachineConfig,
  name: string,
  provider: AgentProvider,
): Promise<Seen> {
  const queue = provider.sendQueued;
  if (queue === undefined) return 'absent';
  if (!queue.waiting(await capturePaneStyled(m, name, 40))) return 'absent';
  if (await clientTypingRecently(m, name, 3)) return 'blocked';
  // The keys go to whatever has the input, so what is on the screen is read with the input closed.
  let closed = await setPaneInputEnabled(m, name, false);
  if (!closed) return 'blocked';
  try {
    const pane = await capturePaneStyled(m, name, 40);
    if (!queue.waiting(pane)) return 'absent';
    if (provider.inspectChatPane?.(pane).state !== 'deliverable') return 'blocked';
    if (!(await submitKeys(m, name, queue.keys))) return 'blocked';
    closed = false;
    log.info({ msg: 'chat letter sent on from the queue of the program', to: name });
    return 'sent';
  } finally {
    if (closed) await setPaneInputEnabled(m, name, true);
  }
}

/** Right after a letter that breaks in was typed. The pass goes on in a second and a half at most. */
export async function sendOnNow(
  m: MachineConfig,
  name: string,
  provider: AgentProvider,
): Promise<void> {
  if (provider.sendQueued === undefined) return;
  followed.set(name, Date.now() + FOLLOW_MS);
  for (let n = 0; n < LOOKS; n++) {
    await Bun.sleep(LOOK_EVERY_MS);
    if ((await look(m, name, provider)) !== 'sent') continue;
    followed.delete(name);
    return;
  }
}

/** On every later pass, while the letter is followed: a menu or a half-written line was in the way. */
export async function sendOnLater(
  m: MachineConfig,
  name: string,
  provider: AgentProvider,
): Promise<void> {
  const until = followed.get(name);
  if (until === undefined) return;
  if ((await look(m, name, provider)) === 'sent' || Date.now() > until)
    followed.delete(name);
}
