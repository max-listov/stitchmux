import { appendAck, loadAcks } from '../chat/ackLog.ts';
import { loadCursors } from '../chat/cursors.ts';
import { principalLabel, sameSender, targetLabel } from '../chat/identity.ts';
import { loadLedger } from '../chat/ledger.ts';
import { sentRecords } from '../chat/sentLetters.ts';
import { pendingConditional, pendingImmediate } from '../chat/store.ts';
import { createControlClient } from '../control/transport/client.ts';
import type { ChatMessage, ChatPrincipal, MachineConfig } from '../types.ts';
import { promptInvocation } from '../util/env.ts';
import { preview } from '../util/preview.ts';
import { controlIdentity } from './controlExternal.ts';
import { type ControlClient, stillWaiting, toSession } from './lettersWaiting.ts';

/** What a withdrawal came to, for the person who asked for it. */
interface Said {
  readonly line: string;
  readonly ok: boolean;
}

/** Have the daemon that holds a letter take it back; one on another machine is named by its session. */
async function withdraw(
  client: ControlClient,
  letter: ChatMessage,
  isAbroad: boolean,
): Promise<Said> {
  const to = targetLabel(letter.to);
  try {
    const { outcome } = await client['message.cancel']({
      messageId: letter.id,
      ...(isAbroad && letter.to.kind === 'managed' ? { target: letter.to } : {}),
    });
    if (outcome === 'cancelled')
      return { ok: true, line: `cancelled the letter to ${to}: ${preview(letter.body)}` };
    if (outcome === 'delivered')
      return { ok: true, line: `too late: ${to} already has the letter` };
    if (outcome === 'undeliverable')
      return { ok: true, line: `${to} was removed before it read the letter` };
    return {
      ok: false,
      line:
        outcome === 'unknown'
          ? `${to} has no such letter in its machine’s ledger`
          : `the letter to ${to} is not yours to withdraw`,
    };
  } catch (error) {
    return {
      ok: false,
      line: `the letter to ${to} is still on its way, it was not withdrawn: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The letters of a task this machine cannot take back by itself: the ones that break in, which only
 *  the daemon can stop between two steps of a delivery, and the ones that wait on another machine. */
async function withdrawTheRest(
  machine: MachineConfig,
  from: ChatPrincipal,
  task: string,
  immediate: readonly ChatMessage[],
): Promise<Said[]> {
  const abroad = sentRecords(machine).filter(
    ({ message }) =>
      message.task === task &&
      sameSender(message.from, from) &&
      (message.to.kind === 'managed' || message.to.kind === 'codex-app') &&
      message.to.machine !== machine.rcPrefix,
  );
  const said: Said[] = [];
  for (const { message, state } of abroad) {
    const to = targetLabel(message.to);
    if (state === 'held')
      said.push({
        ok: false,
        line: `the letter to ${to} has not reached its machine yet and is sent again until it does; withdraw it once it has`,
      });
    else if (state === 'accepted' && !toSession(message))
      said.push({
        ok: false,
        line: `the letter to ${to} went to another machine, and a letter to a Codex App thread is not withdrawn there`,
      });
  }
  const accepted = abroad
    .filter(({ state }) => state === 'accepted')
    .map(({ message }) => message)
    .filter(toSession);
  if (immediate.length === 0 && accepted.length === 0) return said;
  const client = createControlClient(controlIdentity());
  try {
    for (const letter of immediate) said.push(await withdraw(client, letter, false));
    const { waiting, unknown } = await stillWaiting(client, accepted);
    for (const { to, reason } of unknown)
      said.push({
        ok: false,
        line: `whether the letter to ${to} still waits is unknown, it was not withdrawn: ${reason}`,
      });
    for (const letter of waiting) said.push(await withdraw(client, letter, true));
  } finally {
    await client.close();
  }
  return said;
}

/** `stitchmux msg cancel <task>` — take back this sender's letters of a task that nobody has read. */
export async function msgCancel(
  machine: MachineConfig,
  from: ChatPrincipal,
  cancelTask: string | undefined,
): Promise<number> {
  if (!cancelTask) {
    console.log('usage: stitchmux msg cancel <task>');
    return 1;
  }
  const ledger = loadLedger(machine);
  const acked = loadAcks(machine);
  const pending = pendingConditional(ledger, acked, {
    from,
    task: cancelTask,
  });
  for (const message of pending) appendAck(machine, message.id, 'cancel', message.to);
  const rest = await withdrawTheRest(
    machine,
    from,
    cancelTask,
    pendingImmediate(ledger, loadCursors(machine), { from, task: cancelTask }, acked),
  );
  if (pending.length > 0)
    console.log(
      `cancelled ${pending.length} undelivered message(s) from ${principalLabel(from)} for task '${cancelTask}'`,
    );
  for (const { line, ok } of rest) (ok ? console.log : console.error)(line);
  if (pending.length > 0 || rest.length > 0) return rest.some(({ ok }) => !ok) ? 1 : 0;

  // Zero covers three states: someone else's letters are waiting, the task name is a typo, or every
  // letter has been read. Each needs a different next move, so each is said.
  const others = pendingConditional(ledger, acked, { task: cancelTask });
  if (others.length > 0) {
    const senders = [...new Set(others.map((msg) => principalLabel(msg.from)))].join(
      ', ',
    );
    console.log(
      `nothing of yours is waiting for '${cancelTask}': ${others.length} message(s) under that task belong to ${senders}, and only their own sender can retract them`,
    );
  } else if (sentRecords(machine).some(({ message }) => message.task === cancelTask)) {
    console.log(
      `nothing to cancel for '${cancelTask}': no letter under that task is waiting`,
    );
  } else {
    console.log(
      `no task '${cancelTask}' in this machine’s ledger — check the name, or run ${promptInvocation()} msg pending to see what is waiting`,
    );
  }
  return 0;
}
