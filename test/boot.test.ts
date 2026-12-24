import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyLaunchAgent,
  bootUnitNeedsWrite,
  restartBoot,
} from '../src/boot/install.ts';
import { shimContents } from '../src/boot/installedApp.ts';
import {
  launchdJobMatchesPlist,
  parseLaunchctlPrint,
  tmuxBootLabel,
} from '../src/boot/macos/tmuxAgent.ts';
import {
  type BootContext,
  renderLaunchdPlist,
  renderLaunchdTmuxPlist,
  renderSystemdUnit,
} from '../src/boot/render.ts';
import { systemctl, systemdScope, systemdUnitPath } from '../src/boot/systemd.ts';
import { makeMachine } from './helpers.ts';

const ctx: BootContext = {
  selfArgv: ['/usr/local/bin/stitchmux'],
  label: 'stitchmux.service',
  home: '/root',
  configPath: '/root/.config/stitchmux/machine.json',
  pathEnv: '/root/.bun/bin:/usr/bin:/bin',
  logDir: '/var/log',
};

test('systemd unit: supervisor model, correct ExecStart, no ExecStop / no dangerous flag', () => {
  const u = renderSystemdUnit(ctx, 'system');
  expect(u).toContain('ExecStart=/usr/local/bin/stitchmux daemon');
  expect(u).toContain('Type=simple');
  // `always`, not `on-failure`: 143 is declared a success, and on-failure would then leave the
  // daemon down after its own post-update bounce — the one restart it asks for by name.
  expect(u).toContain('Restart=always');
  expect(u).toContain('SuccessExitStatus=143');
  expect(u).toContain('User=root');
  expect(u).toContain('Environment="HOME=/root"');
  expect(u).toContain(
    'Environment="STITCHMUX_CONFIG=/root/.config/stitchmux/machine.json"',
  );
  expect(u).toContain('Environment="PATH=/root/.bun/bin:/usr/bin:/bin"');
  expect(u).not.toContain('ExecStop'); // sessions outlive the daemon
  expect(u).not.toContain('dangerously');
  // Both halves of "the fleet survives what happens to the daemon", and they fail differently:
  // KillMode guards a deliberate stop, OOMPolicy guards a kernel OOM kill of anything in the
  // cgroup — every agent and everything an agent spawns. Under the default (`stop`) a browser a
  // session had opened was OOM-killed and systemd stopped the supervisor over it.
  expect(u).toContain('KillMode=process');
  expect(u).toContain('OOMPolicy=continue');
});

test('launchd plist: valid structure, KeepAlive SuccessfulExit false, daemon arg', () => {
  const mac: BootContext = {
    ...ctx,
    label: 'com.stitchmux.daemon',
    home: '/Users/user',
    logDir: '/Users/user/Library/Logs',
    selfArgv: ['/Users/user/.local/bin/stitchmux'],
  };
  const p = renderLaunchdPlist(mac);
  expect(p.startsWith('<?xml')).toBe(true);
  expect(p).toContain('<string>com.stitchmux.daemon</string>');
  expect(p).toContain('<string>/Users/user/.local/bin/stitchmux</string>');
  expect(p).toContain('<string>daemon</string>');
  expect(p).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
  // Without a signed macOS launcher bundle, AssociatedBundleIdentifiers is omitted.
  expect(p).not.toContain('AssociatedBundleIdentifiers');
});

test('render is deterministic (install compares-then-writes relies on this)', () => {
  expect(renderSystemdUnit(ctx, 'system')).toBe(renderSystemdUnit(ctx, 'system'));
  expect(renderLaunchdPlist(ctx)).toBe(renderLaunchdPlist(ctx));
});

test('bundle-mode selfArgv (bun + js) renders into ExecStart (P1-6: no hardcoded bun path)', () => {
  const bundle: BootContext = {
    ...ctx,
    selfArgv: ['/root/.bun/bin/bun', '/opt/stitchmux/stitchmux.js'],
  };
  expect(renderSystemdUnit(bundle, 'system')).toContain(
    'ExecStart=/root/.bun/bin/bun /opt/stitchmux/stitchmux.js daemon',
  );
});

test('systemd never stops restarting the supervisor, at a paced rate', () => {
  const u = renderSystemdUnit(ctx, 'system');
  // A start limit is terminal, and its budget is shared with every unit that Requires= this one:
  // a dependent's crash loop spent half of it while the daemon itself was failing on a stale lock.
  expect(u).toMatch(/^StartLimitIntervalSec=0$/m);
  expect(u).not.toMatch(/^StartLimitBurst=/m);
  expect(u).toMatch(/^Restart=always$/m);
  // Retrying forever is only affordable because each retry waits.
  expect(Number(/^RestartSec=(\d+)$/m.exec(u)?.[1])).toBeGreaterThanOrEqual(10);
});

test("a person's daemon is kept by their own systemd, and nothing of it asks for root", () => {
  expect([systemdScope(0), systemdScope(1000)]).toEqual(['system', 'user']);
  expect(systemdUnitPath('stitchmux.service', 'system', '/root')).toBe(
    '/etc/systemd/system/stitchmux.service',
  );
  expect(systemdUnitPath('stitchmux.service', 'user', '/home/user')).toBe(
    '/home/user/.config/systemd/user/stitchmux.service',
  );
  expect(systemctl(['restart', 'stitchmux.service'], 'system')).toEqual([
    'systemctl',
    'restart',
    'stitchmux.service',
  ]);
  // The folder is named in the command: a shell opened by `su` has the one of somebody else.
  expect(systemctl(['restart', 'stitchmux.service'], 'user')).toEqual([
    'env',
    `XDG_RUNTIME_DIR=/run/user/${process.getuid?.()}`,
    'systemctl',
    '--user',
    'restart',
    'stitchmux.service',
  ]);

  const own = renderSystemdUnit(ctx, 'user');
  // Their systemd refuses to run a service as somebody and knows no target of the machine.
  expect(own).not.toContain('User=');
  expect(own).not.toContain('network-online.target');
  expect(own).toContain('WantedBy=default.target');
  const ofMachine = renderSystemdUnit(ctx, 'system');
  expect(ofMachine).toContain('After=network-online.target');
  expect(ofMachine).toContain('WantedBy=multi-user.target');
  const supervised = (unit: string) =>
    unit
      .split('\n')
      .filter((line) => /^(Restart|KillMode|OOM|Exec|Env|Start)/.test(line));
  expect(supervised(own)).toEqual(supervised(ofMachine));
});

test('the boot unit is rewritten when it differs, never created and never rewritten in place', () => {
  const rendered = renderSystemdUnit(ctx, 'system');

  // Not installed here: leave the machine alone. Installing is a deliberate act, and a daemon that
  // quietly writes a boot unit nobody asked for is worse than one that does nothing.
  expect(bootUnitNeedsWrite(null, rendered)).toBe(false);

  // Already current: no write, no reload. Convergence runs on every daemon start, so this is the
  // common case and it has to cost nothing.
  expect(bootUnitNeedsWrite(rendered, rendered)).toBe(false);

  // The shape that shipped before the restart policy was fixed. Without this a release rolls out
  // the code and leaves every installed machine on the definition that installed it, so the fix
  // ships to everyone and takes effect on nobody.
  const old = rendered
    .replace('Restart=always', 'Restart=on-failure')
    .replace('SuccessExitStatus=143\n', '');
  expect(bootUnitNeedsWrite(old, rendered)).toBe(true);
});

test('launchd plist wraps ProgramArguments with stitchmux.app launcher only (never systemd or PATH shim)', () => {
  const launcher =
    '/Users/user/Applications/stitchmux.app/Contents/MacOS/stitchmux-launcher';
  const mac: BootContext = {
    ...ctx,
    label: 'com.stitchmux.daemon',
    home: '/Users/user',
    logDir: '/Users/user/Library/Logs',
    selfArgv: [
      '/Users/user/.bun/bin/bun',
      '/Users/user/.local/share/stitchmux/app/stitchmux.js',
    ],
    macosLauncher: launcher,
  };
  const plist = renderLaunchdPlist(mac);
  const idxLauncher = plist.indexOf(`<string>${launcher}</string>`);
  const idxBun = plist.indexOf('<string>/Users/user/.bun/bin/bun</string>');
  const idxBundle = plist.indexOf(
    '<string>/Users/user/.local/share/stitchmux/app/stitchmux.js</string>',
  );
  const idxDaemon = plist.indexOf('<string>daemon</string>');
  expect(idxLauncher).toBeGreaterThan(-1);
  expect(idxBun).toBeGreaterThan(idxLauncher);
  expect(idxBundle).toBeGreaterThan(idxBun);
  expect(idxDaemon).toBeGreaterThan(idxBundle);
  expect(plist).toMatch(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
  expect(plist.replace(/>\s+</g, '><')).toContain(
    '<key>AssociatedBundleIdentifiers</key><array><string>com.stitchmux.app</string></array>',
  );
  // Custom bundle ID override flows through to AssociatedBundleIdentifiers.
  const customPlist = renderLaunchdPlist({
    ...mac,
    macosAppBundleId: 'com.example.custom',
  });
  expect(customPlist.replace(/>\s+</g, '><')).toContain(
    '<key>AssociatedBundleIdentifiers</key><array><string>com.example.custom</string></array>',
  );
  expect(customPlist).not.toContain('com.stitchmux.app');
  // Convergence detects a pre-existing plist missing AssociatedBundleIdentifiers or throttled as Background.
  const legacyPlist = plist.replace(
    /\s*<key>AssociatedBundleIdentifiers<\/key>\s*<array>[\s\S]*?<\/array>/,
    '',
  );
  const backgroundPlist = plist.replace(
    '<string>Interactive</string>',
    '<string>Background</string>',
  );
  expect(legacyPlist).not.toContain('AssociatedBundleIdentifiers');
  expect(bootUnitNeedsWrite(legacyPlist, plist)).toBe(true);
  expect(bootUnitNeedsWrite(backgroundPlist, plist)).toBe(true);
  expect(bootUnitNeedsWrite(customPlist, plist)).toBe(true);
  // Linux systemd unit never uses the macOS launcher or AssociatedBundleIdentifiers.
  const unit = renderSystemdUnit(mac, 'system');
  expect(unit).not.toContain('stitchmux-launcher');
  expect(unit).not.toContain('AssociatedBundleIdentifiers');
  // CLI PATH shim never wraps through stitchmux-launcher.
  expect(shimContents()).not.toContain('stitchmux-launcher');
});

test('launchd tmux plist runs tmux -u [-L socket] -D under stitchmux.app with KeepAlive and ThrottleInterval', () => {
  const launcher =
    '/Users/user/Applications/stitchmux.app/Contents/MacOS/stitchmux-launcher';
  const prod = renderLaunchdTmuxPlist({
    label: tmuxBootLabel({ bootLabel: 'com.stitchmux.daemon', tmuxBootLabel: undefined }),
    tmuxBin: '/opt/homebrew/bin/tmux',
    home: '/Users/user',
    configPath: '/Users/user/.config/stitchmux/machine.json',
    pathEnv: '/opt/homebrew/bin:/usr/bin:/bin',
    logDir: '/Users/user/Library/Logs',
    macosLauncher: launcher,
  });
  expect(prod).toContain('<string>com.stitchmux.tmux</string>');
  expect(prod).toContain(`<string>${launcher}</string>`);
  expect(prod).toContain('<string>/opt/homebrew/bin/tmux</string>');
  expect(prod).toContain('<string>-u</string>');
  expect(prod).toContain('<string>-D</string>');
  expect(prod).not.toContain('<string>-L</string>');
  expect(prod).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
  expect(prod).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  expect(prod).toMatch(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
  expect(prod.replace(/>\s+</g, '><')).toContain(
    '<key>AssociatedBundleIdentifiers</key><array><string>com.stitchmux.app</string></array>',
  );
  expect(prod.replace(/>\s+</g, '><')).toContain(
    '<key>STITCHMUX_CONFIG</key><string>/Users/user/.config/stitchmux/machine.json</string>',
  );

  const scoped = renderLaunchdTmuxPlist({
    label: 'com.stitchmux.custom.tmux',
    tmuxBin: '/opt/homebrew/bin/tmux',
    tmuxSocket: 'custom-sock',
    home: '/Users/user',
    configPath: '/Users/user/.config/stitchmux/machine.json',
    pathEnv: '/opt/homebrew/bin:/usr/bin:/bin',
    logDir: '/Users/user/Library/Logs',
    macosLauncher: launcher,
    macosAppBundleId: 'com.example.custom',
  });
  expect(scoped).toMatch(/<string>-L<\/string>\s*<string>custom-sock<\/string>/);
  expect(scoped.replace(/>\s+</g, '><')).toContain(
    '<key>AssociatedBundleIdentifiers</key><array><string>com.example.custom</string></array>',
  );
});

test('launchctl print parser detects plist migration mismatch and reloadLaunchdJob runs bootout + bootstrap', async () => {
  const loadedOld = parseLaunchctlPrint(`
gui/501/com.stitchmux.daemon = {
\tstate = running
\tpid = 2346
\tprogram = /Users/user/.bun/bin/bun
\targuments = {
\t\t/Users/user/.bun/bin/bun
\t\t/Users/user/.local/share/stitchmux/app/stitchmux.js
\t\tdaemon
\t}
\tspawn type = background (5)
}
`);
  expect(loadedOld.running).toBe(true);
  expect(loadedOld.pid).toBe(2346);
  expect(loadedOld.spawnType).toBe('background');
  const newArgs = [
    '/Users/user/Applications/stitchmux.app/Contents/MacOS/stitchmux-launcher',
    '/Users/user/.bun/bin/bun',
    '/Users/user/.local/share/stitchmux/app/stitchmux.js',
    'daemon',
  ];
  const oldArgs = [
    '/Users/user/.bun/bin/bun',
    '/Users/user/.local/share/stitchmux/app/stitchmux.js',
    'daemon',
  ];
  expect(launchdJobMatchesPlist(loadedOld, newArgs)).toBe(false);
  expect(launchdJobMatchesPlist(loadedOld, oldArgs)).toBe(true);
  // Same ProgramArguments but plist migrated to ProcessType=Interactive while launchd still runs background (5):
  expect(launchdJobMatchesPlist(loadedOld, oldArgs, 'Interactive')).toBe(false);
  expect(launchdJobMatchesPlist(loadedOld, oldArgs, 'Background')).toBe(true);
  const loadedInteractive = parseLaunchctlPrint(
    'gui/501/com.stitchmux.daemon = {\n\tstate = running\n\tpid = 2346\n\tprogram = /Users/user/.bun/bin/bun\n\tspawn type = interactive (4)\n}\n',
  );
  expect(loadedInteractive.spawnType).toBe('interactive');
  expect(launchdJobMatchesPlist(loadedInteractive, oldArgs, 'Interactive')).toBe(true);
  expect(launchdJobMatchesPlist(loadedInteractive, oldArgs, null)).toBe(false);

  const plist = '/test/agent.plist';
  const content = renderLaunchdPlist({ ...ctx, label: 'com.example.daemon' });
  const calls: string[] = [];
  let active = true;
  let now = 0;
  await applyLaunchAgent(
    'com.example.daemon',
    plist,
    content,
    '/usr/local/bin/stitchmux',
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      canonicalPath: async (p) => p,
      inspectPath: async () => ({ kind: 'file', mode: 0o644 }),
      readFile: async () => new TextEncoder().encode(content),
      writeFileAtomic: async () => {},
      removeFile: async () => {},
      runCommand: async (_, args) => {
        const verb = args[0];
        if (!verb) throw new Error('missing command');
        calls.push(verb);
        if (verb === 'bootout') active = false;
        if (verb === 'bootstrap') active = true;
        return {
          exitCode: verb === 'print' && !active ? 113 : 0,
          stdout: `gui/501/com.example.daemon = {\n\tpath = ${plist}\n\tstate = running\n\tprogram = ${ctx.selfArgv[0]}\n\tpid = 23\n}\n`,
          stderr: '',
        };
      },
    },
  );
  expect(calls.filter((v) => v !== 'print')).toEqual([
    'enable',
    '-lint',
    'bootout',
    'bootstrap',
  ]);
  expect(now).toBeGreaterThanOrEqual(5000);
});

test('restartBoot uses bootout + bootstrap when convergence rewrites plist (e.g. AssociatedBundleIdentifiers) even with identical ProgramArguments', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'stitchmux-restart-boot-'));
  try {
    const launcher = join(
      fakeHome,
      'Applications',
      'stitchmux.app',
      'Contents',
      'MacOS',
      'stitchmux-launcher',
    );
    const plistDir = join(fakeHome, 'Library', 'LaunchAgents');
    mkdirSync(plistDir, { recursive: true });
    const plistPath = join(plistDir, 'com.stitchmux.daemon.plist');
    const programArgs = [
      launcher,
      '/Users/user/.bun/bin/bun',
      '/Users/user/.local/share/stitchmux/app/stitchmux.js',
      'daemon',
    ];
    const rendered = renderLaunchdPlist({
      ...ctx,
      label: 'com.stitchmux.daemon',
      home: fakeHome,
      logDir: join(fakeHome, 'Library', 'Logs'),
      selfArgv: programArgs.slice(1, 3),
      macosLauncher: launcher,
    });
    writeFileSync(plistPath, rendered);

    const m = makeMachine({ bootLabel: 'com.stitchmux.daemon' });
    const matchingLaunchctl = `gui/501/com.stitchmux.daemon = {\n\tstate = running\n\tpid = 4200\n\tprogram = ${launcher}\n\targuments = {\n${programArgs.map((arg) => `\t\t${arg}`).join('\n')}\n\t}\n\tspawn type = interactive (4)\n}\n`;
    const staleSpawnLaunchctl = matchingLaunchctl.replace(
      'spawn type = interactive (4)',
      'spawn type = background (5)',
    );
    const applied: {
      label: string;
      plistPath: string;
      program: string;
      content: string;
    }[] = [];
    const kickstarted: string[][] = [];
    let launchctlStdout = matchingLaunchctl;

    const mockRun = async (argv: string[]) => {
      if (argv[0] === 'launchctl' && argv[1] === 'print') {
        return { code: 0, stdout: launchctlStdout, stderr: '' };
      }
      if (
        argv[0] === 'plutil' &&
        argv[1] === '-extract' &&
        argv[2] === 'ProgramArguments'
      ) {
        return { code: 0, stdout: JSON.stringify(programArgs), stderr: '' };
      }
      if (argv[0] === 'plutil' && argv[1] === '-convert' && argv[2] === 'json') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ProgramArguments: programArgs,
            AssociatedBundleIdentifiers: ['com.stitchmux.app'],
            ProcessType: 'Interactive',
          }),
          stderr: '',
        };
      }
      if (argv[0] === 'launchctl' && argv[1] === 'kickstart') {
        kickstarted.push(argv);
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: `unexpected: ${argv.join(' ')}` };
    };

    // Case 1: converge reports rewrite (e.g. AssociatedBundleIdentifiers / ProcessType updated) while ProgramArguments stayed identical -> must reload via apply (bootout + bootstrap).
    await restartBoot(m, {
      platform: 'darwin',
      home: fakeHome,
      uid: 501,
      ownsInstall: true,
      converge: async () => true,
      runCmd: mockRun,
      apply: async (label, path, content, program) => {
        applied.push({ label, plistPath: path, content, program });
      },
    });
    expect(applied).toHaveLength(1);
    expect(applied[0]?.label).toBe('com.stitchmux.daemon');
    expect(applied[0]?.program).toBe(launcher);
    expect(applied[0]?.content).toContain('AssociatedBundleIdentifiers');
    expect(applied[0]?.content).toContain('<string>Interactive</string>');
    expect(kickstarted).toHaveLength(0);

    // Case 2: converge reports no change (plist was already updated on disk earlier) but launchd still runs stale spawn type = background (5) -> must reload via bootout + bootstrap.
    launchctlStdout = staleSpawnLaunchctl;
    await restartBoot(m, {
      platform: 'darwin',
      home: fakeHome,
      uid: 501,
      ownsInstall: true,
      converge: async () => false,
      runCmd: mockRun,
      apply: async (label, path, content, program) => {
        applied.push({ label, plistPath: path, content, program });
      },
    });
    expect(applied).toHaveLength(2);
    expect(kickstarted).toHaveLength(0);

    // Case 3: converge reports no change and loaded ProgramArguments + spawn type match -> fast kickstart -k.
    launchctlStdout = matchingLaunchctl;
    await restartBoot(m, {
      platform: 'darwin',
      home: fakeHome,
      uid: 501,
      ownsInstall: true,
      converge: async () => false,
      runCmd: mockRun,
      apply: async () => {
        throw new Error('must not bootout+bootstrap when unchanged');
      },
    });
    expect(kickstarted).toEqual([
      ['launchctl', 'kickstart', '-k', 'gui/501/com.stitchmux.daemon'],
    ]);

    // Case 4: ownsInstall false skips convergence completely.
    let convergeCalled = false;
    await restartBoot(m, {
      platform: 'darwin',
      home: fakeHome,
      uid: 501,
      ownsInstall: false,
      converge: async () => {
        convergeCalled = true;
        return true;
      },
      runCmd: mockRun,
      apply: async () => {
        throw new Error('must not bootout+bootstrap when unowned and args match');
      },
    });
    expect(convergeCalled).toBe(false);
    expect(kickstarted).toHaveLength(2);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
