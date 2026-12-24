import { expect, test } from 'bun:test';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApplication } from '../src/daemon/application.ts';
import { makeMachine, shortTempDir } from './helpers.ts';

/** The clock of every schedule but the one under test never fires. */
const only = (schedule: string) => (id: string) => ({
  now: () => performance.now(),
  wallNow: () => new Date(),
  schedule: (callback: () => void, delay: number) => {
    const timer = id === schedule ? setTimeout(callback, Math.min(delay, 50)) : undefined;
    return { cancel: () => clearTimeout(timer) };
  },
});
async function until(what: () => boolean) {
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(10))
    if (what()) return true;
  return false;
}

test('a tmux that does not answer yet does not end the daemon: it looks again', async () => {
  const root = shortTempDir('first-pass-');
  const previous = process.env.STITCHMUX_CONFIG;
  const answers = join(root, 'answers');
  const tmux = join(root, 'tmux');
  writeFileSync(
    tmux,
    `#!/bin/sh\n[ -e '${answers}' ] && exit 0\necho 'server exited unexpectedly' >&2\nexit 1\n`,
  );
  chmodSync(tmux, 0o755);
  const m = makeMachine({ stateDir: root, rcPrefix: 'host-a', tmuxBin: tmux });
  const config = join(root, 'machine.json');
  writeFileSync(config, `${JSON.stringify(m)}\n`);
  process.env.STITCHMUX_CONFIG = config;
  const { application, schedules } = createDaemonApplication(m, only('observation'));
  try {
    await application.start();
    expect(await until(() => schedules.observation.status.runsFailed > 1)).toBe(true);
    const { ready, health, admission } = application.getSnapshot();
    expect({ ready, health, accepting: admission.accepting }).toEqual({
      ready: true,
      health: 'degraded',
      accepting: true,
    });

    writeFileSync(answers, '');
    expect(await until(() => application.getSnapshot().health === 'healthy')).toBe(true);
  } finally {
    await application.shutdown({ gracePeriodMs: 1_000, forceTimeoutMs: 1_000 });
    if (previous === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
