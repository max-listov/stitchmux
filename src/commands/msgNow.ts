import { principalLabel, sameSender, targetLabel } from '../chat/identity.ts';
import { sentRecords } from '../chat/sentLetters.ts';
import { createControlClient } from '../control/transport/client.ts';
import type { ChatPrincipal, MachineConfig } from '../types.ts';
import { promptInvocation } from '../util/env.ts';
import { preview } from '../util/preview.ts';
import { controlIdentity } from './controlExternal.ts';
import {
  type ControlClient,
  type LetterToSession,
  stillWaiting,
  toSession,
  waitingAt,
} from './lettersWaiting.ts';

/** How long the command looks for the letter to leave the queue before it says where to look. */
const ARRIVES_MS = 12_000;
const LOOK_EVERY_MS = 700;

const said = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Whether the letter left the queue in time. A machine that stops answering has not said so. */
async function arrives(client: ControlClient, letter: LetterToSession): Promise<boolean> {
  const until = Date.now() + ARRIVES_MS;
  while (Date.now() < until) {
    await Bun.sleep(LOOK_EVERY_MS);
    try {
      if (!(await waitingAt(client, letter.to)).has(letter.id)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function hurry(
  client: ControlClient,
  letter: LetterToSession,
): Promise<{ line: string; ok: boolean }> {
  const to = targetLabel(letter.to);
  const { outcome } = await client['message.now']({
    target: letter.to,
    messageId: letter.id,
  });
  switch (outcome) {
    case 'now':
      return (await arrives(client, letter))
        ? { ok: true, line: `delivered now to ${to}: ${preview(letter.body)}` }
        : {
            ok: true,
            line: `${to} gets it as soon as something stops holding it; ${promptInvocation()} inbox ${letter.to.machine}:${letter.to.session} --peek says what does`,
          };
    case 'next':
      return {
        ok: true,
        line: `${to} takes nothing while it works: the letter comes the moment its turn ends`,
      };
    case 'not-yours':
      return {
        ok: false,
        line: `the letter to ${to} is from ${principalLabel(letter.from)}`,
      };
    case 'unknown':
      return { ok: false, line: `${to} has no such letter in its machine\u2019s ledger` };
    default:
      return { ok: false, line: `the letter to ${to} is already ${outcome}` };
  }
}

/**
 * `stitchmux msg now <task|letter id>` — the letter that is already waiting is read now.
 *
 * The same letter, not a second one: withdrawing and writing again gave the recipient a new id, broke
 * the thread, and was not possible at all for a letter on another machine.
 */
export async function msgNow(
  machine: MachineConfig,
  from: ChatPrincipal,
  wanted: string | undefined,
): Promise<number> {
  if (wanted === undefined) {
    console.error('usage: stitchmux msg now <task|letter id>');
    return 1;
  }
  const named = sentRecords(machine).filter(
    ({ message }) => message.id === wanted || message.task === wanted,
  );
  const mine = named.filter(
    ({ message }) => from.kind === 'cli' || sameSender(message.from, from),
  );
  if (mine.length === 0) {
    const senders = [
      ...new Set(named.map(({ message }) => principalLabel(message.from))),
    ];
    console.error(
      named.length > 0
        ? `nothing of yours is under '${wanted}': it is from ${senders.join(', ')}, and only its sender can hurry it`
        : `no letter or task '${wanted}' is recorded on this machine; ${promptInvocation()} msg pending shows what is waiting`,
    );
    return 1;
  }
  let failed = false;
  const say = (line: string, ok = true) => {
    (ok ? console.log : console.error)(line);
    failed ||= !ok;
  };
  for (const { message, state } of mine)
    if (state === 'held')
      say(
        `the letter to ${targetLabel(message.to)} has not reached its machine yet; it is sent again until it does`,
        false,
      );
  const letters = mine
    .filter(({ state }) => state === 'accepted')
    .map(({ message }) => message)
    .filter(toSession);
  const client = createControlClient(controlIdentity());
  let waiting: readonly LetterToSession[] = [];
  try {
    const found = await stillWaiting(client, letters);
    waiting = found.waiting;
    for (const { to, reason } of found.unknown) say(`${to}: ${reason}`, false);
    for (const letter of waiting) {
      try {
        const { line, ok } = await hurry(client, letter);
        say(line, ok);
      } catch (error) {
        say(`${targetLabel(letter.to)}: ${said(error)}`, false);
      }
    }
  } finally {
    await client.close();
  }
  if (waiting.length === 0 && !failed)
    say(`nothing is waiting under '${wanted}': every letter there has been handed over`);
  return failed ? 1 : 0;
}
