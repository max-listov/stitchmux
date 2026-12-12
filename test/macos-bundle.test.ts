import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildMacosInfoPlist,
  buildSignedMacosBundle,
  findDeveloperId,
  installVerifiedBundle,
  macosLauncherPath,
} from '../src/boot/macos/bundle.ts';
import {
  executableInodeOf,
  MACOS_STALE_TMUX_LAUNCHER_ACTION,
  macosRuntimeState,
  staleTmuxLauncherDetail,
} from '../src/boot/macos/doctor.ts';
import {
  MACOS_APP_DISPLAY_NAME,
  MACOS_DEFAULT_BUNDLE_ID,
  MACOS_LAUNCHER_C,
  MACOS_LAUNCHER_NAME,
} from '../src/boot/macos/launcherSource.ts';
import {
  associatedBundleIdsMatch,
  readPlistAssociatedBundleIdentifiers,
  tmuxBootLabel,
  tmuxServerPid,
  usesManagedTmuxAgent,
  waitForManagedTmuxReady,
} from '../src/boot/macos/tmuxAgent.ts';
import { doctorText } from '../src/commands/doctor.ts';
import type { DoctorReport } from '../src/commands/doctorChecks.ts';
import { runHostDoctor } from '../src/control/host/doctor.ts';
import { makeMachine } from './helpers.ts';

const work = mkdtempSync(join(tmpdir(), 'stitchmux-macos-bundle-test-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('macOS bundle signing and atomic install contracts', () => {
  test('findDeveloperId extracts Developer ID Application SHA-1 and ignores Apple Development', () => {
    const sample = [
      '  1) DC7AA4A54301FFED44EE3A210B9E39D3A9093F74 "Apple Development: Example (AAA)"',
      '  2) 1BDDE0D75FA93E695F42F942ED1A07042D97AEBF "Developer ID Application: Example (BBB)"',
    ].join('\n');
    expect(findDeveloperId(() => sample)).toBe('1BDDE0D75FA93E695F42F942ED1A07042D97AEBF');
    expect(
      findDeveloperId(
        () => '  1) DC7AA4A54301FFED44EE3A210B9E39D3A9093F74 "Apple Development: Example (AAA)"',
      ),
    ).toBeNull();
  });

  test('buildSignedMacosBundle fails closed without Developer ID and refuses ad-hoc signing', () => {
    const missingIdTarget = join(work, 'Unsigned.app');
    expect(() => buildSignedMacosBundle(missingIdTarget, { identity: null })).toThrow(
      /fail-closed/,
    );
    expect(existsSync(missingIdTarget)).toBe(false);

    const adHocTarget = join(work, 'AdHoc.app');
    expect(() => buildSignedMacosBundle(adHocTarget, { identity: '-' })).toThrow(/ad-hoc/);
    expect(existsSync(adHocTarget)).toBe(false);
  });

  test('installVerifiedBundle swaps atomically and rolls back when post-swap verification fails', () => {
    const installed = join(work, 'Installed.app');
    const staged = join(work, 'Staged.app');
    mkdirSync(installed, { recursive: true });
    mkdirSync(staged, { recursive: true });
    writeFileSync(join(installed, 'version.txt'), 'old');
    writeFileSync(join(staged, 'version.txt'), 'new');

    let calls = 0;
    const swap = (a: string, b: string) => {
      const aContent = readFileSync(join(a, 'version.txt'), 'utf8');
      const bContent = readFileSync(join(b, 'version.txt'), 'utf8');
      writeFileSync(join(a, 'version.txt'), bContent);
      writeFileSync(join(b, 'version.txt'), aContent);
    };
    expect(() =>
      installVerifiedBundle(
        staged,
        installed,
        () => {
          calls += 1;
          if (calls === 2) throw new Error('corrupted post-swap signature');
        },
        swap,
      ),
    ).toThrow(/corrupted post-swap signature/);

    expect(readFileSync(join(installed, 'version.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(staged, 'version.txt'), 'utf8')).toBe('new');
  });

  test('buildMacosInfoPlist uses StitchMux display name while preserving bundle path and launcher executable', () => {
    const info = buildMacosInfoPlist(MACOS_DEFAULT_BUNDLE_ID, '1.2.3');
    expect(info.CFBundleIdentifier).toBe('com.stitchmux.app');
    expect(info.CFBundleDisplayName).toBe(MACOS_APP_DISPLAY_NAME);
    expect(info.CFBundleName).toBe(MACOS_APP_DISPLAY_NAME);
    expect(info.CFBundleDisplayName).toBe('StitchMux');
    expect(info.CFBundleExecutable).toBe(MACOS_LAUNCHER_NAME);
    expect(info.CFBundleIconFile).toBe('AppIcon');
    expect(info.LSBackgroundOnly).toBe(true);
    expect(info.NSLocalNetworkUsageDescription).toContain('StitchMux ');
    expect(info.NSAppleEventsUsageDescription).toContain('StitchMux ');
  });
});

describe('AssociatedBundleIdentifiers plist inspection and macOS doctor checks', () => {
  test('readPlistAssociatedBundleIdentifiers distinguishes missing file, missing key, string, array, and mismatch', async () => {
    const missingPath = join(work, 'does-not-exist.plist');
    expect(await readPlistAssociatedBundleIdentifiers(missingPath)).toBeNull();
    expect(associatedBundleIdsMatch(null, MACOS_DEFAULT_BUNDLE_ID)).toBeNull();

    const plistPath = join(work, 'sample.plist');
    writeFileSync(plistPath, '<plist/>');

    const absent = await readPlistAssociatedBundleIdentifiers(plistPath, async () => ({
      code: 0,
      stdout: JSON.stringify({ Label: 'com.stitchmux.daemon' }),
      stderr: '',
    }));
    expect(absent).toEqual([]);
    expect(associatedBundleIdsMatch(absent, MACOS_DEFAULT_BUNDLE_ID)).toBe(false);

    const singleString = await readPlistAssociatedBundleIdentifiers(plistPath, async () => ({
      code: 0,
      stdout: JSON.stringify({ AssociatedBundleIdentifiers: 'com.stitchmux.app' }),
      stderr: '',
    }));
    expect(singleString).toEqual(['com.stitchmux.app']);
    expect(associatedBundleIdsMatch(singleString, MACOS_DEFAULT_BUNDLE_ID)).toBe(true);

    const arrayMatch = await readPlistAssociatedBundleIdentifiers(plistPath, async () => ({
      code: 0,
      stdout: JSON.stringify({ AssociatedBundleIdentifiers: ['com.stitchmux.app'] }),
      stderr: '',
    }));
    expect(arrayMatch).toEqual(['com.stitchmux.app']);
    expect(associatedBundleIdsMatch(arrayMatch, MACOS_DEFAULT_BUNDLE_ID)).toBe(true);

    const mismatched = await readPlistAssociatedBundleIdentifiers(plistPath, async () => ({
      code: 0,
      stdout: JSON.stringify({ AssociatedBundleIdentifiers: ['com.example.other'] }),
      stderr: '',
    }));
    expect(associatedBundleIdsMatch(mismatched, MACOS_DEFAULT_BUNDLE_ID)).toBe(false);

    const extra = await readPlistAssociatedBundleIdentifiers(plistPath, async () => ({
      code: 0,
      stdout: JSON.stringify({
        AssociatedBundleIdentifiers: ['com.stitchmux.app', 'com.example.other'],
      }),
      stderr: '',
    }));
    expect(associatedBundleIdsMatch(extra, MACOS_DEFAULT_BUNDLE_ID)).toBe(false);

    const unreadable = await readPlistAssociatedBundleIdentifiers(plistPath, async () => ({
      code: 1,
      stdout: '',
      stderr: 'plutil failed',
    }));
    expect(unreadable).toBeNull();
  });

  test('macosRuntimeState and doctorText detect missing/mismatched AssociatedBundleIdentifiers and outdated displayName', async () => {
    const fakeHome = join(work, 'home-doctor');
    const appDir = join(fakeHome, 'Applications', 'stitchmux.app');
    const launcher = join(appDir, 'Contents', 'MacOS', 'stitchmux-launcher');
    const agentsDir = join(fakeHome, 'Library', 'LaunchAgents');
    const fakeTmux = join(fakeHome, 'tmux');
    mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(fakeTmux, '');
    const daemonPlist = join(agentsDir, 'com.stitchmux.daemon.plist');
    const tmuxPlist = join(agentsDir, 'com.stitchmux.tmux.plist');
    writeFileSync(daemonPlist, '<plist/>');
    writeFileSync(tmuxPlist, '<plist/>');

    const m = makeMachine({ bootLabel: 'com.stitchmux.daemon', tmuxBin: fakeTmux });
    // Non-Darwin returns null.
    expect(await macosRuntimeState(m, { platform: 'linux', home: fakeHome })).toBeNull();

    const daemonArgs = [
      launcher,
      '/Users/u/.bun/bin/bun',
      '/Users/u/.local/share/stitchmux/app/stitchmux.js',
      'daemon',
    ];
    const tmuxArgs = [launcher, fakeTmux, '-u', '-D'];
    const makeRunner =
      (
        daemonAssoc: string[] | undefined,
        tmuxAssoc: string[] | undefined,
        opts: {
          daemonProcessType?: string;
          tmuxProcessType?: string;
          daemonSpawnType?: string;
          tmuxSpawnType?: string;
        } = {},
      ) =>
      async (argv: string[]) => {
        if (argv[0] === 'launchctl' && argv[1] === 'print') {
          const isTmux = argv[2]?.endsWith('.tmux');
          const args = isTmux ? tmuxArgs : daemonArgs;
          const pid = isTmux ? 2002 : 2001;
          const spawnType = isTmux
            ? (opts.tmuxSpawnType ?? 'interactive (4)')
            : (opts.daemonSpawnType ?? 'interactive (4)');
          return {
            code: 0,
            stdout: `${argv[2]} = {\n\tstate = running\n\tpid = ${pid}\n\tprogram = ${launcher}\n\targuments = {\n${args.map((a) => `\t\t${a}`).join('\n')}\n\t}\n\tspawn type = ${spawnType}\n}\n`,
            stderr: '',
          };
        }
        if (argv[0] === 'plutil' && argv[1] === '-extract' && argv[2] === 'ProgramArguments') {
          const isTmux = argv.at(-1) === tmuxPlist;
          return { code: 0, stdout: JSON.stringify(isTmux ? tmuxArgs : daemonArgs), stderr: '' };
        }
        if (argv[0] === 'plutil' && argv[1] === '-convert' && argv[2] === 'json') {
          const isTmux = argv.at(-1) === tmuxPlist;
          const assoc = isTmux ? tmuxAssoc : daemonAssoc;
          const processType = isTmux ? opts.tmuxProcessType : opts.daemonProcessType;
          const payload: Record<string, unknown> = {
            ProgramArguments: isTmux ? tmuxArgs : daemonArgs,
          };
          if (assoc !== undefined) payload.AssociatedBundleIdentifiers = assoc;
          if (processType !== undefined) payload.ProcessType = processType;
          return { code: 0, stdout: JSON.stringify(payload), stderr: '' };
        }
        if (argv[0] === 'ps') {
          return { code: 0, stdout: `${launcher}\n`, stderr: '' };
        }
        return { code: 1, stdout: '', stderr: `unexpected: ${argv.join(' ')}` };
      };

    const baseReport = (macos: Awaited<ReturnType<typeof macosRuntimeState>>): DoctorReport => ({
      version: '0.0.0-test',
      generatedAt: '2026-01-01T00:00:00.000Z',
      os: 'darwin',
      self: 'bun stitchmux.js',
      promptInvocation: 'stitchmux',
      configFile: '/Users/u/.config/stitchmux/machine.json',
      mutedChat: [],
      unhonourableModes: [],
      stateDir: '/Users/u/.local/state/stitchmux',
      dataDir: '/Users/u/.local/share/stitchmux',
      cacheDir: '/Users/u/.cache/stitchmux',
      bundle: { path: '/Users/u/.local/share/stitchmux/app/stitchmux.js', present: true },
      rcPrefix: 'host-a',
      bootLabel: 'com.stitchmux.daemon',
      bins: { claude: null, codex: null, tmux: fakeTmux },
      deps: { claude: false, codex: false, tmux: true },
      fleet: [],
      fleetSelfLabelled: false,
      remoteTransport: null,
      sessionEnv: [],
      sessionEnvMigrationPending: 0,
      launchInputs: [],
      daemon: { manager: 'launchd', state: 'active' },
      macos,
      chat: { stalled: [], unreadableRecords: 0, problems: [] },
      atPrompt: [],
      claudeTemporary: null,
    });

    // Negative case: missing AssociatedBundleIdentifiers on daemon, mismatched on tmux, Background ProcessType on both, old displayName on bundle.
    const drifted = await macosRuntimeState(m, {
      platform: 'darwin',
      home: fakeHome,
      uid: 501,
      runCmd: makeRunner(undefined, ['com.example.other'], {
        daemonProcessType: 'Background',
        tmuxProcessType: 'Background',
        daemonSpawnType: 'background (5)',
        tmuxSpawnType: 'background (5)',
      }),
      verifyBundle: () => ({
        ok: true,
        bundleId: 'com.stitchmux.app',
        displayName: 'stitchmux',
        authority: 'Developer ID Application: Example',
        teamId: 'EXAMPLE123',
        error: null,
      }),
      findServerPid: async () => 2002,
      getResponsiblePid: () => 2000,
    });
    expect(drifted?.appBundle.displayName).toBe('stitchmux');
    expect(drifted?.daemonAgent.associatedBundleIds).toEqual([]);
    expect(drifted?.daemonAgent.associatedBundleMatchesApp).toBe(false);
    expect(drifted?.daemonAgent.processType).toBe('Background');
    expect(drifted?.daemonAgent.processTypeMatches).toBe(false);
    expect(drifted?.tmuxAgent?.associatedBundleIds).toEqual(['com.example.other']);
    expect(drifted?.tmuxAgent?.associatedBundleMatchesApp).toBe(false);
    expect(drifted?.tmuxAgent?.processType).toBe('Background');
    expect(drifted?.tmuxAgent?.processTypeMatches).toBe(false);
    const driftedLines = doctorText(baseReport(drifted)).join('\n');
    expect(driftedLines).toContain('macos app: PROBLEM —');
    expect(driftedLines).toContain("display name 'stitchmux', expected 'StitchMux'");
    expect(driftedLines).toContain(
      'daemon agent: PROBLEM — com.stitchmux.daemon plist AssociatedBundleIdentifiers (missing)',
    );
    expect(driftedLines).toContain('plist ProcessType is Background, expected Interactive');
    expect(driftedLines).toContain(
      'tmux agent: PROBLEM — com.stitchmux.tmux plist AssociatedBundleIdentifiers [com.example.other]',
    );

    // Loaded-vs-disk drift: disk plist says Interactive, but live launchd still runs background (5).
    const staleLoaded = await macosRuntimeState(m, {
      platform: 'darwin',
      home: fakeHome,
      uid: 501,
      runCmd: makeRunner(['com.stitchmux.app'], ['com.stitchmux.app'], {
        daemonProcessType: 'Interactive',
        tmuxProcessType: 'Interactive',
        daemonSpawnType: 'background (5)',
        tmuxSpawnType: 'background (5)',
      }),
      verifyBundle: () => ({
        ok: true,
        bundleId: 'com.stitchmux.app',
        displayName: 'StitchMux',
        authority: 'Developer ID Application: Example',
        teamId: 'EXAMPLE123',
        error: null,
      }),
      findServerPid: async () => 2002,
      getResponsiblePid: () => 2000,
    });
    expect(staleLoaded?.daemonAgent.processTypeMatches).toBe(true);
    expect(staleLoaded?.daemonAgent.loadedMatchesPlist).toBe(false);
    expect(staleLoaded?.tmuxAgent?.loadedMatchesPlist).toBe(false);
    const staleLines = doctorText(baseReport(staleLoaded)).join('\n');
    expect(staleLines).toContain('loaded launchd definition (spawn type: background) differs');

    // Positive case: both plists match com.stitchmux.app, ProcessType Interactive, spawn type interactive, and displayName is StitchMux.
    const healthy = await macosRuntimeState(m, {
      platform: 'darwin',
      home: fakeHome,
      uid: 501,
      runCmd: makeRunner(['com.stitchmux.app'], ['com.stitchmux.app'], {
        daemonProcessType: 'Interactive',
        tmuxProcessType: 'Interactive',
        daemonSpawnType: 'interactive (4)',
        tmuxSpawnType: 'interactive (4)',
      }),
      verifyBundle: () => ({
        ok: true,
        bundleId: 'com.stitchmux.app',
        displayName: 'StitchMux',
        authority: 'Developer ID Application: Example',
        teamId: 'EXAMPLE123',
        error: null,
      }),
      findServerPid: async () => 2002,
      getResponsiblePid: () => 2000,
    });
    expect(healthy?.daemonAgent.associatedBundleMatchesApp).toBe(true);
    expect(healthy?.daemonAgent.processTypeMatches).toBe(true);
    expect(healthy?.daemonAgent.loadedMatchesPlist).toBe(true);
    expect(healthy?.tmuxAgent?.associatedBundleMatchesApp).toBe(true);
    expect(healthy?.tmuxAgent?.processTypeMatches).toBe(true);
    expect(healthy?.tmuxAgent?.loadedMatchesPlist).toBe(true);
    const healthyLines = doctorText(baseReport(healthy)).join('\n');
    expect(healthyLines).not.toContain('PROBLEM');
    expect(healthyLines).toContain('macos app:');
    expect(healthyLines).toContain('(ok, com.stitchmux.app)');
    expect(healthyLines).toContain(
      'daemon agent: com.stitchmux.daemon (ok, AssociatedBundleIdentifiers: com.stitchmux.app, ProcessType: Interactive)',
    );
    expect(healthyLines).toContain('tmux agent: com.stitchmux.tmux (active, tmux pid 2002)');

    // The bundle was reinstalled under a running tmux agent: the launcher still maps the replaced
    // binary, and the doctor names it with the one command that fixes it.
    const healthyOptions = {
      platform: 'darwin' as const,
      home: fakeHome,
      uid: 501,
      runCmd: makeRunner(['com.stitchmux.app'], ['com.stitchmux.app'], {
        daemonProcessType: 'Interactive',
        tmuxProcessType: 'Interactive',
        daemonSpawnType: 'interactive (4)',
        tmuxSpawnType: 'interactive (4)',
      }),
      verifyBundle: () => ({
        ok: true,
        bundleId: 'com.stitchmux.app',
        displayName: 'StitchMux',
        authority: 'Developer ID Application: Example',
        teamId: 'EXAMPLE123',
        error: null,
      }),
      findServerPid: async () => 2002,
      getResponsiblePid: () => 2000,
      installedLauncherInode: () => 785,
    };
    const replaced = await macosRuntimeState(m, {
      ...healthyOptions,
      getExecutableInode: async () => 760,
    });
    expect(replaced?.tmuxAgent?.responsibleMatchesApp).toBe(true);
    expect(replaced?.tmuxAgent?.responsibleRunsInstalledLauncher).toBe(false);
    const replacedLines = doctorText(baseReport(replaced)).join('\n');
    expect(replacedLines).toContain(
      'tmux agent: PROBLEM — launcher pid 2000 still runs a replaced stitchmux.app build',
    );
    expect(replacedLines).toContain("run 'stitchmux install --restart-tmux'");
    expect(replacedLines).not.toContain('tmux agent: com.stitchmux.tmux (active');

    const current = await macosRuntimeState(m, {
      ...healthyOptions,
      getExecutableInode: async () => 785,
    });
    expect(current?.tmuxAgent?.responsibleRunsInstalledLauncher).toBe(true);
    expect(doctorText(baseReport(current)).join('\n')).not.toContain('PROBLEM');
  });

  test('executableInodeOf reads the program image inode from lsof txt and refuses garbage', async () => {
    const seen: string[][] = [];
    const inode = await executableInodeOf(1615, async (argv) => {
      seen.push(argv);
      return {
        code: 0,
        stdout: 'p1615\nftxt\ni760667355\nftxt\ni1152921500312613838\n',
        stderr: '',
      };
    });
    expect(inode).toBe(760667355);
    expect(seen).toEqual([['lsof', '-a', '-p', '1615', '-d', 'txt', '-Fi']]);
    expect(
      await executableInodeOf(1, async () => ({ code: 1, stdout: '', stderr: 'denied' })),
    ).toBeNull();
    expect(
      await executableInodeOf(1, async () => ({ code: 0, stdout: 'p1\nftxt\niabc\n', stderr: '' })),
    ).toBeNull();
  });
});

describe('managed tmux LaunchAgent scope and startup race guard', () => {
  test('never enables managed tmux agent on Linux or on dev instances with custom tmuxSocket', () => {
    const prod = makeMachine({ bootLabel: 'com.stitchmux.daemon' });
    const dev = makeMachine({ bootLabel: 'com.stitchmux.daemon', tmuxSocket: 'stitchmux-dev' });
    const explicit = makeMachine({
      bootLabel: 'com.stitchmux.verify-daemon',
      tmuxBootLabel: 'com.stitchmux.verify-tmux',
      tmuxSocket: 'stitchmux-verify',
    });

    expect(tmuxBootLabel(prod)).toBe('com.stitchmux.tmux');
    expect(tmuxBootLabel({ bootLabel: 'custom.unit' })).toBe('custom.unit.tmux');
    expect(usesManagedTmuxAgent(prod, 'linux')).toBe(false);
    expect(usesManagedTmuxAgent(prod, 'darwin')).toBe(true);
    expect(usesManagedTmuxAgent(dev, 'darwin')).toBe(false);
    expect(usesManagedTmuxAgent(explicit, 'darwin')).toBe(true);
  });

  test('waitForManagedTmuxReady waits for socket readiness and fails closed without spawning rogue tmux', async () => {
    const fakeHome = join(work, 'home-wait');
    mkdirSync(join(fakeHome, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(
      join(fakeHome, 'Library', 'LaunchAgents', 'com.stitchmux.tmux.plist'),
      '<plist/>',
    );
    const machine = makeMachine({ bootLabel: 'com.stitchmux.daemon' });

    let checks = 0;
    const ready = await waitForManagedTmuxReady(machine, {
      home: fakeHome,
      platform: 'darwin',
      pollMs: 5,
      timeoutMs: 1_000,
      sleep: async () => {},
      checkPid: async () => {
        checks += 1;
        return checks >= 3 ? 4242 : null;
      },
    });
    expect(ready?.pid).toBe(4242);
    expect(checks).toBe(3);

    // Negative control: timeout refuses instead of returning silently to spawn a rogue tmux server.
    await expect(
      waitForManagedTmuxReady(machine, {
        home: fakeHome,
        platform: 'darwin',
        pollMs: 10,
        timeoutMs: 30,
        checkPid: async () => null,
      }),
    ).rejects.toThrow(/refusing to spawn an unmanaged tmux server/);

    // Dev instance with its own tmuxSocket is unaffected even when prod plist exists.
    const dev = makeMachine({ bootLabel: 'com.stitchmux.daemon', tmuxSocket: 'stitchmux-dev-iso' });
    expect(
      await waitForManagedTmuxReady(dev, {
        home: fakeHome,
        platform: 'darwin',
        checkPid: async () => null,
      }),
    ).toBeNull();
  });

  if (process.platform === 'darwin' && Bun.which('tmux') !== null) {
    test('waitForManagedTmuxReady connects to an asynchronously starting real tmux -D server', async () => {
      const tmuxBin = Bun.which('tmux') as string;
      const socket = `stitchmux-race-${process.pid}-${Date.now()}`;
      const m = makeMachine({
        tmuxBin,
        tmuxSocket: socket,
        bootLabel: 'com.stitchmux.race-daemon',
        tmuxBootLabel: 'com.stitchmux.race-tmux',
      });
      const fakeHome = join(work, 'home-real-tmux');
      mkdirSync(join(fakeHome, 'Library', 'LaunchAgents'), { recursive: true });
      writeFileSync(
        join(fakeHome, 'Library', 'LaunchAgents', 'com.stitchmux.race-tmux.plist'),
        '<plist/>',
      );

      let server: ReturnType<typeof Bun.spawn> | null = null;
      const starter = setTimeout(() => {
        server = Bun.spawn([tmuxBin, '-u', '-L', socket, '-D'], {
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        });
      }, 150);

      try {
        // Before server starts, tmuxServerPid returns null and must NOT auto-start a server.
        expect(await tmuxServerPid(m)).toBeNull();
        const result = await waitForManagedTmuxReady(m, {
          home: fakeHome,
          platform: 'darwin',
          pollMs: 25,
          timeoutMs: 5_000,
        });
        expect(result).not.toBeNull();
        expect(result?.pid).toBe((server as ReturnType<typeof Bun.spawn> | null)?.pid);
      } finally {
        clearTimeout(starter);
        Bun.spawnSync([tmuxBin, '-u', '-L', socket, 'kill-server'], {
          stdout: 'ignore',
          stderr: 'ignore',
        });
      }
    });
  }
});

if (process.platform === 'darwin') {
  describe('stitchmux-launcher C binary behavior', () => {
    const source = join(work, 'stitchmux-launcher.c');
    const strictBinary = join(work, 'stitchmux-launcher-strict');
    const testBinary = join(work, 'stitchmux-launcher-test');
    writeFileSync(source, MACOS_LAUNCHER_C);
    const compiledStrict = Bun.spawnSync(
      ['clang', '-O2', '-Wall', '-Wextra', '-Werror', source, '-o', strictBinary],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const compiledTest = Bun.spawnSync(
      [
        'clang',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-DSTITCHMUX_LAUNCHER_ALLOW_NON_LAUNCHD',
        source,
        '-o',
        testBinary,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );

    test('production build fails closed (exit 125) on direct shell invocation when ppid != 1', () => {
      expect(compiledStrict.exitCode).toBe(0);
      const marker = join(work, 'strict-should-not-exist');
      const proc = Bun.spawnSync([strictBinary, '/usr/bin/touch', marker], { stderr: 'pipe' });
      expect(proc.exitCode).toBe(125);
      expect(proc.stderr.toString()).toContain('must be launched directly by launchd');
      expect(existsSync(marker)).toBe(false);
    });

    test('compiles cleanly with -Wall -Wextra -Werror and forwards args, env, and exit codes', () => {
      expect(compiledTest.exitCode).toBe(0);
      const usage = Bun.spawnSync([testBinary], { stderr: 'pipe' });
      expect(usage.exitCode).toBe(2);

      const ok = Bun.spawnSync(
        [
          testBinary,
          '/bin/sh',
          '-c',
          'printf "%s:%s" "$STITCHMUX_PROBE" "$1"; exit 7',
          '--',
          'val',
        ],
        { env: { ...process.env, STITCHMUX_PROBE: 'hi' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(ok.exitCode).toBe(7);
      expect(ok.stdout.toString()).toBe('hi:val');

      const missing = Bun.spawnSync([testBinary, '/nonexistent/stitchmux-launcher-target'], {
        stderr: 'pipe',
      });
      expect(missing.exitCode).toBe(127);
    });

    test('forwards SIGTERM to child and returns 128 + signal when child is killed by signal', async () => {
      const marker = join(work, 'sigterm-caught');
      const trapped = Bun.spawn(
        [
          testBinary,
          '/bin/sh',
          '-c',
          `trap 'echo caught > "${marker}"; exit 9' TERM; echo ready; while true; do sleep 0.1; done`,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      const reader = trapped.stdout.getReader();
      await reader.read();
      trapped.kill('SIGTERM');
      expect(await trapped.exited).toBe(9);
      expect(readFileSync(marker, 'utf8').trim()).toBe('caught');

      const signaled = Bun.spawn([testBinary, '/bin/sh', '-c', 'echo ready; exec sleep 30'], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const reader2 = signaled.stdout.getReader();
      await reader2.read();
      signaled.kill('SIGTERM');
      expect(await signaled.exited).toBe(143);
    });
  });
}

describe('host.doctor macOS stale tmux launcher reporting', () => {
  test('surfaces responsibleRunsInstalledLauncher and restart action on macOS, null on plugin/Linux', async () => {
    const fakeHome = join(work, 'host-doctor-home');
    const launchAgents = join(fakeHome, 'Library', 'LaunchAgents');
    mkdirSync(launchAgents, { recursive: true });
    writeFileSync(
      join(launchAgents, 'com.stitchmux.tmux.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict></dict></plist>',
    );
    const fakeTmux = join(fakeHome, 'tmux');
    writeFileSync(fakeTmux, '#!/bin/sh\necho "tmux 3.5a"\n', { mode: 0o755 });
    const m = makeMachine({
      stateDir: join(fakeHome, 'state'),
      rcPrefix: 'host-mac',
      bootLabel: 'com.stitchmux.daemon',
      tmuxBin: fakeTmux,
    });
    const fakeLauncher = macosLauncherPath(fakeHome);
    const baseMacos = {
      home: fakeHome,
      platform: 'darwin' as const,
      uid: 501,
      verifyBundle: () => ({
        ok: true,
        bundleId: MACOS_DEFAULT_BUNDLE_ID,
        displayName: MACOS_APP_DISPLAY_NAME,
        authority: 'Developer ID Application: Test',
        teamId: 'TEAM123',
        error: null,
      }),
      findServerPid: async () => 4000,
      getResponsiblePid: () => 3000,
      runCmd: async (argv: string[]) => {
        if (argv[0] === 'launchctl' && argv[1] === 'print') {
          return {
            code: 0,
            stdout: 'state = running\npid = 3000\nspawn type = interactive\n',
            stderr: '',
            timedOut: false,
          };
        }
        if (argv[0] === 'ps') {
          return { code: 0, stdout: `${fakeLauncher}\n`, stderr: '', timedOut: false };
        }
        return { code: 1, stdout: '', stderr: '', timedOut: false };
      },
      installedLauncherInode: () => 999,
    };

    const stale = await runHostDoctor(m, {
      pathEnv: '',
      mode: 'system',
      macosOptions: { ...baseMacos, getExecutableInode: async () => 111 },
    });
    expect(stale.macos?.tmuxAgent?.responsibleRunsInstalledLauncher).toBe(false);
    expect(stale.macos?.tmuxAgent?.staleLauncherAction).toBe(MACOS_STALE_TMUX_LAUNCHER_ACTION);
    expect(stale.macos?.tmuxAgent?.staleLauncherDetail).toBe(staleTmuxLauncherDetail(3000));

    const fresh = await runHostDoctor(m, {
      pathEnv: '',
      mode: 'system',
      macosOptions: { ...baseMacos, getExecutableInode: async () => 999 },
    });
    expect(fresh.macos?.tmuxAgent?.responsibleRunsInstalledLauncher).toBe(true);
    expect(fresh.macos?.tmuxAgent?.staleLauncherAction).toBeNull();
    expect(fresh.macos?.tmuxAgent?.staleLauncherDetail).toBeNull();

    let pluginProbes = 0;
    const plugin = await runHostDoctor(m, {
      pathEnv: '',
      mode: 'plugin',
      macosOptions: {
        ...baseMacos,
        verifyBundle: () => {
          pluginProbes += 1;
          return baseMacos.verifyBundle();
        },
        runCmd: async (argv) => {
          pluginProbes += 1;
          return baseMacos.runCmd(argv);
        },
        getExecutableInode: async () => 111,
      },
    });
    expect(plugin.macos).toBeNull();
    expect(pluginProbes).toBe(0);

    const linux = await runHostDoctor(m, {
      pathEnv: '',
      mode: 'system',
      macosOptions: { ...baseMacos, platform: 'linux', getExecutableInode: async () => 111 },
    });
    expect(linux.macos).toBeNull();
  });
});
