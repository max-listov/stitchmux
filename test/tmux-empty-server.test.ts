import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { observedSessionInventory } from '../src/monitoring/tmux.ts';
import { listAgentLiveness } from '../src/tmux/agentPane.ts';
import { tmuxArgv } from '../src/tmux/argv.ts';
import { makeMachine } from './helpers.ts';

/** The server a Mac keeps for its sessions, on a new machine or with all of them asleep. */
test.skipIf(!Bun.which('tmux'))(
  'a tmux server that holds no session is a machine where nothing runs, not one that cannot be read',
  async () => {
    const root = mkdtempSync('/tmp/stitchmux-empty-');
    const m = makeMachine({
      stateDir: root,
      tmuxBin: Bun.which('tmux') ?? '/usr/bin/tmux',
      tmuxSocket: `stitchmux-empty-${crypto.randomUUID()}`,
    });
    const ask = (...args: string[]) => Bun.spawnSync(tmuxArgv(m, ...args));
    const server = Bun.spawn(tmuxArgv(m, '-f', '/dev/null', '-D'), {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      const deadline = Date.now() + 5000;
      while (ask('list-sessions').exitCode !== 0 && Date.now() < deadline)
        await Bun.sleep(20);
      expect(ask('list-sessions').stdout.toString()).toBe('');
      expect(server.exitCode).toBeNull();
      expect((await observedSessionInventory(m)).size).toBe(0);
      expect((await listAgentLiveness(m)).startedAt.size).toBe(0);

      expect(ask('new-session', '-d', '-s', 'agent-a', 'sleep', '600').exitCode).toBe(0);
      expect([...(await observedSessionInventory(m)).keys()]).toEqual(['agent-a']);
      expect(ask('kill-session', '-t', 'agent-a').exitCode).toBe(0);
      expect((await observedSessionInventory(m)).size).toBe(0);
    } finally {
      ask('kill-server');
      await server.exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
);
