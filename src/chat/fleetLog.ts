import { shortenSenderLabel } from '../conversation/sender.ts';
import type { Outbound } from '../fleet/outbox.ts';
import { outboundId, outboundTimestamp } from '../fleet/outbox.ts';
import type { AckOutcome } from './ackLog.ts';
import type { LogMachine, LogRow } from './feedSchema.ts';
import { principalLabel, targetLabel } from './identity.ts';
import type { LedgerSlot } from './ledger.ts';
import { unknownMessageOrigin } from './originSchema.ts';

/** A letter nobody read must not look like one that was. */
const FATES: Record<AckOutcome, string> = {
  delivered: '',
  cancelled: 'withdrawn before it was read',
  undeliverable: 'never read: the session is gone',
};

/**
 * One ledger record as a row. ONE definition, used by the snapshot and by the feed alike — two
 * renderings of the same record that could drift is precisely the kind of difference nobody notices
 * until a consumer is reading both.
 *
 * A record this build cannot read still happened, so it becomes a row saying so rather than being
 * closed over: the one thing an append-only history must never do is look shorter than it is.
 */
export function rowFromLedgerRecord(
  machine: string,
  msg: LedgerSlot,
  fate?: AckOutcome,
): LogRow {
  if (msg === null) {
    return {
      messageId: null,
      sender: null,
      target: null,
      origin: unknownMessageOrigin(),
      notification: 'conversation',
      registrationGeneration: null,
      machine,
      ts: '',
      kind: 'chat',
      from: '?',
      to: '?',
      task: null,
      body: '(a record this stitchmux cannot read — written by a newer build)',
      note: '',
    };
  }
  return {
    machine,
    ts: msg.ts,
    messageId: msg.id,
    sender: msg.from,
    target: msg.to,
    origin: msg.origin ?? unknownMessageOrigin(),
    ...(msg.communicationAuthorization === undefined
      ? {}
      : { communicationAuthorization: msg.communicationAuthorization }),
    ...(msg.communicationReceipt === undefined
      ? {}
      : { communicationReceipt: msg.communicationReceipt }),
    notification: msg.notification ?? 'conversation',
    registrationGeneration: msg.registrationGeneration ?? null,
    kind: 'chat',
    // A remote sender is shown with its machine, because that is the only rendering from which a
    // full pinned source can be read directly — no cwd/name inference is needed.
    from: principalLabel(msg.from),
    to: targetLabel(msg.to),
    task: msg.task,
    body: msg.body,
    note: fate === undefined ? '' : FATES[fate],
  };
}

/** One outbox record as a row. A failed send the daemon later drained is no longer bad news —
 *  saying otherwise would send someone chasing a message that did arrive. */
export function rowFromOutbound(
  machine: string,
  o: Outbound,
  settled: ReadonlySet<string> = new Set(),
): LogRow {
  return {
    machine,
    ts: outboundTimestamp(o),
    messageId: o.envelope.id,
    sender: o.envelope.from,
    target: o.envelope.to,
    origin: o.envelope.origin ?? unknownMessageOrigin(),
    ...(o.envelope.communicationAuthorization === undefined
      ? {}
      : { communicationAuthorization: o.envelope.communicationAuthorization }),
    ...(o.envelope.communicationReceipt === undefined
      ? {}
      : { communicationReceipt: o.envelope.communicationReceipt }),
    notification: o.envelope.notification ?? 'conversation',
    registrationGeneration: o.envelope.registrationGeneration ?? null,
    kind: 'sent',
    from: principalLabel(o.envelope.from),
    to: targetLabel(o.envelope.to),
    task: o.envelope.task,
    body: o.envelope.body,
    note: o.result.ok
      ? ''
      : settled.has(outboundId(o))
        ? 'sent later, on retry'
        : `NOT SENT — ${o.result.detail === '' ? 'unknown error' : o.result.detail}`,
  };
}

/** Ledger + outbox of ONE machine as a single row list, oldest first. Pure. */
export function localRows(
  machine: string,
  ledger: readonly LedgerSlot[],
  outbox: Outbound[],
  settled: ReadonlySet<string> = new Set(),
  fates: ReadonlyMap<string, AckOutcome> = new Map(),
): LogRow[] {
  const rows = [
    ...ledger.map((msg) => rowFromLedgerRecord(machine, msg, fates.get(msg?.id ?? ''))),
    ...outbox.map((o) => rowFromOutbound(machine, o, settled)),
  ];
  return sortByTime(rows);
}

const sortByTime = (rows: LogRow[]): LogRow[] =>
  rows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

/**
 * Interleave several machines' rows into one stream, newest `limit` kept.
 *
 * Sort is by timestamp only; `Array.sort` is stable, so rows sharing a timestamp keep the order of
 * the sources as given — a deterministic result rather than an arbitrary one.
 */
export interface LogSelection {
  limit: number;
  /** Nothing written after this moment. */
  until?: string | null;
  /** Letters from or to this session, `machine:session`; with two, the letters between them. */
  between?: readonly string[];
}

/** The rows a caller asked for, of rows in time order. */
export function selectRows(rows: readonly LogRow[], selection: LogSelection): LogRow[] {
  const { until = null, between = [], limit } = selection;
  // Written with and without milliseconds, so a moment is compared and not its spelling.
  const latest = until === null ? null : Date.parse(until);
  const [one, other] = between;
  const chosen = rows.filter((row) => {
    if (latest !== null && !(Date.parse(row.ts) <= latest)) return false;
    if (one === undefined) return true;
    const [from, to] = [shortenSenderLabel(row.from), shortenSenderLabel(row.to)];
    if (other === undefined) return from === one || to === one;
    return (from === one && to === other) || (from === other && to === one);
  });
  return limit > 0 ? chosen.slice(-limit) : chosen;
}

export function mergeFleetLog(sources: { rows: LogRow[] }[], limit: number): LogRow[] {
  const all: LogRow[] = [];
  for (const s of sources) for (const row of s.rows) all.push(row);
  sortByTime(all);
  return limit > 0 ? all.slice(-limit) : all;
}

/** The newest of these rows whose JSON stays within so many bytes; the newest one always. */
export function newestWithin(rows: readonly LogRow[], maxBytes: number): LogRow[] {
  let left = maxBytes;
  let from = rows.length;
  while (from > 0) {
    left -= Buffer.byteLength(JSON.stringify(rows[from - 1])) + 1;
    if (left < 0 && from < rows.length) break;
    from--;
  }
  return rows.slice(from);
}

const ARROW: Record<LogRow['kind'], string> = { chat: '→', sent: '⇢' };

/** One human line. `machineWidth` aligns the machine column across a merged view (0 = no column,
 *  used for a single-machine log where the column would be noise). */
export function fmtRow(r: LogRow, machineWidth = 0): string {
  const t = r.ts.replace('T', ' ').slice(0, 19);
  const col = machineWidth > 0 ? `${r.machine.padEnd(machineWidth)} ` : '';
  const task = r.task === null || r.task === '' ? '' : ` (task: ${r.task})`;
  const note = r.note === '' ? '' : `   [${r.note}]`;
  return `[${t}] ${col}${r.from} ${ARROW[r.kind]} ${r.to}${task}: ${r.body}${note}`;
}

/** Column width for the machine labels actually present (so a single-machine log stays clean). */
export const machineColumnWidth = (machines: LogMachine[]): number =>
  machines.length <= 1 ? 0 : Math.max(...machines.map((s) => s.machine.length));
