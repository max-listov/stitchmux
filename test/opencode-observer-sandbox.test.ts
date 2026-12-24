import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { admitOpenCode } from '../src/agent/opencode/admission.ts';
import {
  OpenCodeConnection,
  OpenCodeObserverError,
  openCodeObserverReason,
} from '../src/agent/opencode/connection.ts';
import { boundedOpenCodeFetch } from '../src/agent/opencode/http.ts';
import {
  openCodeSandboxHomeRoot,
  removeOpenCodeSandboxHome,
} from '../src/agent/opencode/sandboxHome.ts';
import { startOpenCodeServer } from '../src/agent/opencode/server.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { readControlNative } from '../src/control/nativeFeed.ts';
import { probeHostProcessSandbox } from '../src/runtime/processSandbox.ts';
import { readSelection } from '../src/runtime/selection.ts';
import {
  ManagedRuntimeStatusWriter,
  managedRuntimeRoot,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { instance } from './helpers/present.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

const FAKE_OPENCODE_SERVER = `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.19.6');
  process.exit(0);
}
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;
const hostIdx = args.indexOf('--hostname');
const hostname = hostIdx >= 0 ? args[hostIdx + 1] : '127.0.0.1';
const sessions = new Map();

const server = Bun.serve({
  hostname,
  port,
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'GET' && path === '/global/health') {
      return Response.json({ healthy: true, version: '1.19.6' });
    }
    if (req.method === 'GET' && path === '/config') {
      return Response.json({ model: 'openrouter/google/gemini-3-flash-preview' });
    }
    if (req.method === 'GET' && path === '/config/providers') {
      return Response.json({
        providers: [
          {
            id: 'openrouter',
            models: {
              'google/gemini-3-flash-preview': {
                id: 'google/gemini-3-flash-preview',
                name: 'Gemini 3 Flash Preview',
                status: 'active',
                capabilities: { input: { text: true, image: true } },
              },
            },
          },
        ],
        default: { openrouter: 'google/gemini-3-flash-preview' },
      });
    }
    if (req.method === 'GET' && path === '/agent') {
      return Response.json([{ name: 'build', mode: 'primary', hidden: false }]);
    }
    if (req.method === 'GET' && path === '/event') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': connected\\n\\n'));
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (req.method === 'POST' && path === '/session') {
      const body = await req.json();
      const id = 'ses_sandbox_live';
      const rec = {
        id,
        directory: process.cwd(),
        version: '1.19.6',
        metadata: body.metadata ?? {},
        ...(body.model ? { model: body.model } : {}),
      };
      sessions.set(id, rec);
      return Response.json(rec);
    }
    if (req.method === 'GET' && path === '/session/status') {
      return Response.json({});
    }
    if (req.method === 'GET' && path.startsWith('/session/') && path.endsWith('/message')) {
      return Response.json([]);
    }
    if (req.method === 'GET' && path.startsWith('/session/')) {
      const id = path.slice('/session/'.length);
      const rec = sessions.get(id);
      return rec ? Response.json(rec) : new Response('not found', { status: 404 });
    }
    if (req.method === 'GET' && (path === '/permission' || path === '/question')) {
      return Response.json([]);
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

test('workspace-strict sandbox isolates per-session XDG opencode dirs, reaches loopback opencode serve and serves native.read', async () => {
  const root = shortTempDir('stitchmux-oc-sandbox-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  const toolBinDir = join(root, 'tool', 'bin');
  const xdgRoot = join(root, 'xdg');
  for (const d of [stateDir, workspace, toolBinDir, xdgRoot]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const serverScript = join(toolBinDir, 'fake-opencode.ts');
  const fakeBin = join(toolBinDir, 'opencode');
  writeFileSync(serverScript, FAKE_OPENCODE_SERVER, { mode: 0o755 });
  writeFileSync(
    fakeBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(fakeBin, 0o755);

  const envFile = join(root, 'session.env');
  const xdgData = join(xdgRoot, 'data');
  const xdgCache = join(xdgRoot, 'cache');
  const xdgConfig = join(xdgRoot, 'config');
  const xdgState = join(xdgRoot, 'state');
  writeFileSync(
    envFile,
    [
      `XDG_DATA_HOME=${xdgData}`,
      `XDG_CACHE_HOME=${xdgCache}`,
      `XDG_CONFIG_HOME=${xdgConfig}`,
      `XDG_STATE_HOME=${xdgState}`,
    ].join('\n'),
    { mode: 0o600 },
  );

  const m = makeMachine({
    stateDir,
    rcPrefix: 'host-a',
    opencodeBin: fakeBin,
  });
  const sandboxProbe = await probeHostProcessSandbox(m);
  expect(sandboxProbe.available).toBe(true);

  const initial = makeSession({
    name: 'oc-sandbox',
    dir: workspace,
    agent: 'opencode',
    runtime: 'native',
    envFile,
    sandbox: 'workspace-strict',
    registrationGeneration: crypto.randomUUID(),
  });
  const abort = new AbortController();
  let server: Awaited<ReturnType<typeof startOpenCodeServer>> | null = null;
  let connection: OpenCodeConnection | null = null;
  try {
    server = await startOpenCodeServer(m, initial, abort.signal, initial);
    // Isolated per-session XDG opencode dirs were created under DATA_DIR/sandbox-opencode/<uuid>,
    // while shared/envFile XDG dirs were NOT created or mounted.
    const sandboxRoot = openCodeSandboxHomeRoot(initial);
    for (const dir of [
      join(sandboxRoot, 'data', 'opencode'),
      join(sandboxRoot, 'cache', 'opencode'),
      join(sandboxRoot, 'config', 'opencode'),
      join(sandboxRoot, 'state', 'opencode'),
    ]) {
      expect(existsSync(dir)).toBe(true);
    }
    for (const sharedDir of [
      join(xdgData, 'opencode'),
      join(xdgCache, 'opencode'),
      join(xdgConfig, 'opencode'),
      join(xdgState, 'opencode'),
    ]) {
      expect(existsSync(sharedDir)).toBe(false);
    }

    // Admit without explicit modelSelection — picks up GET /config default model over loopback!
    privateRuntimeDirectory(managedRuntimeRoot(m, initial));
    const admitted = await admitOpenCode(m, initial, server, true, abort.signal);
    expect(admitted.nativeSession?.id).toBe('ses_sandbox_live');
    expect(readSelection(m, admitted)?.options).toEqual({
      runtime: 'opencode',
      model: { provider: 'openrouter', model: 'google/gemini-3-flash-preview' },
    });
    await writeSessionsUnlocked(m, [admitted]);

    connection = new OpenCodeConnection(m, admitted, server);
    await connection.open(abort.signal);
    await connection.tick(AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]));

    const status = readManagedRuntimeStatus(m, admitted);
    expect(status.status).toBe('live');
    expect(status.snapshot?.connected).toBe(true);
    expect(status.snapshot?.state).toBe('idle');

    const feed = readControlNative(m, managedPeer(m.rcPrefix, admitted), null);
    expect(feed.status).toBe('live');
    expect(feed.state).toBe('idle');
    expect(feed.nativeSession?.id).toBe('ses_sandbox_live');
  } finally {
    abort.abort();
    await connection?.close('stopped');
    await server?.close();
    removeOpenCodeSandboxHome(initial);
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenCodeConnection attributes slow open-catalog, tick-status and SSE failures precisely in status and native.read', async () => {
  const root = shortTempDir('stitchmux-oc-observer-err-');
  const m = makeMachine({ stateDir: join(root, 'state'), rcPrefix: 'host-a' });
  const session = makeSession({
    name: 'oc-timeout',
    dir: root,
    agent: 'opencode',
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'opencode', id: 'ses_timeout', version: '1.19.6' },
  });
  await writeSessionsUnlocked(m, [session]);
  new ManagedRuntimeStatusWriter(m, session);

  let mode: 'stall-catalog' | 'stall-status' | 'sse-503' = 'stall-catalog';
  const mockServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/event') {
        if (mode === 'sse-503') return new Response('event down', { status: 503 });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(': ok\n\n'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (path === '/config/providers') {
        if (mode === 'stall-catalog') await Bun.sleep(2_000);
        return Response.json({ providers: [], default: {} });
      }
      if (path === '/agent') return Response.json([]);
      if (path === '/session/ses_timeout/message') return Response.json([]);
      if (path === '/permission' || path === '/question') return Response.json([]);
      if (path === '/session/status') {
        if (mode === 'stall-status') await Bun.sleep(2_000);
        return Response.json({});
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Live child simulates a running-but-stalled `opencode serve` process so status reads report the
  // exact observer timeout reason rather than `producer-stopped`.
  const liveChild = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60_000)'], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const makeServerHandle = () => ({
    client: createOpencodeClient({
      baseUrl: mockServer.url.href,
      fetch: boundedOpenCodeFetch,
      throwOnError: true,
    }),
    child: liveChild,
    version: '1.19.6',
    close: async () => {},
    stderr: () => '',
  });

  try {
    // 1. Catalog read timeout during open() names `open-catalog` and surfaces in native.read.
    mode = 'stall-catalog';
    const connCatalog = new OpenCodeConnection(m, session, makeServerHandle(), {
      openReadTimeoutMs: 120,
    });
    let catalogErr: unknown;
    try {
      await connCatalog.open(new AbortController().signal);
    } catch (error) {
      catalogErr = error;
    }
    expect(catalogErr).toBeInstanceOf(OpenCodeObserverError);
    expect(instance(catalogErr, OpenCodeObserverError).step).toBe('open-catalog');
    expect(instance(catalogErr, OpenCodeObserverError).timedOut).toBe(true);
    const catalogReason = openCodeObserverReason(catalogErr);
    expect(catalogReason).toBe('observer-timeout:open-catalog');
    await connCatalog.close(catalogReason);
    expect(() => readControlNative(m, managedPeer(m.rcPrefix, session), null)).toThrow(
      'Native projection is observer-timeout:open-catalog',
    );

    // 2. Status poll timeout during tick() names `tick-status`.
    mode = 'stall-status';
    const connTick = new OpenCodeConnection(m, session, makeServerHandle());
    let tickErr: unknown;
    try {
      // Allow open() to complete by keeping status fast during open, then stall during tick.
      mode = 'sse-503';
      // First verify SSE 503 preserves exact cause through onSseError (surfaces on open or next tick).
      const connSse = new OpenCodeConnection(m, session, makeServerHandle());
      let sseErr: unknown;
      try {
        await connSse.open(new AbortController().signal);
        for (let i = 0; i < 400; i++) {
          const st = readManagedRuntimeStatus(m, session);
          if (st.reason === 'observer-failed:event-stream') break;
          await Bun.sleep(25);
        }
        await connSse.tick(AbortSignal.timeout(1_000));
      } catch (error) {
        sseErr = error;
      }
      expect(sseErr).toBeInstanceOf(OpenCodeObserverError);
      expect(instance(sseErr, OpenCodeObserverError).step).toBe('event-stream');
      expect(instance(sseErr, OpenCodeObserverError).message).toContain(
        'SSE failed: 503',
      );
      expect(openCodeObserverReason(sseErr)).toBe('observer-failed:event-stream');
      await connSse.close(openCodeObserverReason(sseErr));

      // Now open cleanly and stall tick-status.
      mode = 'stall-status';
      // Temporarily serve fast status only for open(), then stall on tick().
      let statusCalls = 0;
      const tickServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === '/event') {
            return new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(new TextEncoder().encode(': ok\n\n'));
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            );
          }
          if (path === '/config/providers')
            return Response.json({ providers: [], default: {} });
          if (path === '/agent') return Response.json([]);
          if (path === '/session/ses_timeout/message') return Response.json([]);
          if (path === '/permission' || path === '/question') return Response.json([]);
          if (path === '/session/status') {
            if (++statusCalls >= 2) await Bun.sleep(2_000);
            return Response.json({});
          }
          return new Response('not found', { status: 404 });
        },
      });
      const connTickLive = new OpenCodeConnection(m, session, {
        client: createOpencodeClient({
          baseUrl: tickServer.url.href,
          fetch: boundedOpenCodeFetch,
          throwOnError: true,
        }),
        child: liveChild,
        version: '1.19.6',
        close: async () => {},
        stderr: () => '',
      });
      try {
        await connTickLive.open(new AbortController().signal);
        try {
          await connTickLive.tick(AbortSignal.timeout(120));
        } catch (error) {
          tickErr = error;
        }
        expect(tickErr).toBeInstanceOf(OpenCodeObserverError);
        expect(instance(tickErr, OpenCodeObserverError).step).toBe('tick-status');
        expect(instance(tickErr, OpenCodeObserverError).timedOut).toBe(true);
        expect(openCodeObserverReason(tickErr)).toBe('observer-timeout:tick-status');
      } finally {
        await connTickLive.close('stopped');
        await tickServer.stop(true);
      }
    } finally {
      await connTick.close('stopped');
    }
  } finally {
    liveChild.kill();
    await liveChild.exited;
    await mockServer.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('boundedOpenCodeFetch disables implicit timeout while honoring explicit AbortSignal', async () => {
  const slow = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch() {
      await Bun.sleep(2_000);
      return Response.json({ late: true });
    },
  });
  try {
    const started = performance.now();
    await expect(
      boundedOpenCodeFetch(
        new Request(slow.url.href, { signal: AbortSignal.timeout(80) }),
      ),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(performance.now() - started).toBeLessThan(1_000);
  } finally {
    await slow.stop(true);
  }
});
