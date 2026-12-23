import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { processSnapshot } from '../src/external/processes.ts';
import { holdProcess, terminateProcesses } from '../src/external/terminate.ts';
import { startDirectSupervisor } from '../src/session/directHost.ts';
import { stopSessionHost } from '../src/session/host.ts';
import { appendSession } from '../src/session/registry.ts';
import { tmuxArgv } from '../src/tmux/argv.ts';
import { hasTmuxSession, killTmuxSession, newTmuxSession } from '../src/tmux/tmux.ts';
import { run } from '../src/util/spawn.ts';
import { makeMachine, makeSession } from './helpers.ts';

async function waitFor(description: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    await Bun.sleep(50);
  }
}

test('a replaced PID and the calling process are never signalled', async () => {
  const neighbor = Bun.spawn(['sleep', '30']);
  try {
    const held = await holdProcess(neighbor.pid);
    const self = await observeProcessInstance(process.pid);
    if (!held || self.state !== 'observed') throw new Error('missing process identity');
    const result = await terminateProcesses([
      {
        pid: held.pid,
        instance: { ...held.instance, startId: `${held.instance.startId}0` },
      },
      { pid: process.pid, instance: self.instance },
    ]);
    expect(result).toEqual({ killedPids: [], remainingPids: [] });
    expect(neighbor.exitCode).toBeNull();
  } finally {
    neighbor.kill();
    await neighbor.exited;
  }
});

test('a monitor in the original group is reaped when its leader finishes closing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smx-closing-'));
  const tmuxBin = Bun.which('tmux');
  if (!tmuxBin) throw new Error('tmux is required');
  const m = makeMachine({
    stateDir: dir,
    tmuxBin,
    tmuxSocket: `smx-closing-${process.pid}`,
  });
  const script = join(dir, 'owner.ts');
  const file = join(dir, 'monitor.log');
  writeFileSync(file, '');
  writeFileSync(
    script,
    `
    process.on('SIGHUP', () => setTimeout(() => process.exit(0), 400));
    Bun.spawn(['sh', '-c', 'trap "" HUP; exec tail -n +1 -F "$1"', 'watch', process.argv[2]], {
      stdin: 'ignore', stdout: 'ignore', stderr: 'ignore'
    });
    setInterval(() => {}, 1000);
  `,
  );
  const watcher = () =>
    processSnapshot()?.find((r) => r.command.includes(`tail -n +1 -F ${file}`));
  try {
    await newTmuxSession(m, 'agent-a', dir, [process.execPath, script, file]);
    await waitFor('monitor in original group', () => {
      const row = watcher();
      return row !== undefined && row.ppid > 1 && row.processGroup === row.ppid;
    });
    expect(await killTmuxSession(m, 'agent-a', 2000)).toEqual({
      killed: true,
      lingering: null,
    });
    expect(
      processSnapshot()?.some((r) => r.command.includes(`tail -n +1 -F ${file}`)),
    ).toBe(false);
  } finally {
    Bun.spawnSync(tmuxArgv(m, 'kill-server'), { stderr: 'ignore' });
    const row = watcher();
    if (row && row.pid > 1) process.kill(row.pid, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const host of ['tmux', 'direct']) {
  test(`${host} stops a detached monitor without stopping another reader of the same file`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smx-monitor-'));
    const session = makeSession({ name: 'agent-a', dir });
    const tmuxBin = Bun.which('tmux');
    if (!tmuxBin) throw new Error('tmux is required');
    const m = makeMachine({
      stateDir: dir,
      projectsDir: join(dir, 'projects'),
      tmuxBin,
      tmuxSocket: `smx-monitor-${process.pid}`,
      pluginMode: host === 'direct',
      claudeBin: join(dir, 'replacement'),
    });
    const file = join(dir, 'monitor.log');
    const pidFile = join(dir, 'monitor.pid');
    const config = join(dir, 'machine.json');
    const script = join(dir, 'owner.ts');
    const replacement = join(dir, 'replacement.pid');
    writeFileSync(
      join(dir, 'replacement'),
      '#!/bin/sh\necho $$ > replacement.pid\nexec sleep 30\n',
      {
        mode: 0o700,
      },
    );
    writeFileSync(file, '');
    writeFileSync(config, JSON.stringify(m));
    writeFileSync(
      script,
      `
      import { spawn } from 'node:child_process';
      const shell = spawn('sh', ['-c', 'trap "" HUP${host === 'direct' ? ' TERM' : ''}; tail -n +1 -F "$1" & echo $! > "$2"; wait', 'watch', process.argv[2], process.argv[3]], { detached: true, stdio: 'ignore' });
      shell.unref();
      setInterval(() => {}, 1000);
    `,
    );
    const cmd = [process.execPath, script, file, pidFile];
    const neighbor = Bun.spawn(['tail', '-n', '+1', '-F', file], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    let monitor = 0;
    let shell = 0;
    try {
      await appendSession(m, session);
      if (host === 'direct') {
        await startDirectSupervisor(m, {
          name: session.name,
          dir,
          sessionId: session.uuid,
          cmd,
        });
      } else {
        await newTmuxSession(m, session.name, dir, cmd);
      }
      await waitFor('detached tail', () => {
        if (!existsSync(pidFile)) return false;
        monitor = Number(readFileSync(pidFile, 'utf8').trim());
        const row = processSnapshot()?.find((r) => r.pid === monitor);
        if (!row?.command.includes(file) || !row.command.includes('tail -n +1 -F'))
          return false;
        shell = row.ppid;
        return shell > 1 && shell === row.processGroup;
      });
      if (host === 'direct') {
        expect((await stopSessionHost(m, session.name)).killed).toBe(true);
      } else {
        const result = await run(
          [
            process.execPath,
            join(import.meta.dir, '../src/cli.ts'),
            'restart',
            session.name,
          ],
          {
            env: { ...process.env, STITCHMUX_CONFIG: config, STITCHMUX_STATE_DIR: dir },
            timeoutMs: 15_000,
          },
        );
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain('restarting agent-a');
        await waitFor('replacement session', async () => {
          if (!existsSync(replacement) || !(await hasTmuxSession(m, session.name)))
            return false;
          const pid = Number(readFileSync(replacement, 'utf8'));
          return (
            processSnapshot()?.some(
              (row) => row.pid === pid && row.command.includes('sleep 30'),
            ) === true
          );
        });
      }
      const after = processSnapshot();
      expect(after).not.toBeNull();
      expect(after?.some((row) => row.pid === neighbor.pid)).toBe(true);
      expect(
        after
          ?.filter((row) => row.pid === monitor || row.pid === shell)
          .map((row) => row.pid),
      ).toEqual([]);
    } finally {
      neighbor.kill();
      await neighbor.exited;
      for (const row of processSnapshot() ?? []) {
        if (
          (row.pid === monitor || row.pid === shell) &&
          row.pid > 1 &&
          row.command.includes(file)
        ) {
          try {
            process.kill(row.pid, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }
      if (host === 'tmux')
        Bun.spawnSync(tmuxArgv(m, 'kill-server'), { stderr: 'ignore' });
      else await stopSessionHost(m, session.name);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 35_000);
}
