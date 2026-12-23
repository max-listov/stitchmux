import { askPeer, NOT_IN_FLEET } from '../../fleet/askPeer.ts';
import { peersOf, type runPeer } from '../../fleet/transport.ts';
import type { MachineConfig } from '../../types.ts';
import { type MachineUsagePace, MachineUsagePaceSchema } from '../paceSchema.ts';
import {
  type MachineUsageSummary,
  type MachineUsageSummaryQuery,
  MachineUsageSummarySchema,
} from '../summarySchema.ts';

/** Under the operation's own 20 seconds, so an unreachable machine is named rather than timed out. */
const PEER_TIMEOUT_MS = 17_000;

export class PeerUsageError extends Error {
  readonly unknownMachine: boolean;
  constructor(machine: string, reason: string, unknownMachine = false) {
    super(`${machine}: ${reason}`);
    this.name = 'PeerUsageError';
    this.unknownMachine = unknownMachine;
  }
}

interface PeerOptions {
  runPeer?: typeof runPeer | undefined;
  signal?: AbortSignal | undefined;
}

/** A question about usage put to another machine of the fleet, answered by its own daemon. */
async function ask<T>(
  m: MachineConfig,
  machine: string,
  flags: readonly string[],
  answer: { parse: (value: unknown) => T },
  options: PeerOptions,
): Promise<T> {
  const peer = peersOf(m).find((candidate) => candidate.machine === machine);
  if (peer === undefined) throw new PeerUsageError(machine, NOT_IN_FLEET, true);
  const asked = await askPeer(
    m,
    peer,
    ['stitchmux', 'usage', ...flags],
    (stdout) => answer.parse(JSON.parse(stdout)),
    { what: 'usage', timeoutMs: PEER_TIMEOUT_MS, connectTimeoutSeconds: 4, ...options },
  );
  if (!asked.ok) throw new PeerUsageError(machine, asked.error);
  return asked.answer;
}

export const readPeerUsagePace = (
  m: MachineConfig,
  machine: string,
  options: PeerOptions = {},
): Promise<MachineUsagePace> =>
  ask(m, machine, ['--pace', '--json'], MachineUsagePaceSchema, options);

export function readPeerUsageSummary(
  m: MachineConfig,
  machine: string,
  query: MachineUsageSummaryQuery,
  options: PeerOptions = {},
): Promise<MachineUsageSummary> {
  const value = (flag: string, given: string | undefined) =>
    given === undefined ? [] : [flag, given];
  return ask(
    m,
    machine,
    [
      ...['--summary', '--json'],
      ...value('--since', query.since),
      ...value('--until', query.until),
      ...['--timezone', query.timezone, '--resolution', query.resolution],
      ...value('--provider', query.providers?.join(',')),
      ...value('--model', query.models?.join(',')),
      ...(query.awaitRefresh ? ['--await-refresh'] : []),
      ...(query.includeUnattributed ? ['--include-unattributed'] : []),
    ],
    MachineUsageSummarySchema,
    options,
  );
}
