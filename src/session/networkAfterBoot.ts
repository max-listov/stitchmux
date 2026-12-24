import { uptime } from 'node:os';
import {
  type ProbeEndpoint,
  probeTcpEndpoint,
  resolveProbeEndpoint,
} from './handoverReadiness.ts';

/** A machine that has run longer has the network it is going to have. */
const JUST_STARTED_S = 10 * 60;
const PATIENCE_MS = 3 * 60_000;
const LOOK_MS = 1_000;

/**
 * Hold the launch of Claude until its service can be reached, on a machine that has just started.
 *
 * Sessions come up seconds after the login, and Wi-Fi can take a minute more. Claude registers for
 * Remote Control once, as it starts: without a network it says so in its terminal and does not try
 * again, so the session works and is missing in the Claude apps until somebody types
 * `/remote-control`. A machine that stays offline starts its sessions all the same.
 */
export async function networkAfterBoot(
  env: Readonly<Record<string, string | undefined>>,
  given: {
    readonly uptimeSeconds?: () => number;
    readonly probe?: (endpoint: ProbeEndpoint) => Promise<boolean>;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly now?: () => number;
    readonly onWait?: () => void;
  } = {},
): Promise<'not needed' | 'reached' | 'offline'> {
  const {
    uptimeSeconds = uptime,
    probe = probeTcpEndpoint,
    sleep = Bun.sleep,
    now = Date.now,
  } = given;
  // Another endpoint is not claude.ai, and has no Remote Control.
  if (env.ANTHROPIC_BASE_URL || uptimeSeconds() > JUST_STARTED_S) return 'not needed';
  const endpoint = resolveProbeEndpoint({ host: 'api.anthropic.com', port: 443 }, env);
  const until = now() + PATIENCE_MS;
  for (let looks = 0; ; looks++) {
    if (await probe(endpoint)) return 'reached';
    if (now() >= until) return 'offline';
    if (looks === 0) given.onWait?.();
    await sleep(LOOK_MS);
  }
}
