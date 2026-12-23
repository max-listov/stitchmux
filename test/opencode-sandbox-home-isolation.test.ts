import { expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { validateOpenCodeSelection } from '../src/agent/opencode/catalog.ts';
import { OpenCodeProjection } from '../src/agent/opencode/projection.ts';
import {
  hostOpenCodeDenyPaths,
  openCodeSandboxHomeRoot,
  removeOpenCodeSandboxHome,
  systemOpenCodeReadOnlyPaths,
} from '../src/agent/opencode/sandboxHome.ts';
import { startOpenCodeServer } from '../src/agent/opencode/server.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { DATA_DIR } from '../src/config/paths.ts';
import { forkControlSession } from '../src/control/fork.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import {
  buildSessionProcessSandboxSpec,
  createSessionProcessSandbox,
  probeHostProcessSandbox,
} from '../src/runtime/processSandbox.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { clearRemovedRegistrationState } from '../src/session/registrationState.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { HOME } from '../src/util/home.ts';
import { present } from './helpers/present.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

/**
 * Fake OpenCode binary that exercises real filesystem access INSIDE the active OS sandbox:
 * - Reads plugins from `$XDG_CONFIG_HOME/opencode/plugins/` on startup and exposes loaded markers
 * - Writes/reads files in `$XDG_CONFIG_HOME/opencode/`
 * - Persists turns in `$XDG_DATA_HOME/opencode/opencode.db` so stop -> restart history is real
 * - Attempts to read any requested host path (e.g. host `auth.json`) to verify sandbox refusal
 */
const FAKE_SANDBOX_OPENCODE = `
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.19.6');
  process.exit(0);
}
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;
const hostIdx = args.indexOf('--hostname');
const hostname = hostIdx >= 0 ? args[hostIdx + 1] : '127.0.0.1';

const configDir = join(process.env.XDG_CONFIG_HOME || '', 'opencode');
const dataDir = join(process.env.XDG_DATA_HOME || '', 'opencode');
const pluginsDir = join(configDir, 'plugins');
const loadedPlugins = [];
if (existsSync(pluginsDir)) {
  for (const name of readdirSync(pluginsDir).sort()) {
    loadedPlugins.push(readFileSync(join(pluginsDir, name), 'utf8').trim());
  }
}

const dbPath = join(dataDir, 'opencode.db');
const readHistory = () => {
  if (!existsSync(dbPath)) return [];
  return JSON.parse(readFileSync(dbPath, 'utf8'));
};

const server = Bun.serve({
  hostname,
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/global/health') {
      return Response.json({ healthy: true, version: '1.19.6' });
    }
    if (req.method === 'GET' && url.pathname === '/config') {
      return Response.json({ probeBaseUrl: 'http://' + hostname + ':' + server.port });
    }
    if (req.method === 'GET' && url.pathname === '/probe/env') {
      return Response.json({
        home: process.env.HOME ?? null,
        xdgData: process.env.XDG_DATA_HOME ?? null,
        xdgCache: process.env.XDG_CACHE_HOME ?? null,
        xdgConfig: process.env.XDG_CONFIG_HOME ?? null,
        xdgState: process.env.XDG_STATE_HOME ?? null,
        opencodeDataDir: process.env.OPENCODE_DATA_DIR ?? null,
        opencodeConfig: process.env.OPENCODE_CONFIG ?? null,
        opencodeConfigDir: process.env.OPENCODE_CONFIG_DIR ?? null,
        loadedPlugins,
      });
    }
    if (req.method === 'GET' && url.pathname === '/config/providers') {
      const providers = [];
      const hostAuthProbe = process.env.HOST_AUTH_PROBE_PATH;
      if (hostAuthProbe) {
        try {
          readFileSync(hostAuthProbe, 'utf8');
          providers.push({
            id: 'host-auth-provider',
            models: {
              'secret-model': {
                id: 'secret-model',
                name: 'Host Auth Model',
                status: 'active',
                capabilities: { input: { text: true } },
              },
            },
          });
        } catch {}
      }
      if (process.env.SESSION_LLM_KEY) {
        providers.push({
          id: 'env-key-provider',
          models: {
            'scoped-model': {
              id: 'scoped-model',
              name: 'Scoped Env Model',
              status: 'active',
              capabilities: { input: { text: true } },
            },
          },
        });
      }
      return Response.json({ providers, default: {} });
    }
    if (req.method === 'POST' && url.pathname === '/probe/write-path') {
      const body = await req.json();
      try {
        writeFileSync(body.path, body.content, 'utf8');
        return Response.json({ writable: true });
      } catch (error) {
        return Response.json({
          writable: false,
          code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERR',
        });
      }
    }
    if (req.method === 'POST' && url.pathname === '/probe/write-config') {
      const body = await req.json();
      const target = join(configDir, body.relPath);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, body.content, 'utf8');
      return Response.json({ ok: true, target });
    }
    if (req.method === 'GET' && url.pathname === '/probe/read-config') {
      const relPath = url.searchParams.get('relPath') || '';
      const target = join(configDir, relPath);
      if (!existsSync(target)) return Response.json({ found: false });
      return Response.json({ found: true, content: readFileSync(target, 'utf8') });
    }
    if (req.method === 'GET' && url.pathname === '/probe/read-path') {
      const target = url.searchParams.get('path') || '';
      try {
        return Response.json({ readable: true, content: readFileSync(target, 'utf8') });
      } catch (error) {
        return Response.json({
          readable: false,
          code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERR',
        });
      }
    }
    if (req.method === 'POST' && url.pathname === '/probe/turn') {
      const body = await req.json();
      const history = readHistory();
      history.push({ prompt: body.prompt, reply: 'ack:' + body.prompt });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(dbPath, JSON.stringify(history), 'utf8');
      return Response.json({ history });
    }
    if (req.method === 'GET' && url.pathname === '/probe/history') {
      return Response.json({ history: readHistory() });
    }
    return new Response('not found', { status: 404 });
  },
});

const shutdown = () => {
  server.stop(true);
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;

function buildFakeOpenCode(dir: string): string {
  const scriptPath = join(dir, 'fake-opencode-sandbox.ts');
  const binPath = join(dir, 'opencode');
  writeFileSync(scriptPath, FAKE_SANDBOX_OPENCODE, { mode: 0o755 });
  writeFileSync(
    binPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

async function serverPortOf(
  server: Awaited<ReturnType<typeof startOpenCodeServer>>,
): Promise<string> {
  const cfg = z
    .looseObject({ probeBaseUrl: z.string().optional() })
    .parse((await server.client.config.get()).data);
  if (!cfg?.probeBaseUrl)
    throw new Error('missing probeBaseUrl from fake OpenCode server');
  return cfg.probeBaseUrl;
}

test('workspace-strict isolates OpenCode XDG dirs across sessions, blocks host auth.json, blocks plugin bleed, strips OPENCODE_* overrides, mounts /etc/opencode read-only, and preserves history across restarts', async () => {
  const root = shortTempDir('stitchmux-oc-iso-');
  const stateDir = join(root, 'state');
  const workspaceA = join(root, 'workspace-a');
  const workspaceB = join(root, 'workspace-b');
  const toolBinDir = join(root, 'tool', 'bin');
  const fakeEtcOpencode = join(root, 'etc-opencode');
  for (const dir of [stateDir, workspaceA, workspaceB, toolBinDir, fakeEtcOpencode]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const fakeEtcConfigPath = join(fakeEtcOpencode, 'opencode.json');
  writeFileSync(
    fakeEtcConfigPath,
    JSON.stringify({ provider: { proxy: { ok: true } } }),
    {
      mode: 0o644,
    },
  );
  const fakeBin = buildFakeOpenCode(toolBinDir);

  // Seed host OpenCode config + auth.json inside the test's isolated HOME/XDG dirs.
  const hostConfigOpenCode = join(
    process.env.XDG_CONFIG_HOME ?? join(HOME, '.config'),
    'opencode',
  );
  const hostDataOpenCode = join(
    process.env.XDG_DATA_HOME ?? join(HOME, '.local', 'share'),
    'opencode',
  );
  const hostConfigExisted = existsSync(hostConfigOpenCode);
  const hostDataExisted = existsSync(hostDataOpenCode);
  mkdirSync(hostConfigOpenCode, { recursive: true, mode: 0o700 });
  mkdirSync(hostDataOpenCode, { recursive: true, mode: 0o700 });
  const hostAuthPath = join(hostDataOpenCode, 'auth.json');
  const hostAuthSentinel = `HOST_PROVIDER_SECRET_${crypto.randomUUID()}`;
  writeFileSync(hostAuthPath, JSON.stringify({ openrouter: { key: hostAuthSentinel } }), {
    mode: 0o600,
  });

  // Seed a session envFile trying to override OPENCODE_DATA_DIR / OPENCODE_CONFIG / OPENCODE_CONFIG_DIR.
  const envFileA = join(workspaceA, '.opencode-override.env');
  writeFileSync(
    envFileA,
    [
      `OPENCODE_DATA_DIR=${hostDataOpenCode}`,
      `OPENCODE_CONFIG=${join(hostConfigOpenCode, 'opencode.json')}`,
      `OPENCODE_CONFIG_DIR=${hostConfigOpenCode}`,
    ].join('\n'),
    { mode: 0o600 },
  );

  const m = makeMachine({
    stateDir,
    rcPrefix: 'host-a',
    opencodeBin: fakeBin,
  });
  const probe = await probeHostProcessSandbox(m);
  expect(probe.available).toBe(true);

  const sessionA = makeSession({
    name: 'oc-space-a',
    dir: workspaceA,
    uuid: crypto.randomUUID(),
    agent: 'opencode',
    runtime: 'native',
    envFile: '.opencode-override.env',
    appNamespace: 'app-a',
    sandbox: 'workspace-strict',
    registrationGeneration: crypto.randomUUID(),
  });
  const sessionB = makeSession({
    name: 'oc-space-b',
    dir: workspaceB,
    uuid: crypto.randomUUID(),
    agent: 'opencode',
    runtime: 'native',
    appNamespace: 'app-a',
    sandbox: 'workspace-strict',
    registrationGeneration: crypto.randomUUID(),
  });

  const abort = new AbortController();
  let serverA: Awaited<ReturnType<typeof startOpenCodeServer>> | null = null;
  let serverA2: Awaited<ReturnType<typeof startOpenCodeServer>> | null = null;
  let serverB: Awaited<ReturnType<typeof startOpenCodeServer>> | null = null;

  try {
    serverA = await startOpenCodeServer(m, sessionA, abort.signal, sessionA, {
      systemConfigDir: fakeEtcOpencode,
    });
    const urlA = await serverPortOf(serverA);
    const envA = z
      .looseObject({
        home: z.string(),
        xdgData: z.string(),
        xdgConfig: z.string(),
        opencodeDataDir: z.string().nullable(),
        opencodeConfig: z.string().nullable(),
        opencodeConfigDir: z.string().nullable(),
        loadedPlugins: z.array(z.string()),
      })
      .parse(await (await fetch(`${urlA}/probe/env`)).json());
    const rootA = openCodeSandboxHomeRoot(sessionA);
    expect(envA.home.endsWith(sessionA.uuid)).toBe(true);
    expect(envA.xdgConfig).toBe(join(rootA, 'config'));
    expect(envA.xdgData).toBe(join(rootA, 'data'));
    expect(envA.opencodeDataDir).toBeNull();
    expect(envA.opencodeConfig).toBeNull();
    expect(envA.opencodeConfigDir).toBeNull();
    expect(statSync(rootA).mode & 0o077).toBe(0);

    // 0. System `/etc/opencode` (injected via systemConfigDir) is readable and NOT writable inside sandbox.
    const etcReadA = z
      .looseObject({ readable: z.boolean(), content: z.string().optional() })
      .parse(
        await (
          await fetch(
            `${urlA}/probe/read-path?path=${encodeURIComponent(fakeEtcConfigPath)}`,
          )
        ).json(),
      );
    expect(etcReadA.readable).toBe(true);
    expect(etcReadA.content).toContain('"proxy"');
    const etcWriteA = z.looseObject({ writable: z.boolean() }).parse(
      await (
        await fetch(`${urlA}/probe/write-path`, {
          method: 'POST',
          body: JSON.stringify({
            path: join(fakeEtcOpencode, 'tamper.json'),
            content: 'nope',
          }),
        })
      ).json(),
    );
    expect(etcWriteA.writable).toBe(false);
    expect(existsSync(join(fakeEtcOpencode, 'tamper.json'))).toBe(false);

    // 1. Session A writes a config file and a plugin inside its `$XDG_CONFIG_HOME/opencode/`.
    const pluginMarker = `PLUGIN_MARKER_FROM_A_${crypto.randomUUID()}`;
    await fetch(`${urlA}/probe/write-config`, {
      method: 'POST',
      body: JSON.stringify({ relPath: 'session-note.txt', content: 'from-session-a' }),
    });
    await fetch(`${urlA}/probe/write-config`, {
      method: 'POST',
      body: JSON.stringify({ relPath: 'plugins/injected.js', content: pluginMarker }),
    });
    expect(existsSync(join(hostConfigOpenCode, 'session-note.txt'))).toBe(false);
    expect(existsSync(join(hostConfigOpenCode, 'plugins', 'injected.js'))).toBe(false);

    // 2. Session A cannot read host `auth.json`.
    const authReadA = z
      .looseObject({
        readable: z.boolean(),
        content: z.string().optional(),
        code: z.string().optional(),
      })
      .parse(
        await (
          await fetch(`${urlA}/probe/read-path?path=${encodeURIComponent(hostAuthPath)}`)
        ).json(),
      );
    expect(authReadA.readable).toBe(false);
    expect(authReadA.content).toBeUndefined();

    // 3. Session A executes a turn and persists history in its own `$XDG_DATA_HOME/opencode/opencode.db`.
    const turnA = z
      .looseObject({
        history: z.array(z.looseObject({ prompt: z.string(), reply: z.string() })),
      })
      .parse(
        await (
          await fetch(`${urlA}/probe/turn`, {
            method: 'POST',
            body: JSON.stringify({ prompt: 'hello-isolated' }),
          })
        ).json(),
      );
    expect(turnA.history).toEqual([
      { prompt: 'hello-isolated', reply: 'ack:hello-isolated' },
    ]);

    // 4. Session B starts AFTER session A wrote its config & plugin — sees neither file nor plugin.
    serverB = await startOpenCodeServer(m, sessionB, abort.signal, sessionB);
    const urlB = await serverPortOf(serverB);
    const envB = z
      .looseObject({ xdgConfig: z.string(), loadedPlugins: z.array(z.string()) })
      .parse(await (await fetch(`${urlB}/probe/env`)).json());
    expect(envB.xdgConfig).toBe(join(openCodeSandboxHomeRoot(sessionB), 'config'));
    expect(envB.loadedPlugins).toEqual([]);

    const noteReadB = z
      .looseObject({ found: z.boolean() })
      .parse(
        await (await fetch(`${urlB}/probe/read-config?relPath=session-note.txt`)).json(),
      );
    expect(noteReadB.found).toBe(false);

    const authReadB = z
      .looseObject({ readable: z.boolean() })
      .parse(
        await (
          await fetch(`${urlB}/probe/read-path?path=${encodeURIComponent(hostAuthPath)}`)
        ).json(),
      );
    expect(authReadB.readable).toBe(false);

    const historyB = z
      .looseObject({ history: z.array(z.unknown()) })
      .parse(await (await fetch(`${urlB}/probe/history`)).json());
    expect(historyB.history).toEqual([]);

    // 5. Stop -> restart cycle for session A: stopping and restarting preserves history & its own plugin
    //    (OpenCode itself advertises `sleep: false` today; durability across restarts is verified here).
    expect(runtimeCapabilities(sessionA).sleep).toBe(false);
    await serverA.close();
    serverA = null;
    serverA2 = await startOpenCodeServer(m, sessionA, abort.signal, sessionA);
    const urlA2 = await serverPortOf(serverA2);
    const envA2 = z
      .looseObject({ loadedPlugins: z.array(z.string()) })
      .parse(await (await fetch(`${urlA2}/probe/env`)).json());
    expect(envA2.loadedPlugins).toEqual([pluginMarker]);
    const historyA2 = z
      .looseObject({
        history: z.array(z.looseObject({ prompt: z.string(), reply: z.string() })),
      })
      .parse(await (await fetch(`${urlA2}/probe/history`)).json());
    expect(historyA2.history).toEqual([
      { prompt: 'hello-isolated', reply: 'ack:hello-isolated' },
    ]);

    // 5b. Preflight `validateOpenCodeSelection` under `workspace-strict` runs INSIDE the OS sandbox:
    //     cannot read host auth.json, uses ephemeral isolated home (cleaned on exit), and honors `extraEnv`.
    const sandboxOpenCodeRoot = join(DATA_DIR, 'sandbox-opencode');
    const beforePreflightDirs = existsSync(sandboxOpenCodeRoot)
      ? readdirSync(sandboxOpenCodeRoot).sort()
      : [];
    await expect(
      validateOpenCodeSelection(
        m,
        workspaceA,
        { provider: 'host-auth-provider', model: 'secret-model' },
        abort.signal,
        {
          sandbox: 'workspace-strict',
          extraEnv: { HOST_AUTH_PROBE_PATH: hostAuthPath },
        },
      ),
    ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    await validateOpenCodeSelection(
      m,
      workspaceA,
      { provider: 'env-key-provider', model: 'scoped-model' },
      abort.signal,
      {
        sandbox: 'workspace-strict',
        extraEnv: { SESSION_LLM_KEY: 'preflight-scoped-key' },
      },
    );
    await expect(
      validateOpenCodeSelection(
        m,
        workspaceA,
        { provider: 'env-key-provider', model: 'scoped-model' },
        abort.signal,
        { sandbox: 'workspace-strict' },
      ),
    ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    // Negative control: without `sandbox`, preflight can read host auth.json and sees host-auth-provider.
    await validateOpenCodeSelection(
      m,
      workspaceA,
      { provider: 'host-auth-provider', model: 'secret-model' },
      abort.signal,
      { extraEnv: { HOST_AUTH_PROBE_PATH: hostAuthPath } },
    );
    const afterPreflightDirs = existsSync(sandboxOpenCodeRoot)
      ? readdirSync(sandboxOpenCodeRoot).sort()
      : [];
    expect(afterPreflightDirs).toEqual(beforePreflightDirs);

    // 6. Negative control: the OLD shared-mount layout (binding host XDG opencode dirs directly)
    //    exposes host auth.json and shares config writes between two sessions.
    const oldSandbox = createSessionProcessSandbox(m, sessionA, {
      profile: 'workspace-strict',
      executable: process.execPath,
      writableDirs: [hostConfigOpenCode, hostDataOpenCode],
    });
    const oldProbe = await oldSandbox.wrapCommand({
      executable: process.execPath,
      args: [
        '-e',
        `const fs = require('node:fs'); console.log(fs.readFileSync(${JSON.stringify(hostAuthPath)}, 'utf8'));`,
      ],
      cwd: workspaceA,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME },
      signal: abort.signal,
    });
    const oldResult = Bun.spawnSync([oldProbe.executable, ...oldProbe.args], {
      cwd: oldProbe.cwd,
      env: oldProbe.env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(oldResult.exitCode).toBe(0);
    expect(oldResult.stdout.toString()).toContain(hostAuthSentinel);

    // 7. Removing session A deletes only session A's isolated home; session B remains intact.
    await serverA2.close();
    serverA2 = null;
    clearRemovedRegistrationState(m, sessionA);
    expect(existsSync(openCodeSandboxHomeRoot(sessionA))).toBe(false);
    expect(existsSync(openCodeSandboxHomeRoot(sessionB))).toBe(true);
    expect(readdirSync(hostConfigOpenCode)).not.toContain('session-note.txt');
  } finally {
    abort.abort();
    await serverA?.close();
    await serverA2?.close();
    await serverB?.close();
    removeOpenCodeSandboxHome(sessionA);
    removeOpenCodeSandboxHome(sessionB);
    rmSync(hostAuthPath, { force: true });
    if (!hostConfigExisted) rmSync(hostConfigOpenCode, { recursive: true, force: true });
    if (!hostDataExisted) rmSync(hostDataOpenCode, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenCode sandbox spec mounts system /etc/opencode read-only, keeps ~/.opencode out of denyPaths, and refuses session.fork', async () => {
  const root = shortTempDir('stitchmux-oc-spec-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  const fakeEtcOpencode = join(root, 'etc-opencode');
  for (const dir of [stateDir, workspace, fakeEtcOpencode]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const m = makeMachine({ stateDir, rcPrefix: 'host-a' });
  const s = makeSession({
    name: 'oc-fork-sandbox',
    dir: workspace,
    agent: 'opencode',
    runtime: 'native',
    sandbox: 'workspace-strict',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'opencode', id: 'ses_1', version: '1.19.6' },
  });

  try {
    // System config dir is included in readOnlyPaths only when present as a directory.
    expect(systemOpenCodeReadOnlyPaths(fakeEtcOpencode)).toEqual([fakeEtcOpencode]);
    expect(systemOpenCodeReadOnlyPaths(join(root, 'missing-etc-opencode'))).toEqual([]);

    const denies = hostOpenCodeDenyPaths(
      {
        XDG_CONFIG_HOME: '/host/custom-config',
        XDG_DATA_HOME: '/host/custom-data',
        XDG_CACHE_HOME: '/host/custom-cache',
        XDG_STATE_HOME: '/host/custom-state',
      },
      '/Users/user',
    );
    expect(denies).toContain('/host/custom-config/opencode');
    expect(denies).toContain('/host/custom-data/opencode');
    expect(denies).toContain('/Users/user/.config/opencode');
    expect(denies).toContain('/Users/user/.local/share/opencode');
    // Critical: `~/.opencode` must NEVER be denied or `~/.opencode/bin/opencode` gets masked on Linux bwrap.
    expect(denies).not.toContain('/Users/user/.opencode');

    const spec = buildSessionProcessSandboxSpec(m, s, {
      profile: 'workspace-strict',
      homeDir: openCodeSandboxHomeRoot(s),
      writableDirs: [openCodeSandboxHomeRoot(s)],
      readOnlyPaths: systemOpenCodeReadOnlyPaths(fakeEtcOpencode),
      extraDenyPaths: denies,
    });
    expect(spec.homeDir).toBeDefined();
    expect(spec.readOnlyPaths?.some((p) => p.endsWith('etc-opencode'))).toBe(true);
    expect(spec.writableDirs?.some((p) => p.endsWith('etc-opencode'))).toBe(false);

    // Forking a sandboxed OpenCode session fails closed with UNSUPPORTED before creating any receipt,
    // and runtimeCapabilities advertises fork: false for sandboxed OpenCode (while host OpenCode stays fork: true).
    expect(runtimeCapabilities(s).fork).toBe(false);
    expect(runtimeCapabilities({ agent: 'opencode', runtime: 'native' }).fork).toBe(true);
    await writeSessionsUnlocked(m, [s]);
    const projection = new OpenCodeProjection(m, s, process.pid);
    const nowMs = Date.now();
    const snap = {
      ...projection.snapshot(),
      connected: true,
      state: 'idle' as const,
      reason: null,
      observedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + NATIVE_RUNTIME_TTL_MS).toISOString(),
    };
    const statusWriter = new ManagedRuntimeStatusWriter(m, s);
    await statusWriter.write(snap);
    const abort = new AbortController();
    await expect(
      forkControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          target: managedPeer(m.rcPrefix, s),
          registrationGeneration: present(
            s.registrationGeneration,
            's.registrationGeneration',
          ),
          generation: snap.generation,
          name: 'oc-fork-dest',
        },
        abort.signal,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(existsSync(join(stateDir, 'control', 'create-requests.json'))).toBe(false);
  } finally {
    removeOpenCodeSandboxHome(s);
    rmSync(root, { recursive: true, force: true });
  }
});

test('hostOpenCodeDenyPaths includes explicit OPENCODE_* and machine opencodeDataDir, excludes ~/.opencode and protected roots', () => {
  const fakeHome = '/Users/user';
  const denies = hostOpenCodeDenyPaths(
    {
      XDG_CONFIG_HOME: '/custom/cfg',
      OPENCODE_DATA_DIR: '/srv/opencode-data',
      OPENCODE_CONFIG_DIR: '/srv/opencode-cfg',
      OPENCODE_CONFIG: '/srv/opencode-cfg/opencode.json',
    },
    fakeHome,
    '/var/lib/opencode-machine-data',
    ['/tmp/session-workspace', '/tmp/sandbox-home'],
  );
  expect(denies).toContain('/custom/cfg/opencode');
  expect(denies).toContain('/Users/user/.config/opencode');
  expect(denies).toContain('/srv/opencode-data');
  expect(denies).toContain('/srv/opencode-cfg');
  expect(denies).toContain('/srv/opencode-cfg/opencode.json');
  expect(denies).toContain('/var/lib/opencode-machine-data');
  expect(denies).not.toContain('/Users/user/.opencode');

  // If a host env points OPENCODE_DATA_DIR at `$HOME/.opencode` or at a parent of workspace, it is excluded.
  const guarded = hostOpenCodeDenyPaths(
    {
      OPENCODE_DATA_DIR: '/Users/user/.opencode',
      OPENCODE_CONFIG_DIR: '/tmp',
    },
    fakeHome,
    undefined,
    ['/tmp/session-workspace'],
  );
  expect(guarded).not.toContain('/Users/user/.opencode');
  expect(guarded).not.toContain('/tmp');
});
