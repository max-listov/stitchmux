import { providerFor } from '../agent/index.ts';
import { chatHurryPath } from '../config/paths.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { ChatMessage, MachineConfig, Session } from '../types.ts';
import { appendJsonl, jsonlReader } from '../util/jsonl.ts';
import { type LedgerSlot, loadLedger } from './ledger.ts';
import { isConditional } from './settlement.ts';

/**
 * A waiting letter its sender wants read NOW.
 *
 * Letters wait for the recipient's turn to end, and the sender decides that when writing. What was
 * right then can become wrong an hour later: the correction the recipient still works without. The
 * envelope stays as it was written, because retries and receipts compare it, so the change of mind
 * is a line of its own here, by the id of the letter. It is the same letter to everybody: the same
 * id, the same reference, delivered once.
 *
 * Not in the ack log: a build that does not know the word there would read it as "delivered".
 */
const readHurry = jsonlReader({
  label: 'chat hurry log',
  badLine: 'skip',
  decode: (raw: unknown): [string, string] | undefined =>
    raw !== null &&
    typeof raw === 'object' &&
    'id' in raw &&
    typeof raw.id === 'string' &&
    'ts' in raw &&
    typeof raw.ts === 'string'
      ? [raw.id, raw.ts]
      : undefined,
});

/** Every hurried letter, with the moment it was hurried. */
export function loadHurried(m: MachineConfig): ReadonlyMap<string, string> {
  return new Map(readHurry(chatHurryPath(m)));
}

export function appendHurried(m: MachineConfig, id: string, by: string): void {
  appendJsonl(chatHurryPath(m), { id, ts: new Date().toISOString(), by });
}

/**
 * The ledger as delivery reads it: a hurried letter waits for neither the turn nor its timer.
 *
 * It stays conditional, settled by its id and off the cursor, so nothing about how it is recorded as
 * delivered changes. Whoever WRITES or compares envelopes reads `loadLedger`.
 */
export function withHurried(
  ledger: readonly LedgerSlot[],
  hurried: ReadonlyMap<string, string>,
): readonly LedgerSlot[] {
  if (hurried.size === 0) return ledger;
  return ledger.map((msg) => {
    const at = msg === null ? undefined : hurried.get(msg.id);
    return msg === null || at === undefined || !isConditional(msg)
      ? msg
      : { ...msg, defer: false, notBefore: at };
  });
}

export function loadLetters(m: MachineConfig): readonly LedgerSlot[] {
  return withHurried(loadLedger(m), loadHurried(m));
}

/**
 * Whether this letter goes into a running turn.
 *
 * `message.send` from an application keeps its own meaning of `defer: false`: the next message in
 * line. An application that means the running turn has `turn.steer` for it.
 */
export function breaksIn(
  msg: ChatMessage,
  hurried: ReadonlyMap<string, string>,
): boolean {
  return hurried.has(msg.id) || (!msg.defer && msg.controlFingerprint === undefined);
}

/** Whether the program of this session takes a letter while it works. */
export function takesLettersMidTurn(s: Session): boolean {
  return hasNativeRuntime(s)
    ? runtimeCapabilities(s).turnSteering
    : providerFor(s).sendQueued !== undefined;
}
