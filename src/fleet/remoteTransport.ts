import { defaultWireSocketPath } from '@stitchwire/client';
import type { MachineConfig } from '../types.ts';
import { HOME } from '../util/home.ts';
import { callStitchwire } from './stitchwire.ts';
import type { RemoteResult } from './transport.ts';

/** The StitchWire agent's socket this machine reaches its peers through. */
export function remoteSocketPath(m: MachineConfig): string {
  return m.remoteTransport?.agentSocket ?? defaultWireSocketPath({ homeDir: HOME });
}

export function remotePeers(m: MachineConfig): string[] {
  return (m.remoteTransport?.peers ?? []).filter((peer) => peer !== m.rcPrefix);
}

export function isRemotePeer(m: MachineConfig, machine: string): boolean {
  return remotePeers(m).includes(machine);
}

function failed(delivery: RemoteResult['delivery'], failureDetail: string): RemoteResult {
  return {
    code: 1,
    stdout: '',
    stderr: '',
    transportFailed: true,
    delivery,
    failureDetail,
  };
}

const MIN_WIRE_TIMEOUT_MS = 1_000;

/** Run one command on `machine` through the StitchWire agent, keeping its delivery evidence. */
export async function runRemoteTransport(
  m: MachineConfig,
  machine: string,
  argv: string[],
  opts?: { stdin?: string; timeoutMs?: number; signal?: AbortSignal | undefined },
): Promise<RemoteResult> {
  if (opts?.signal?.aborted)
    return failed('not-sent', 'remote request cancelled before dispatch');
  const requestedMs = opts?.timeoutMs ?? 30_000;
  if (requestedMs < 1)
    return failed('not-sent', 'remote request budget expired before dispatch');
  // `@stitchwire/client`'s LocalCallSchema requires timeoutMs >= 1000; when a caller's remaining
  // budget is smaller, clamp the wire field to 1000ms and abort locally at the exact caller budget.
  const wireTimeoutMs = Math.max(MIN_WIRE_TIMEOUT_MS, Math.floor(requestedMs));
  const shortSignal =
    requestedMs < MIN_WIRE_TIMEOUT_MS ? AbortSignal.timeout(requestedMs) : undefined;
  const effectiveSignal =
    shortSignal !== undefined && opts?.signal !== undefined
      ? AbortSignal.any([opts.signal, shortSignal])
      : (shortSignal ?? opts?.signal);
  return callStitchwire(
    remoteSocketPath(m),
    { to: machine, argv, stdin: opts?.stdin ?? null, timeoutMs: wireTimeoutMs },
    effectiveSignal,
  );
}
