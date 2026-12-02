import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { usesManagedTmuxAgent } from '../src/boot/macos/tmuxAgent.ts';
import { ownsInstallation } from '../src/boot/ownership.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { assertPluginIsolation, parseDaemonArgs } from '../src/commands/daemon.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import {
  DEFAULT_APP_GRANT_OPERATIONS,
  grantsStorePath,
  hashGrantToken,
} from '../src/control/grants/store.ts';
import { runHostDoctor } from '../src/control/host/doctor.ts';
import { archiveControlSession } from '../src/control/lifecycle.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { observedSessionInventory } from '../src/monitoring/tmux.ts';
import { releaseDocument } from '../src/release/document.ts';
import { verifyPluginArtifact } from '../src/release/pluginArtifact.ts';
import { autoUpdateOnce } from '../src/release/update.ts';
import { runtimeAvailability } from '../src/runtime/availability.ts';
import { prepareSessionWorkCommand } from '../src/session/boundary.ts';
import {
  directSupervisorPath,
  isDirectSessionRunning,
  listDirectSupervisors,
  sessionHostRunningNames,
  startDirectSupervisor,
  stopDirectSupervisor,
} from '../src/session/host.ts';
import { usesDirectHost } from '../src/session/hostKind.ts';
import { stopSession } from '../src/session/lifecycle.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig } from '../src/types.ts';
import { bootGuardStart, MAX_ATTEMPTS } from '../src/util/bootGuard.ts';
import {
  isCompiledBinaryUrl,
  resolveSelfArgvFor,
  runningBundlePath,
  selfExecEnv,
} from '../src/util/env.ts';

function makePluginMachine(
  stateDir: string,
  overrides: Partial<MachineConfig> = {},
): MachineConfig {
  return MachineConfigSchema.parse({
    rcPrefix: 'plugin-host',
    stateDir,
    projectsDir: join(stateDir, 'claude-projects'),
    bootLabel: 'com.stitchmux.plugin.test',
    pluginMode: true,
    ...overrides,
  });
}

function makeEd25519KeyPair(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('base64'),
  };
}

test('zero-provider plugin config starts without claudeBin or tmuxBin, disables system ownership and reports plugin mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-plugin-zero-'));
  try {
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const m = makePluginMachine(stateDir);
    expect(m.claudeBin).toBeUndefined();
    expect(m.tmuxBin).toBeUndefined();
    expect(m.pluginMode).toBe(true);
    expect(usesDirectHost(m)).toBe(true);
    expect(ownsInstallation('/Users/u/.local/share/stitchmux', false, true)).toBe(false);
    expect(usesManagedTmuxAgent(m, 'darwin')).toBe(false);

    // Interactive modes refuse cleanly with `tmux-not-configured`; native modes check provider binary.
    const claudeInteractive = await runtimeAvailability(m, 'claude', 'tui');
    expect(claudeInteractive).toEqual({
      availability: 'unavailable',
      reason: 'tmux-not-configured',
    });

    // `--plugin-mode` parser and strict 4-root isolation refusal (negative controls).
    expect(parseDaemonArgs(['--plugin-mode'])).toEqual({ pluginMode: true });
    expect(() => parseDaemonArgs(['--unknown'])).toThrow(/Unknown daemon flag/);
    const validRoots = {
      stateDir,
      defaultStateDir: '/default/state',
      envStateDir: stateDir,
      dataDir: join(root, 'data'),
      defaultDataDir: '/default/data',
      envDataDir: join(root, 'data'),
      cacheDir: join(root, 'cache'),
      defaultCacheDir: '/default/cache',
      envCacheDir: join(root, 'cache'),
      envConfigPath: join(root, 'machine.json'),
      defaultConfigPath: '/default/machine.json',
    };
    expect(() =>
      assertPluginIsolation({
        ...validRoots,
        stateDir: '/default/state',
        envStateDir: undefined,
      }),
    ).toThrow(/isolated STITCHMUX_STATE_DIR/);
    expect(() =>
      assertPluginIsolation({
        ...validRoots,
        stateDir: '/default/state',
        envStateDir: '/default/state',
      }),
    ).toThrow(/isolated STITCHMUX_STATE_DIR/);
    expect(() => assertPluginIsolation({ ...validRoots, envDataDir: undefined })).toThrow(
      /isolated STITCHMUX_DATA_DIR/,
    );
    expect(() => assertPluginIsolation({ ...validRoots, envCacheDir: undefined })).toThrow(
      /isolated STITCHMUX_CACHE_DIR/,
    );
    expect(() => assertPluginIsolation({ ...validRoots, envConfigPath: undefined })).toThrow(
      /isolated STITCHMUX_CONFIG/,
    );
    expect(() => assertPluginIsolation(validRoots)).not.toThrow();

    // Auto-update is hard-disabled in plugin mode even if releaseUrl is populated.
    expect(
      await autoUpdateOnce(
        makePluginMachine(stateDir, { releaseUrl: 'https://example.invalid/release.json' }),
      ),
    ).toBe(false);

    // `host.doctor` reports mode `'plugin'` cleanly with 0 configured providers.
    const doctor = await runHostDoctor(m, { pathEnv: '' });
    expect(doctor.mode).toBe('plugin');
    expect(doctor.providers.every((p) => p.configuredPath === null)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveSelfArgvFor & selfExecEnv work under a renamed host Bun runner with BUN_BE_BUN=1', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-bun-be-bun-'));
  try {
    // Compiled single-file executable is detected strictly by `/$bunfs/`, NEVER by basename !== 'bun'.
    expect(isCompiledBinaryUrl('file:///$bunfs/root/stitchmux')).toBe(true);
    expect(
      resolveSelfArgvFor(
        '/Applications/Host.app/Contents/MacOS/desktop-runtime',
        'file:///$bunfs/root/stitchmux',
      ),
    ).toEqual(['/Applications/Host.app/Contents/MacOS/desktop-runtime']);
    expect(
      resolveSelfArgvFor(
        '/Applications/Host.app/Contents/MacOS/desktop-runtime',
        'file:///tmp/plugin/stitchmux.js',
      ),
    ).toEqual([
      '/Applications/Host.app/Contents/MacOS/desktop-runtime',
      '/tmp/plugin/stitchmux.js',
    ]);
    expect(runningBundlePath('file:///tmp/plugin/stitchmux.js')).toBe('/tmp/plugin/stitchmux.js');
    expect(runningBundlePath('file:///tmp/src/util/env.ts')).toBeNull();
    expect(runningBundlePath('file:///$bunfs/root/stitchmux')).toBeNull();

    const env = selfExecEnv(
      { PATH: '/usr/bin' },
      '/Applications/Host.app/Contents/MacOS/desktop-runtime',
      'file:///tmp/plugin/stitchmux.js',
    );
    expect(env.BUN_BE_BUN).toBe('1');

    // Live execution proof: symlink `bun` under a non-`bun` name and execute a script with BUN_BE_BUN=1.
    const renamedRunner = join(root, 'host-desktop-runtime');
    symlinkSync(process.execPath, renamedRunner);
    const script = join(root, 'stitchmux.js');
    writeFileSync(script, "console.log('stitchmux 9.9.9');\n");
    const child = Bun.spawn([renamedRunner, script, 'version'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: selfExecEnv(process.env, renamedRunner, `file://${script}`),
    });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(out.trim()).toBe('stitchmux 9.9.9');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DirectSessionHost spawns a detached supervisor that survives restart, reports inventory without tmux, and resists PID reuse', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-host-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const m = makePluginMachine(stateDir);
  const name = 'direct-agent';
  try {
    const started = await startDirectSupervisor(m, {
      name,
      dir: root,
      sessionId: crypto.randomUUID(),
      cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    });
    expect(started.pid).toBeGreaterThan(0);
    expect(started.instance).not.toBeNull();
    const recordPath = directSupervisorPath(m, name);
    expect(statSync(recordPath).mode & 0o777).toBe(0o600);

    // Simulating daemon restart: a fresh reader discovers the detached supervisor as live without tmux.
    expect(await isDirectSessionRunning(m, name)).toBe(true);
    const direct = await listDirectSupervisors(m);
    expect(direct.live.has(name)).toBe(true);
    expect(direct.roots).toContain(started.pid);
    expect((await sessionHostRunningNames(m)).has(name)).toBe(true);
    const inv = await observedSessionInventory(m);
    expect(inv.has(name)).toBe(true);

    // Negative control for PID reuse: BOTH a bogus `startId` AND `instance: null` matching this
    // process's PID fail closed and `stopDirectSupervisor` must NEVER signal the current test process.
    const fakePath = directSupervisorPath(m, 'reused-pid');
    writeFileSync(
      fakePath,
      JSON.stringify({
        version: 1,
        name: 'reused-pid',
        pid: process.pid,
        instance: {
          platform: process.platform === 'darwin' ? 'darwin' : 'linux',
          bootId: 'wrong-boot-id',
          namespace: 'wrong-ns',
          startId: '0',
        },
        startedAt: Math.floor(Date.now() / 1000),
        generation: null,
      }),
      { mode: 0o600 },
    );
    expect(await isDirectSessionRunning(m, 'reused-pid')).toBe(false);
    const fakeStop = await stopDirectSupervisor(m, 'reused-pid');
    expect(fakeStop.killed).toBe(false);
    expect(existsSync(fakePath)).toBe(false);

    const nullInstPath = directSupervisorPath(m, 'null-instance');
    writeFileSync(
      nullInstPath,
      JSON.stringify({
        version: 1,
        name: 'null-instance',
        pid: process.pid,
        instance: null,
        startedAt: Math.floor(Date.now() / 1000),
        generation: null,
      }),
      { mode: 0o600 },
    );
    expect(await isDirectSessionRunning(m, 'null-instance')).toBe(false);
    const nullStop = await stopDirectSupervisor(m, 'null-instance');
    expect(nullStop.killed).toBe(false);
    expect(existsSync(nullInstPath)).toBe(false);

    // Graceful stop terminates the detached supervisor cleanly and removes its record.
    const stopped = await stopSession(m, name);
    expect(stopped.stopped).toBe(true);
    expect(stopped.lingering).toBeNull();
    expect(await isDirectSessionRunning(m, name)).toBe(false);
    expect(existsSync(recordPath)).toBe(false);

    // archiveControlSession also stops a running DirectSessionHost supervisor cleanly without tmux.
    const archId = crypto.randomUUID();
    const archSession = {
      name: 'direct-archive',
      dir: root,
      uuid: archId,
      registrationGeneration: archId,
      flags: [],
      archived: false,
      resumeText: 'continue',
      agent: 'claude' as const,
      runtime: 'native' as const,
      nativeSession: { runtime: 'claude' as const, id: archId, version: '2.0.0' },
      promptModules: [],
      chatEnabled: true,
    };
    await appendSession(m, archSession);
    await startDirectSupervisor(m, {
      name: archSession.name,
      dir: root,
      sessionId: archId,
      cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    });
    expect(await isDirectSessionRunning(m, archSession.name)).toBe(true);
    const archived = await archiveControlSession(m, managedPeer(m.rcPrefix, archSession));
    expect(archived.archived).toBe(true);
    expect(archived.stopped).toBe(true);
    expect(await isDirectSessionRunning(m, archSession.name)).toBe(false);
  } finally {
    await stopDirectSupervisor(m, name).catch(() => {});
    await stopDirectSupervisor(m, 'direct-archive').catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('prepareSessionWorkCommand integrates stitchkit/service-host/work cleanly when no systemd scope is available', async () => {
  const prepared = await prepareSessionWorkCommand({
    sessionId: '11111111-1111-4111-8111-111111111111',
    label: 'agent-a',
    cmd: [process.execPath, '/tmp/stitchmux.js', '_run', 'agent-a'],
    env: { STITCHMUX_PLUGIN_MODE: '1' },
    scopeManager: null,
  });
  expect(prepared.argv).toEqual([process.execPath, '/tmp/stitchmux.js', '_run', 'agent-a']);
  expect(prepared.env.STITCHMUX_PLUGIN_MODE).toBe('1');
  expect(prepared.unit).toBeNull();
});

test('verifyPluginArtifact enforces Ed25519 signature, SHA-256 and preflightBundle; plugin bootGuardStart reverts running bundle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-plugin-artifact-'));
  try {
    const keys = makeEd25519KeyPair();
    const otherKeys = makeEd25519KeyPair();
    const trust = { keys: { 'plugin-test-key': keys.publicKey } };
    const goodBody = "console.log('stitchmux 2.3.4');\n";
    const bundlePath = join(root, 'stitchmux.js');
    writeFileSync(bundlePath, goodBody);

    const manifest = releaseDocument({
      version: '2.3.4',
      notes: 'plugin release',
      url: 'https://example.invalid/stitchmux.js',
      bundle: new TextEncoder().encode(goodBody),
      commit: 'deadbeef',
      builtAt: new Date().toISOString(),
      signing: { keyId: 'plugin-test-key', privateKey: keys.privateKey },
    });

    // Positive control: signed manifest + matching SHA-256 + passing preflightBundle.
    const verified = await verifyPluginArtifact({ manifest, bundlePath, trust });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.version).toBe('2.3.4');
      expect(verified.keyId).toBe('plugin-test-key');
    }

    // Negative control 1: untrusted signing key refused.
    const wrongSig = await verifyPluginArtifact({
      manifest,
      bundlePath,
      trust: { keys: { 'plugin-test-key': otherKeys.publicKey } },
    });
    expect(wrongSig.ok).toBe(false);
    if (!wrongSig.ok) expect(wrongSig.reason).toBe('signature-refused');

    // Negative control 2: tampered bundle bytes refused by SHA-256 before preflight runs.
    writeFileSync(bundlePath, "console.log('stitchmux 2.3.4'); // tampered\n");
    const tampered = await verifyPluginArtifact({ manifest, bundlePath, trust });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.reason).toBe('sha256-mismatch');

    // Plugin-mode `bootGuardStart` reverts the actual running bundle path from `.bak` on crash loop.
    const prevBody = "console.log('stitchmux 2.3.3');\n";
    writeFileSync(`${bundlePath}.bak`, prevBody);
    const counterFile = join(root, 'boot-attempts');
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      expect(bootGuardStart(counterFile, bundlePath)).toBe('ok');
    }
    expect(bootGuardStart(counterFile, bundlePath)).toBe('revert');
    expect(readFileSync(bundlePath, 'utf8')).toBe(prevBody);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('real daemon --plugin-mode boots with 0 providers & no tmux, authenticates pre-seeded grant and serves host.doctor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-plugin-daemon-'));
  const stateDir = join(root, 'state');
  const dataDir = join(root, 'data');
  const cacheDir = join(root, 'cache');
  const configPath = join(root, 'machine.json');
  mkdirSync(join(stateDir, 'control'), { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const token = 'smg_plugin_daemon_preseeded_token_0123456789abcdef';
  writeFileSync(
    grantsStorePath({ stateDir }),
    JSON.stringify([
      {
        grantId: crypto.randomUUID(),
        appId: 'host-desktop-app',
        appNamespace: 'host-desktop-app',
        label: 'Pre-seeded plugin grant',
        scope: 'owned-only',
        operations: [...DEFAULT_APP_GRANT_OPERATIONS],
        profiles: [],
        allowedWorkspaces: [root],
        createdAt: new Date().toISOString(),
        expiresAt: null,
        revokedAt: null,
        tokenHash: hashGrantToken(token),
      },
    ]),
    { mode: 0o600 },
  );
  writeFileSync(
    configPath,
    JSON.stringify({
      rcPrefix: 'plugin-box',
      stateDir,
      projectsDir: join(root, 'claude-projects'),
      bootLabel: 'com.stitchmux.plugin.e2e',
      pluginMode: true,
    }),
    { mode: 0o600 },
  );
  const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
  const child = Bun.spawn([process.execPath, cli, 'daemon', '--plugin-mode'], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: root,
      TMPDIR: root,
      STITCHMUX_STATE_DIR: stateDir,
      STITCHMUX_DATA_DIR: dataDir,
      STITCHMUX_CACHE_DIR: cacheDir,
      STITCHMUX_CONFIG: configPath,
      STITCHMUX_TEST_HOME: root,
    },
  });
  const socket = join(stateDir, 'control', 'api.sock');
  const client = createControlClient({ socket, grantToken: token });
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(socket) && Date.now() < deadline) {
      if (child.exitCode !== null) {
        const stderr = await new Response(child.stderr).text();
        throw new Error(`plugin daemon exited early (${child.exitCode}): ${stderr}`);
      }
      await Bun.sleep(50);
    }
    expect(existsSync(socket)).toBe(true);

    // Wait briefly for server accept readiness, then query host.doctor & session.list via App Grant.
    const doctor = await client['host.doctor']({});
    expect(doctor.mode).toBe('plugin');
    expect(doctor.machine).toBe('plugin-box');
    // Under isolated HOME + minimal PATH, claude is absent and the daemon still boots cleanly.
    expect(doctor.providers.find((p) => p.provider === 'claude')?.configuredPath).toBeNull();
    const list = await client['session.list']();
    expect(list.sessions).toEqual([]);

    // Default-deny check: fleet.list stays forbidden even on an isolated plugin daemon.
    await expect(client['fleet.list']({})).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });

    // No system installation side effects (shim / LaunchAgents / stitchmux.app) created in isolated HOME.
    expect(existsSync(join(root, '.local', 'bin', 'stitchmux'))).toBe(false);
    expect(existsSync(join(root, 'Library', 'LaunchAgents'))).toBe(false);
    expect(existsSync(join(dataDir, 'app', 'stitchmux.app'))).toBe(false);
  } finally {
    await client.close();
    child.kill('SIGTERM');
    await Promise.race([child.exited, Bun.sleep(3_000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
