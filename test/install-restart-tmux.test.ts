import { describe, expect, test } from 'bun:test';
import { convergeManagedTmuxAgent, type ManagedTmuxIo } from '../src/boot/install.ts';
import type { LaunchdJobInfo } from '../src/boot/macos/tmuxAgent.ts';
import type { MachineConfig } from '../src/types.ts';
import { UID } from '../src/util/home.ts';
import { makeMachine } from './helpers.ts';

const LABEL = 'com.example.tmux';
const LAUNCHER = '/Applications/stitchmux.app/Contents/MacOS/stitchmux';
const app = {
  launcherPath: LAUNCHER,
  bundleId: 'com.example.stitchmux',
  state: 'current' as const,
};
const machine = (over: Record<string, unknown> = {}): MachineConfig =>
  makeMachine({ tmuxBootLabel: LABEL, tmuxBin: '/bin/tmux', ...over });

interface World {
  readonly job?: Partial<LaunchdJobInfo>;
  readonly plistOnDisk?: string | null;
  readonly plistArgs?: string[] | null;
  readonly kickstartCode?: number;
  readonly serverPid?: number | null;
  readonly platform?: NodeJS.Platform;
}

/** A fake launchd/tmux host that records every call `convergeManagedTmuxAgent` makes. */
function fakeHost(world: World) {
  const calls: string[] = [];
  const lines: string[] = [];
  const job: LaunchdJobInfo = {
    loaded: true,
    running: true,
    pid: 4100,
    program: LAUNCHER,
    arguments: [],
    spawnType: null,
    ...world.job,
  };
  const io: ManagedTmuxIo = {
    platform: world.platform ?? 'darwin',
    inspectJob: async (label) => {
      calls.push(`inspect ${label}`);
      return job;
    },
    readPlistSettings: async () => ({
      programArguments: world.plistArgs === undefined ? [LAUNCHER] : world.plistArgs,
      associatedBundleIds: null,
      processType: null,
    }),
    readFile: () => world.plistOnDisk ?? null,
    write: async (path) => {
      calls.push(`write ${path}`);
    },
    applyAgent: async (label, _path, content, program) => {
      calls.push(`apply ${label} ${program}`);
      rendered.content = content;
    },
    launchctl: async (args) => {
      calls.push(`launchctl ${args.join(' ')}`);
      const code = args[0] === 'kickstart' ? (world.kickstartCode ?? 0) : 0;
      return { code, stdout: '', stderr: code === 0 ? '' : 'Operation not permitted' };
    },
    waitReady: async () => {
      calls.push('wait-ready');
      return { pid: 4242 };
    },
    serverPid: async () => world.serverPid ?? null,
    log: (line) => lines.push(line),
  };
  return { io, calls, lines };
}

const rendered: { content: string | null } = { content: null };

/** The plist `install` renders for this machine, read off a first bootstrap. */
async function renderedPlist(m: MachineConfig): Promise<string> {
  rendered.content = null;
  const { io } = fakeHost({ job: { running: false, loaded: false, pid: null } });
  await convergeManagedTmuxAgent(m, app, {}, io);
  if (rendered.content === null) throw new Error('bootstrap did not render the plist');
  return rendered.content;
}

describe('install --restart-tmux', () => {
  test('a current loaded definition is restarted in place with kickstart -k', async () => {
    const m = machine();
    const host = fakeHost({ plistOnDisk: await renderedPlist(m) });
    await convergeManagedTmuxAgent(m, app, { restartTmux: true }, host.io);
    expect(host.calls).toEqual([
      `inspect ${LABEL}`,
      `launchctl kickstart -k gui/${UID}/${LABEL}`,
      'wait-ready',
    ]);
    expect(host.lines).toEqual([
      `restarted ${LABEL} (tmux pid 4242); sessions come back through the daemon's heal`,
    ]);
  });

  test('a changed plist on disk is replaced and reloaded instead of kickstarted', async () => {
    const m = machine();
    const host = fakeHost({ plistOnDisk: 'an older definition' });
    await convergeManagedTmuxAgent(m, app, { restartTmux: true }, host.io);
    expect(host.calls).toEqual([
      `inspect ${LABEL}`,
      `apply ${LABEL} ${LAUNCHER}`,
      'wait-ready',
    ]);
  });

  test('a loaded job that drifted from the plist is replaced, not kickstarted', async () => {
    const m = machine();
    const host = fakeHost({
      plistOnDisk: await renderedPlist(m),
      job: { program: '/old/stitchmux.app/Contents/MacOS/stitchmux' },
    });
    await convergeManagedTmuxAgent(m, app, { restartTmux: true }, host.io);
    expect(host.calls).toEqual([
      `inspect ${LABEL}`,
      `apply ${LABEL} ${LAUNCHER}`,
      'wait-ready',
    ]);
  });

  test('a refused kickstart fails instead of reporting the old server as restarted', async () => {
    const m = machine();
    const host = fakeHost({ plistOnDisk: await renderedPlist(m), kickstartCode: 1 });
    await expect(
      convergeManagedTmuxAgent(m, app, { restartTmux: true }, host.io),
    ).rejects.toThrow(`cannot restart ${LABEL}: Operation not permitted`);
    expect(host.calls).not.toContain('wait-ready');
    expect(host.lines).toEqual([]);
  });

  test('an instance without a managed tmux LaunchAgent restarts nothing and says so', async () => {
    for (const [m, platform] of [
      [machine({ pluginMode: true }), 'darwin'],
      [machine({ tmuxBootLabel: undefined, tmuxSocket: '/tmp/dev.sock' }), 'darwin'],
      [machine(), 'linux'],
    ] as const) {
      const host = fakeHost({ platform });
      await convergeManagedTmuxAgent(m, app, { restartTmux: true }, host.io);
      expect(host.calls).toEqual([]);
      expect(host.lines).toEqual([
        '--restart-tmux: this instance has no managed tmux LaunchAgent; nothing restarted',
      ]);
    }
  });
});

describe('install without --restart-tmux', () => {
  test('a running tmux agent is left running; a reinstalled bundle says how to apply it', async () => {
    const m = machine();
    const plist = await renderedPlist(m);
    const reinstalled = fakeHost({ plistOnDisk: plist });
    await convergeManagedTmuxAgent(m, { ...app, state: 'installed' }, {}, reinstalled.io);
    expect(reinstalled.calls).toEqual([`inspect ${LABEL}`]);
    expect(reinstalled.lines).toEqual([
      `managed tmux LaunchAgent ${LABEL} already running (pid 4100)`,
      `${LABEL} still runs the previous stitchmux.app launcher: macOS privacy grants for stitchmux.app do not reach sessions until 'stitchmux install --restart-tmux' (restarts every session)`,
    ]);

    const unchanged = fakeHost({ plistOnDisk: plist });
    await convergeManagedTmuxAgent(m, app, {}, unchanged.io);
    expect(unchanged.lines).toEqual([
      `managed tmux LaunchAgent ${LABEL} already running (pid 4100)`,
    ]);
  });

  test('a changed definition is written for the next restart without touching the server', async () => {
    const m = machine();
    const host = fakeHost({ plistOnDisk: 'an older definition' });
    await convergeManagedTmuxAgent(m, app, {}, host.io);
    expect(host.calls).toHaveLength(2);
    expect(host.calls[0]).toBe(`inspect ${LABEL}`);
    expect(host.calls[1]).toStartWith('write ');
    expect(host.calls.join('\n')).not.toContain('kickstart');
  });
});
