import type { MachineConfig } from '../types.ts';
import { peersOf, remoteFailureCause, runPeer } from './transport.ts';

/** A probe takes up to ninety seconds and a machine asks its profiles one at a time. */
const PEER_REFRESH_TIMEOUT_MS = 6 * 60_000;

export interface PeerRefresh {
  machine: string;
  ok: boolean;
  /** Why that machine's accounts were not re-read; null when they were. */
  error: string | null;
}

/**
 * `accounts --refresh` on every other machine, at once: each asks its own vendors about its own
 * profiles, which is the only place those logins can be asked about. The answers then arrive through
 * the ordinary fleet read; a machine that could not be asked is named, so its old answer is not
 * mistaken for a new one.
 */
export async function refreshPeers(
  m: MachineConfig,
  run: typeof runPeer = runPeer,
): Promise<PeerRefresh[]> {
  return Promise.all(
    peersOf(m).map(async (peer): Promise<PeerRefresh> => {
      const r = await run(
        m,
        peer.machine,
        peer.alias,
        ['stitchmux', 'accounts', '--refresh', '--local', '--json'],
        { timeoutMs: PEER_REFRESH_TIMEOUT_MS, connectTimeoutSeconds: 3 },
      );
      if (r.transportFailed)
        return {
          machine: peer.machine,
          ok: false,
          error: r.failureDetail ?? 'unreachable',
        };
      if (r.code !== 0)
        return {
          machine: peer.machine,
          ok: false,
          error: `exit ${r.code}: ${remoteFailureCause(r.stderr) ?? 'no reason reported'}`,
        };
      return { machine: peer.machine, ok: true, error: null };
    }),
  );
}
