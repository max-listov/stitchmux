import { restartBoot } from '../boot/install.ts';
import { readMonitoringStatus } from '../monitoring/read.ts';
import type { MachineConfig } from '../types.ts';

/** A daemon restarted on a busy machine publishes its first snapshot well within this. */
const CONFIRM_MS = 90_000;

/** The version of the daemon that runs now, by its own word, or null when none answers. */
export function runningDaemon(m: MachineConfig): string | null {
  const { status, snapshot } = readMonitoringStatus(m);
  return status === 'live' ? (snapshot?.version ?? null) : null;
}

/** Restart the daemon and wait until the new one says it runs `version`. Sessions outlive it. */
export async function restartDaemon(
  m: MachineConfig,
  version: string,
  confirmMs = CONFIRM_MS,
): Promise<void> {
  const before = readMonitoringStatus(m).snapshot?.generation ?? null;
  await restartBoot(m);
  const deadline = Date.now() + confirmMs;
  for (;;) {
    const { status, snapshot } = readMonitoringStatus(m);
    if (
      status === 'live' &&
      snapshot !== null &&
      snapshot.generation !== before &&
      snapshot.version === version
    )
      return;
    if (Date.now() >= deadline)
      throw new Error(
        `${version} is installed, but the daemon does not answer as ${version} after ${confirmMs / 1000} s (stitchmux logs; back: stitchmux update --rollback)`,
      );
    await Bun.sleep(500);
  }
}
