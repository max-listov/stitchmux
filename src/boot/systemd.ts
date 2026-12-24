import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { SystemdScope } from 'stitchkit/service-host';
import { processEnv } from '../env.ts';
import { HOME, UID } from '../util/home.ts';
import { run } from '../util/spawn.ts';

/**
 * Whose systemd keeps the daemon on Linux. Root's daemon is a service of the machine. Anyone else's is
 * a service of their own, kept by their own systemd, and nothing of it asks for root.
 */
export const systemdScope = (uid: number = UID): SystemdScope =>
  uid === 0 ? 'system' : 'user';

/** Where that systemd reads the unit. */
export const systemdUnitPath = (
  label: string,
  scope: SystemdScope = systemdScope(),
  home: string = HOME,
): string =>
  scope === 'system'
    ? `/etc/systemd/system/${label}`
    : join(home, '.config', 'systemd', 'user', label);

/**
 * Name the folder their systemd listens in. A login names it; a shell opened by `sudo -u` names none, and
 * one opened by `su` the folder of whoever typed it.
 */
function nameRuntimeFolder(): void {
  const own = `/run/user/${UID}`;
  if (UID !== 0 && existsSync(own)) processEnv.XDG_RUNTIME_DIR = own;
}
nameRuntimeFolder();

/** `systemctl` that speaks to it. */
export const systemctl = (
  args: readonly string[],
  scope: SystemdScope = systemdScope(),
): string[] => ['systemctl', ...(scope === 'user' ? ['--user'] : []), ...args];

/** How long the systemd of a person who is not logged in may take to start. */
const START_MS = 15_000;

/**
 * Bring up the systemd that will keep the daemon.
 *
 * A person's own one starts at their login and ends at the last logout, with everything it keeps.
 * Allowed to linger it starts with the machine and stays, which is what a server needs; a person may
 * allow it for themselves.
 */
export async function reachSystemd(scope: SystemdScope = systemdScope()): Promise<void> {
  if (!existsSync('/run/systemd/system'))
    throw new Error(
      "systemd does not run this machine: keep 'stitchmux daemon' running with the supervisor it has",
    );
  if (scope === 'system') return;
  const user = userInfo().username;
  const linger = await run(['loginctl', 'enable-linger', user]);
  if (linger.code !== 0)
    console.log(
      `the daemon ends at your last logout (${linger.stderr.trim()}); to keep it: sudo loginctl enable-linger ${user}`,
    );
  const deadline = Date.now() + START_MS;
  for (;;) {
    nameRuntimeFolder();
    const answer = await run(systemctl(['show', '--property=Version'], scope));
    if (answer.code === 0) return;
    if (Date.now() >= deadline)
      throw new Error(
        `the systemd of ${user} does not answer (${answer.stderr.trim()}): log in as ${user} and run 'stitchmux install' again`,
      );
    await Bun.sleep(200);
  }
}
