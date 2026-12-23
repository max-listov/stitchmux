import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { EXECUTOR_ENV_KEY_PATTERN } from 'stitchkit/agent-executor';
import { z } from 'zod';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { ClaudeNativeOwner } from '../src/agent/claude/native/owner.ts';
import { OwnedCodexConnection } from '../src/agent/codex/owned/connection.ts';
import { ownedCodexSocket } from '../src/agent/codex/owned/paths.ts';
import {
  buildOwnedCodexProcessEnv,
  runOwnedCodexProcess,
} from '../src/agent/codex/owned/process.ts';
import { stableJson } from '../src/agent/launch/launchInputs.ts';
import { computeStamp } from '../src/agent/launch/launchStamp.ts';
import { OpenCodeProjection } from '../src/agent/opencode/projection.ts';
import {
  openCodeSandboxHomeRoot,
  prepareOpenCodeSandboxHome,
  removeOpenCodeSandboxHome,
} from '../src/agent/opencode/sandboxHome.ts';
import { startOpenCodeServer } from '../src/agent/opencode/server.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ContentProducer } from '../src/content/producer.ts';
import { forkControlSession } from '../src/control/fork.ts';
import { createGrantPairingRequest } from '../src/control/grants/requestsStore.ts';
import {
  grantsStorePath,
  hashGrantToken,
  issueAppGrant,
} from '../src/control/grants/store.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { observe } from '../src/events/observe.ts';
import { MonitoringPublisher } from '../src/monitoring/publish.ts';
import {
  envOverlayFingerprint,
  envOverlayPath,
  migrateEnvOverlay,
  readEnvOverlay,
  readEnvOverlayKeysSafe,
  writeEnvOverlay,
} from '../src/runtime/envOverlay.ts';
import {
  isReservedSessionEnvName,
  SESSION_ENV_NAME_RE,
  SessionEnvironmentSchema,
  SessionEnvNameSchema,
} from '../src/runtime/envOverlaySchema.ts';
import { readRuntimeOwnership } from '../src/runtime/ownership.ts';
import {
  declaredSessionEnvKeys,
  probeHostProcessSandbox,
} from '../src/runtime/processSandbox.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import {
  ManagedRuntimeStatusWriter,
  managedRuntimeRoot,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { stopSessionHost } from '../src/session/host.ts';
import { clearProvisionalSessionOverlays } from '../src/session/registrationState.ts';
import { loadSessions, writeSessionsUnlocked } from '../src/session/registry.ts';
import { sleepSession } from '../src/session/sleep/operations.ts';
import { idleProof } from '../src/session/sleep/proof.ts';
import { wakeSession } from '../src/session/sleep/wake.ts';
import { startSession } from '../src/session/start.ts';
import { writeLaunchStamp } from '../src/session/status.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { present } from './helpers/present.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

function isAtomicTempFile(name: string): boolean {
  return name.startsWith('.stitchkit-') && name.endsWith('.tmp');
}

/** Collect every regular file recursively under `dir` and return paths whose contents match `needle`. */
function findFilesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  if (!existsSync(dir)) return hits;
  const walk = (current: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      if (
        z
          .looseObject({
            errno: z.number().optional(),
            code: z.string().optional(),
            path: z.string().optional(),
            syscall: z.string().optional(),
            name: z.string(),
            message: z.string(),
            stack: z.string().optional(),
            cause: z.unknown().optional(),
          })
          .parse(error)?.code === 'ENOENT'
      )
        return;
      throw error;
    }
    for (const entry of entries) {
      if (isAtomicTempFile(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          const text = readFileSync(full, 'utf8');
          if (text.includes(needle)) hits.push(full);
        } catch (error) {
          if (
            z
              .looseObject({
                errno: z.number().optional(),
                code: z.string().optional(),
                path: z.string().optional(),
                syscall: z.string().optional(),
                name: z.string(),
                message: z.string(),
                stack: z.string().optional(),
                cause: z.unknown().optional(),
              })
              .parse(error)?.code === 'ENOENT'
          )
            continue;
          throw error;
        }
      }
    }
  };
  walk(dir);
  return hits;
}

const FAKE_ENV_OPENCODE = `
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
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/global/health') {
      return Response.json({ healthy: true, version: '1.19.6' });
    }
    if (req.method === 'GET' && url.pathname === '/config') {
      return Response.json({ probeBaseUrl: 'http://' + hostname + ':' + server.port });
    }
    if (req.method === 'GET' && url.pathname === '/config/providers') {
      // Simulate OpenCode resolving "{env:SESSION_LLM_KEY}": expose openrouter only when env key is set,
      // plus a static 'forktest' provider for non-secret fork admission checks.
      const key = process.env.SESSION_LLM_KEY || '';
      const providers = [
        {
          id: 'forktest',
          name: 'ForkTest',
          models: {
            base: {
              id: 'base',
              name: 'Base',
              status: 'active',
              capabilities: { input: { text: true } },
            },
          },
        },
        ...(key
          ? [
              {
                id: 'openrouter',
                name: 'OpenRouter',
                models: {
                  'demo/flash': {
                    id: 'demo/flash',
                    name: 'Flash',
                    status: 'active',
                    capabilities: { input: { text: true } },
                  },
                },
              },
            ]
          : []),
      ];
      return Response.json({ providers, default: {} });
    }
    if (req.method === 'POST' && /^\\/session\\/[^/]+\\/fork$/.test(url.pathname)) {
      const dir = url.searchParams.get('directory') || process.cwd();
      const row = { id: 'ses_forked_1', directory: dir, version: '1.19.6' };
      sessions.set(row.id, row);
      return Response.json(row);
    }
    if (req.method === 'PATCH' && /^\\/session\\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.slice('/session/'.length);
      const body = await req.json();
      const prev = sessions.get(id) || { id, directory: url.searchParams.get('directory') || process.cwd(), version: '1.19.6' };
      const next = { ...prev, ...(body.metadata ? { metadata: body.metadata } : {}) };
      sessions.set(id, next);
      return Response.json(next);
    }
    if (url.pathname.startsWith('/api/session/')) {
      const parts = url.pathname.split('/');
      const id = parts[3];
      const body = await req.json().catch(() => ({}));
      const prev = sessions.get(id) || {
        id,
        directory: url.searchParams.get('directory') || process.cwd(),
        version: '1.19.6',
      };
      if (body.providerID && body.id) {
        prev.model = { providerID: body.providerID, id: body.id };
        sessions.set(id, prev);
      } else if (body.model) {
        prev.model = { providerID: body.model.providerID, id: body.model.id };
        sessions.set(id, prev);
      }
      return Response.json(prev);
    }
    if (req.method === 'GET' && url.pathname === '/session/status') {
      return Response.json({});
    }
    if (req.method === 'GET' && /^\\/session\\/[^/]+\\/message$/.test(url.pathname)) {
      return Response.json([]);
    }
    if (req.method === 'GET' && /^\\/session\\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.slice('/session/'.length);
      const dir = url.searchParams.get('directory') || process.cwd();
      return Response.json(sessions.get(id) || { id, directory: dir, version: '1.19.6' });
    }
    if (req.method === 'GET' && (url.pathname === '/permission' || url.pathname === '/question')) {
      return Response.json([]);
    }
    if (req.method === 'GET' && url.pathname === '/event') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue('data: {"type":"server.connected","properties":{}}\\n\\n');
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (req.method === 'GET' && url.pathname === '/probe/env') {
      return Response.json({
        sessionKey: process.env.SESSION_LLM_KEY ?? null,
        proxyToken: process.env.SESSION_PROXY_TOKEN ?? null,
        unapproved: process.env.UNAPPROVED_KEY ?? null,
      });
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
  const scriptPath = join(dir, 'fake-env-opencode.ts');
  const binPath = join(dir, 'opencode');
  writeFileSync(scriptPath, FAKE_ENV_OPENCODE, { mode: 0o755 });
  writeFileSync(
    binPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

async function serverBaseUrl(
  server: Awaited<ReturnType<typeof startOpenCodeServer>>,
): Promise<string> {
  const cfg = z
    .looseObject({ probeBaseUrl: z.string().optional() })
    .parse((await server.client.config.get()).data);
  if (!cfg?.probeBaseUrl)
    throw new Error('missing probeBaseUrl from fake OpenCode server');
  return cfg.probeBaseUrl;
}

test('envOverlaySchema enforces uppercase EXECUTOR_ENV_KEY_PATTERN, blocks reserved names, and never echoes values on error', () => {
  expect(SESSION_ENV_NAME_RE.source).toBe(EXECUTOR_ENV_KEY_PATTERN.source);

  const reserved = [
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'TMPDIR',
    'STITCHMUX_STATE_DIR',
    'STITCHMUX_CHAT_CREDENTIAL',
    'STITCHMUX_SESSION',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_DATA_DIR',
    'OPENCODE_SERVER_PASSWORD',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
    'NODE_OPTIONS',
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'IS_SANDBOX',
    'GIT_SSH_COMMAND',
  ];
  for (const name of reserved) {
    expect(isReservedSessionEnvName(name)).toBe(true);
    expect(SessionEnvNameSchema.safeParse(name).success).toBe(false);
  }
  expect(SessionEnvNameSchema.safeParse('lowercase_key').success).toBe(false);
  expect(SessionEnvNameSchema.safeParse('SESSION_LLM_KEY').success).toBe(true);

  const secretSentinel = `SECRET_NUL_${crypto.randomUUID()}`;
  const nulResult = SessionEnvironmentSchema.safeParse([
    { name: 'SESSION_LLM_KEY', value: `${secretSentinel}\0bad` },
  ]);
  expect(nulResult.success).toBe(false);
  if (!nulResult.success) {
    expect(JSON.stringify(nulResult.error.issues)).not.toContain(secretSentinel);
  }

  const dupResult = SessionEnvironmentSchema.safeParse([
    { name: 'SESSION_LLM_KEY', value: 'v1' },
    { name: 'SESSION_LLM_KEY', value: 'v2' },
  ]);
  expect(dupResult.success).toBe(false);
  if (!dupResult.success) {
    expect(JSON.stringify(dupResult.error.issues)).not.toContain('v1');
    expect(JSON.stringify(dupResult.error.issues)).not.toContain('v2');
  }

  // Fingerprint is order-independent over entry order.
  expect(
    envOverlayFingerprint([
      { name: 'B_KEY', value: '2' },
      { name: 'A_KEY', value: '1' },
    ]),
  ).toBe(
    envOverlayFingerprint([
      { name: 'A_KEY', value: '1' },
      { name: 'B_KEY', value: '2' },
    ]),
  );
});

test('App Grant secret session environment: create, sandboxed OpenCode delivery, sibling isolation, wake rotation, zero leakage, and remove', async () => {
  const root = shortTempDir('stitchmux-grant-env-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  const toolBinDir = join(root, 'tool', 'bin');
  for (const dir of [stateDir, workspace, toolBinDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const fakeBin = buildFakeOpenCode(toolBinDir);
  const m = makeMachine({
    stateDir,
    rcPrefix: 'host-a',
    opencodeBin: fakeBin,
    pluginMode: true,
  });
  const probe = await probeHostProcessSandbox(m);
  expect(probe.available).toBe(true);

  const publisher = new ControlPublisher(m);
  const createdSessions: string[] = [];
  const server = createControlServer(m, publisher, undefined, () => m, undefined, {
    createManagedSession: async (machine, opts) => {
      const created = makeSession({
        name: opts.name,
        dir: opts.dir,
        agent: opts.agent,
        runtime: opts.runtime,
        uuid: opts.registrationGeneration ?? crypto.randomUUID(),
        registrationGeneration: opts.registrationGeneration,
        appNamespace: opts.appNamespace,
        sandbox: opts.sandbox,
        modelSelection: opts.modelSelection,
        nativeSession: { runtime: 'opencode', id: `ses_${opts.name}`, version: '1.19.6' },
      });
      await writeSessionsUnlocked(machine, [...loadSessions(machine), created]);
      createdSessions.push(created.uuid);
      return created;
    },
  });

  const ownerClient = createControlClient({ socket: controlSocket(m) });
  let grantClient: ReturnType<typeof createControlClient> | null = null;
  let ocServerA1: Awaited<ReturnType<typeof startOpenCodeServer>> | null = null;
  let ocServerB: Awaited<ReturnType<typeof startOpenCodeServer>> | null = null;
  const abort = new AbortController();

  const SECRET_V1 = `SECRET_V1_${crypto.randomUUID()}`;
  const SECRET_FORBIDDEN = `SECRET_FORBIDDEN_${crypto.randomUUID()}`;
  const SECRET_RESERVED = `SECRET_RESERVED_${crypto.randomUUID()}`;

  try {
    // Issue grant with allowlist `['SESSION_LLM_KEY']` and `workspace-strict`.
    const issued = await ownerClient['grant.issue']({
      appId: 'app-a',
      scope: 'owned-only',
      allowedWorkspaces: [workspace],
      sandbox: 'workspace-strict',
      sessionEnvironment: ['SESSION_LLM_KEY', 'SESSION_LLM_KEY'],
    });
    expect(issued.grant.sessionEnvironment).toEqual(['SESSION_LLM_KEY']);
    grantClient = createControlClient({
      socket: controlSocket(m),
      grantToken: issued.token,
    });

    // Negative control 1: unapproved env var name is refused BEFORE creating the session.
    await expect(
      grantClient['session.create']({
        requestId: crypto.randomUUID(),
        name: 's-forbidden',
        workspace,
        runtime: 'opencode',
        environment: [{ name: 'UNAPPROVED_KEY', value: SECRET_FORBIDDEN }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(loadSessions(m).some((row) => row.name === 's-forbidden')).toBe(false);
    expect(findFilesContaining(stateDir, SECRET_FORBIDDEN)).toEqual([]);

    // Negative control 2: reserved names are refused before creating the session without leaking value.
    for (const reservedName of [
      'PATH',
      'HOME',
      'STITCHMUX_SESSION',
      'OPENCODE_CONFIG_CONTENT',
    ]) {
      let caught = '';
      try {
        await grantClient['session.create']({
          requestId: crypto.randomUUID(),
          name: `s-res-${reservedName.toLowerCase()}`,
          workspace,
          runtime: 'opencode',
          environment: [{ name: reservedName, value: SECRET_RESERVED }],
        });
      } catch (error) {
        caught = String(error);
      }
      expect(caught.length).toBeGreaterThan(0);
      expect(caught).not.toContain(SECRET_RESERVED);
    }
    expect(loadSessions(m)).toHaveLength(0);
    expect(findFilesContaining(stateDir, SECRET_RESERVED)).toEqual([]);

    // Positive create: allowed key + explicit modelSelection (proving catalog preflight resolves `{env:SESSION_LLM_KEY}`).
    const reqA = crypto.randomUUID();
    const receiptA = await grantClient['session.create']({
      requestId: reqA,
      name: 's-alpha',
      workspace,
      runtime: 'opencode',
      modelSelection: { provider: 'openrouter', model: 'demo/flash' },
      environment: [{ name: 'SESSION_LLM_KEY', value: SECRET_V1 }],
    });
    expect(receiptA.duplicate).toBe(false);
    expect(JSON.stringify(receiptA)).not.toContain(SECRET_V1);

    // Idempotent retry with same environment succeeds; retry with different value fails with IDEMPOTENCY_CONFLICT.
    const dupA = await grantClient['session.create']({
      requestId: reqA,
      name: 's-alpha',
      workspace,
      runtime: 'opencode',
      modelSelection: { provider: 'openrouter', model: 'demo/flash' },
      environment: [{ name: 'SESSION_LLM_KEY', value: SECRET_V1 }],
    });
    expect(dupA.duplicate).toBe(true);
    await expect(
      grantClient['session.create']({
        requestId: reqA,
        name: 's-alpha',
        workspace,
        runtime: 'opencode',
        modelSelection: { provider: 'openrouter', model: 'demo/flash' },
        environment: [
          { name: 'SESSION_LLM_KEY', value: `SECRET_ALT_${crypto.randomUUID()}` },
        ],
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // Sibling session in the SAME workspace under the SAME grant without `environment`.
    await grantClient['session.create']({
      requestId: crypto.randomUUID(),
      name: 's-beta',
      workspace,
      runtime: 'opencode',
    });

    const sessionA = loadSessions(m).find((row) => row.name === 's-alpha');
    const sessionB = loadSessions(m).find((row) => row.name === 's-beta');
    expect(sessionA).toBeDefined();
    expect(sessionB).toBeDefined();
    if (!sessionA || !sessionB) throw new Error('expected created sessions');

    // Overlay file is `0o600`, LaunchStamp carries ONLY the name, and declaredSessionEnvKeys includes the name.
    const overlayFileA = envOverlayPath(m, sessionA);
    expect(existsSync(overlayFileA)).toBe(true);
    expect(statSync(overlayFileA).mode & 0o777).toBe(0o600);
    expect(declaredSessionEnvKeys(m, sessionA)).toContain('SESSION_LLM_KEY');
    expect(declaredSessionEnvKeys(m, sessionB)).not.toContain('SESSION_LLM_KEY');
    const stampA = computeStamp(sessionA, m, 'stitchmux');
    expect(stampA.envKeys).toContain('SESSION_LLM_KEY');
    expect(JSON.stringify(stampA)).not.toContain(SECRET_V1);
    writeLaunchStamp(sessionA.name, stampA);
    const projectionA = new OpenCodeProjection(m, sessionA, process.pid);
    const nowMs = Date.now();
    const snapA = {
      ...projectionA.snapshot(),
      connected: true,
      state: 'idle' as const,
      reason: null,
      observedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + NATIVE_RUNTIME_TTL_MS).toISOString(),
    };
    const contentA = new ContentProducer(m, sessionA, snapA.generation);
    await contentA.writer.flushPending();
    const statusWriterA = new ManagedRuntimeStatusWriter(m, sessionA);
    await statusWriterA.write(snapA);
    const monitoring = new MonitoringPublisher();
    monitoring.begin(m);
    const monitoredRow = monitoring.sample(
      m,
      sessionA,
      Math.floor(Date.now() / 1000),
      '',
      observe(m, sessionA, true, '', Date.now()),
    );
    expect(monitoredRow?.name).toBe(sessionA.name);
    await monitoring.publish(m);

    // Start sandboxed OpenCode servers for both A and B and verify process environments.
    ocServerA1 = await startOpenCodeServer(m, sessionA, abort.signal, sessionA);
    ocServerB = await startOpenCodeServer(m, sessionB, abort.signal, sessionB);

    const envA1 = z
      .looseObject({ sessionKey: z.string().nullable() })
      .parse(await (await fetch(`${await serverBaseUrl(ocServerA1)}/probe/env`)).json());
    const envB = z
      .looseObject({ sessionKey: z.string().nullable() })
      .parse(await (await fetch(`${await serverBaseUrl(ocServerB)}/probe/env`)).json());
    expect(envA1.sessionKey).toBe(SECRET_V1);
    expect(envB.sessionKey).toBeNull();

    // Verify zero leakage across stateDir (including status.json, monitoring-status.json, LaunchStamp,
    // sessions.jsonl, create-requests.json): SECRET_V1 exists ONLY in env-overlay.json!
    expect(existsSync(join(stateDir, 'sessions.jsonl'))).toBe(true);
    expect(existsSync(join(stateDir, 'control', 'create-requests.json'))).toBe(true);
    expect(existsSync(join(managedRuntimeRoot(m, sessionA), 'status.json'))).toBe(true);
    expect(existsSync(join(stateDir, 'monitoring-status.json'))).toBe(true);
    expect(readFileSync(join(stateDir, 'monitoring-status.json'), 'utf8')).toContain(
      sessionA.name,
    );
    expect(findFilesContaining(stateDir, SECRET_V1)).toEqual([overlayFileA]);
    monitoring.stop();
    const nativeReadA = await grantClient['native.read']({
      target: receiptA.target,
      cursor: null,
    });
    expect(nativeReadA.status).toBe('live');
    expect(JSON.stringify(nativeReadA)).not.toContain(SECRET_V1);

    // Remove session A via IPC -> deletes env-overlay.json so zero secrets remain anywhere in stateDir!
    await ocServerA1.close();
    ocServerA1 = null;
    await grantClient['session.remove']({ target: receiptA.target });
    expect(existsSync(overlayFileA)).toBe(false);
    expect(findFilesContaining(stateDir, SECRET_V1)).toEqual([]);
  } finally {
    abort.abort();
    await ocServerA1?.close();
    await ocServerB?.close();
    await grantClient?.close();
    await ownerClient.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    publisher.close();
    for (const uuid of createdSessions) removeOpenCodeSandboxHome({ uuid });
    rmSync(root, { recursive: true, force: true });
  }
});

test('real session.sleep -> session.wake over IPC rotates, preserves, and clears env-overlay on a sleep-capable Antigravity runtime, plus pairing approval and pre-seeded grants', async () => {
  const f = antigravityFixture();
  const stateDir = join(f.dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const envLogPath = join(f.dir, 'acp-env-spawns.jsonl');

  // Patch the fake ACP binary to record its real process.env on every launch.
  const originalBin = readFileSync(f.binPath, 'utf8');
  writeFileSync(
    f.binPath,
    originalBin.replace(
      `appendFileSync(join(import.meta.dir, '..', 'acp-spawns.log')`,
      `appendFileSync(${JSON.stringify(envLogPath)}, JSON.stringify({ sessionKey: process.env.SESSION_LLM_KEY ?? null, identity: process.env.STITCHMUX_SESSION ?? null }) + '\\n');\nappendFileSync(join(import.meta.dir, '..', 'acp-spawns.log')`,
    ),
    { mode: 0o755 },
  );
  chmodSync(f.binPath, 0o755);

  const m = makeMachine({
    stateDir,
    rcPrefix: 'host-a',
    pluginMode: true,
    antigravityBin: f.binPath,
    antigravityDataDir: f.dataDir,
  });
  const isolatedConfigPath = join(f.dir, 'machine.json');
  writeFileSync(isolatedConfigPath, JSON.stringify(m), { mode: 0o600 });

  const publisher = new ControlPublisher(m);
  const server = createControlServer(m, publisher, undefined, () => m);
  const ownerClient = createControlClient({ socket: controlSocket(m) });

  const SECRET_V1 = `AGY_SECRET_V1_${crypto.randomUUID()}`;
  const SECRET_V2 = `AGY_SECRET_V2_${crypto.randomUUID()}`;
  const SECRET_V3 = `AGY_SECRET_V3_${crypto.randomUUID()}`;
  const session = makeSession({
    name: 'agy-wake-env',
    dir: f.workspace,
    uuid: crypto.randomUUID(),
    agent: 'antigravity',
    runtime: 'native',
    appNamespace: 'app-pair',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: {
      runtime: 'antigravity',
      id: '11111111-1111-4111-8111-111111111111',
      version: '1.5.14',
    },
  });
  const target = managedPeer(m.rcPrefix, session);
  const prevConfig = process.env.STITCHMUX_CONFIG;

  const readEnvSpawns = (): Array<{
    sessionKey: string | null;
    identity: string | null;
  }> =>
    existsSync(envLogPath)
      ? readFileSync(envLogPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) =>
            z
              .looseObject({
                sessionKey: z.string().nullable(),
                identity: z.string().nullable(),
              })
              .parse(JSON.parse(line)),
          )
      : [];

  const waitForLive = async () => {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const read = readManagedRuntimeStatus(m, session);
      if (
        read.status === 'live' &&
        read.snapshot?.state === 'idle' &&
        readRuntimeOwnership(m, session) !== null
      ) {
        return;
      }
      await Bun.sleep(50);
    }
    throw new Error('Timed out waiting for live Antigravity runtime');
  };

  try {
    // 1. Pairing request -> approve propagates `sessionEnvironment`.
    const req = await createGrantPairingRequest(m, {
      appId: 'app-pair',
      scope: 'owned-only',
      allowedWorkspaces: [f.workspace],
      sessionEnvironment: ['SESSION_LLM_KEY', 'SESSION_PROXY_TOKEN'],
    });
    expect(req.sessionEnvironment).toEqual(['SESSION_LLM_KEY', 'SESSION_PROXY_TOKEN']);
    const approved = await ownerClient['grant.request.approve']({
      requestId: req.requestId,
    });
    expect(approved.grant.sessionEnvironment).toEqual([
      'SESSION_LLM_KEY',
      'SESSION_PROXY_TOKEN',
    ]);

    const pairClient = createControlClient({
      socket: controlSocket(m),
      grantToken: approved.token,
    });

    process.env.STITCHMUX_CONFIG = isolatedConfigPath;
    try {
      await writeSessionsUnlocked(m, [session]);
      await writeEnvOverlay(m, session, [{ name: 'SESSION_LLM_KEY', value: SECRET_V1 }]);
      const overlayFile = envOverlayPath(m, session);

      // Start the real Antigravity native runtime (NO tmux) and prove AntigravityOwner injects SECRET_V1.
      await startSession(m, session.name, session.dir);
      await waitForLive();
      expect(readEnvSpawns()).toEqual([
        { sessionKey: SECRET_V1, identity: session.name },
      ]);

      // Real sleepSession #1 -> cleanly releases the owner process (NO forged sleep.json!).
      const proof1 = await idleProof(m, session);
      expect(proof1.eligible).toBe(true);
      const sleep1 = await sleepSession(
        m,
        {
          target,
          registrationGeneration: present(
            session.registrationGeneration,
            'session.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          revision: proof1.revision,
          forcePolicy: true,
        },
        AbortSignal.timeout(15_000),
      );
      expect(sleep1).toMatchObject({ state: 'sleeping', release: 'processReleased' });

      // Negative wake control: unapproved variable refuses FORBIDDEN without mutating SECRET_V1.
      await expect(
        pairClient['session.wake']({
          target,
          registrationGeneration: present(
            session.registrationGeneration,
            'session.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          environment: [{ name: 'UNAPPROVED_KEY', value: 'blocked' }],
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(readEnvOverlay(m, session)).toEqual([
        { name: 'SESSION_LLM_KEY', value: SECRET_V1 },
      ]);

      // Real session.wake over IPC rotating SECRET_V1 -> SECRET_V2 and completing cleanly (`state: 'awake'`)!
      const wakeOp1 = crypto.randomUUID();
      const wake1 = await pairClient['session.wake']({
        target,
        registrationGeneration: present(
          session.registrationGeneration,
          'session.registrationGeneration',
        ),
        operationId: wakeOp1,
        environment: [{ name: 'SESSION_LLM_KEY', value: SECRET_V2 }],
      });
      expect(wake1).toMatchObject({ state: 'awake', duplicate: false });
      expect(JSON.stringify(wake1)).not.toContain(SECRET_V2);
      await waitForLive();
      expect(readEnvSpawns().at(-1)).toEqual({
        sessionKey: SECRET_V2,
        identity: session.name,
      });
      expect(findFilesContaining(stateDir, SECRET_V1)).toEqual([]);
      expect(findFilesContaining(stateDir, SECRET_V2)).toEqual([overlayFile]);

      // Idempotent replay with same secret returns duplicate: true; different secret returns IDEMPOTENCY_CONFLICT!
      const wake1Replay = await pairClient['session.wake']({
        target,
        registrationGeneration: present(
          session.registrationGeneration,
          'session.registrationGeneration',
        ),
        operationId: wakeOp1,
        environment: [{ name: 'SESSION_LLM_KEY', value: SECRET_V2 }],
      });
      expect(wake1Replay.duplicate).toBe(true);
      await expect(
        pairClient['session.wake']({
          target,
          registrationGeneration: present(
            session.registrationGeneration,
            'session.registrationGeneration',
          ),
          operationId: wakeOp1,
          environment: [{ name: 'SESSION_LLM_KEY', value: SECRET_V3 }],
        }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(findFilesContaining(stateDir, SECRET_V3)).toEqual([]);

      // Waking an already-awake session with new operationId refuses NOT_SLEEPING and keeps SECRET_V2.
      await expect(
        pairClient['session.wake']({
          target,
          registrationGeneration: present(
            session.registrationGeneration,
            'session.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          environment: [{ name: 'SESSION_LLM_KEY', value: SECRET_V3 }],
        }),
      ).rejects.toMatchObject({ code: 'NOT_SLEEPING' });
      expect(readEnvOverlay(m, session)).toEqual([
        { name: 'SESSION_LLM_KEY', value: SECRET_V2 },
      ]);

      // Real sleepSession #2 -> wake with OMITTED environment preserves SECRET_V2!
      const proof2 = await idleProof(m, session);
      expect(proof2.eligible).toBe(true);
      await sleepSession(
        m,
        {
          target,
          registrationGeneration: present(
            session.registrationGeneration,
            'session.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          revision: proof2.revision,
          forcePolicy: true,
        },
        AbortSignal.timeout(15_000),
      );
      const wake2 = await pairClient['session.wake']({
        target,
        registrationGeneration: present(
          session.registrationGeneration,
          'session.registrationGeneration',
        ),
        operationId: crypto.randomUUID(),
      });
      expect(wake2).toMatchObject({ state: 'awake', duplicate: false });
      await waitForLive();
      expect(readEnvSpawns().at(-1)).toEqual({
        sessionKey: SECRET_V2,
        identity: session.name,
      });
      expect(readEnvOverlay(m, session)).toEqual([
        { name: 'SESSION_LLM_KEY', value: SECRET_V2 },
      ]);

      // Real sleepSession #3 -> wake with `environment: []` deletes env-overlay.json!
      const proof3 = await idleProof(m, session);
      expect(proof3.eligible).toBe(true);
      await sleepSession(
        m,
        {
          target,
          registrationGeneration: present(
            session.registrationGeneration,
            'session.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          revision: proof3.revision,
          forcePolicy: true,
        },
        AbortSignal.timeout(15_000),
      );
      const wake3 = await pairClient['session.wake']({
        target,
        registrationGeneration: present(
          session.registrationGeneration,
          'session.registrationGeneration',
        ),
        operationId: crypto.randomUUID(),
        environment: [],
      });
      expect(wake3).toMatchObject({ state: 'awake', duplicate: false });
      await waitForLive();
      expect(existsSync(overlayFile)).toBe(false);
      expect(readEnvOverlay(m, session)).toBeNull();
      expect(readEnvSpawns().at(-1)).toEqual({
        sessionKey: null,
        identity: session.name,
      });
      expect(findFilesContaining(stateDir, SECRET_V2)).toEqual([]);
    } finally {
      await stopSessionHost(m, session.name).catch(() => undefined);
      await pairClient.close();
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
    }

    // 2. Pre-seeded grants.json array supports `sessionEnvironment` and rejects reserved names fail-closed.
    const seededToken = `smg_${crypto.randomUUID().replace(/-/g, '')}`;
    const seededGrantId = crypto.randomUUID();
    const seededPath = grantsStorePath(m);
    privateRuntimeDirectory(join(stateDir, 'control'));
    writeFileSync(
      seededPath,
      JSON.stringify([
        {
          grantId: seededGrantId,
          appId: 'app-seeded',
          appNamespace: 'app-seeded',
          label: 'pre-seeded',
          scope: 'owned-only',
          operations: ['grant.inspect', 'session.create', 'session.wake'],
          profiles: [],
          allowedWorkspaces: [f.workspace],
          sessionEnvironment: ['SESSION_LLM_KEY'],
          createdAt: new Date().toISOString(),
          expiresAt: null,
          revokedAt: null,
          tokenHash: hashGrantToken(seededToken),
        },
      ]),
      { mode: 0o600 },
    );
    const seededClient = createControlClient({
      socket: controlSocket(m),
      grantToken: seededToken,
    });
    try {
      const inspected = await seededClient['grant.inspect']({});
      expect(inspected.sessionEnvironment).toEqual(['SESSION_LLM_KEY']);
    } finally {
      await seededClient.close();
    }

    // Tampered pre-seeded grant with reserved name fails closed as CORRUPT_STATE.
    writeFileSync(
      seededPath,
      JSON.stringify([
        {
          grantId: seededGrantId,
          appId: 'app-seeded',
          appNamespace: 'app-seeded',
          label: 'bad',
          scope: 'owned-only',
          operations: ['grant.inspect'],
          profiles: [],
          allowedWorkspaces: [],
          sessionEnvironment: ['PATH'],
          createdAt: new Date().toISOString(),
          expiresAt: null,
          revokedAt: null,
          tokenHash: hashGrantToken(seededToken),
        },
      ]),
      { mode: 0o600 },
    );
    await expect(ownerClient['grant.list']({})).rejects.toMatchObject({
      code: 'CORRUPT_STATE',
    });
  } finally {
    await stopSessionHost(m, session.name).catch(() => undefined);
    await ownerClient.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    publisher.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
}, 40_000);

test('env-overlay helpers migrate across UUID promotion, exclude delegated sessions from declaredSessionEnvKeys, and clear on empty array', async () => {
  const root = shortTempDir('stitchmux-env-overlay-helpers-');
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const m = makeMachine({ stateDir, rcPrefix: 'host-a' });
  const gen = crypto.randomUUID();
  const provisional = makeSession({
    name: 's-codex',
    dir: root,
    agent: 'codex',
    runtime: 'app-server',
    uuid: gen,
    registrationGeneration: gen,
  });
  const promoted = makeSession({
    name: 's-codex',
    dir: root,
    agent: 'codex',
    runtime: 'app-server',
    uuid: crypto.randomUUID(),
    registrationGeneration: gen,
  });

  try {
    await writeEnvOverlay(m, provisional, [
      { name: 'SESSION_LLM_KEY', value: 'v-provisional' },
    ]);
    expect(readEnvOverlayKeysSafe(m, provisional)).toEqual(['SESSION_LLM_KEY']);
    expect(await migrateEnvOverlay(m, provisional, promoted)).toBe(true);
    expect(existsSync(envOverlayPath(m, provisional))).toBe(false);
    expect(readEnvOverlay(m, promoted)).toEqual([
      { name: 'SESSION_LLM_KEY', value: 'v-provisional' },
    ]);

    // Delegated sessions never expose env overlay keys to sandbox allowlists or LaunchStamp.
    const delegated = makeSession({
      ...promoted,
      delegation: {
        requestId: crypto.randomUUID(),
        parent: {
          target: {
            kind: 'managed',
            source: 'stitchmux',
            machine: 'host-a',
            agent: 'codex',
            session: 'parent',
            threadId: crypto.randomUUID(),
          },
          registrationGeneration: crypto.randomUUID(),
        },
        policy: {
          access: 'read-only',
          readScope: 'host',
          workspace: root,
          network: false,
        },
        policyDigest: 'a'.repeat(64),
      },
    });
    expect(declaredSessionEnvKeys(m, promoted)).toContain('SESSION_LLM_KEY');
    expect(declaredSessionEnvKeys(m, delegated)).not.toContain('SESSION_LLM_KEY');

    // Empty array removes the overlay file completely.
    await writeEnvOverlay(m, promoted, []);
    expect(existsSync(envOverlayPath(m, promoted))).toBe(false);
    expect(readEnvOverlay(m, promoted)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude native, Codex App Server (+ TUI isolation, UUID migration, mid-admission rollback), and Antigravity delegated exclusion enforce env-overlay', async () => {
  const root = shortTempDir('stitchmux-env-runtimes-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  const sdkDir = join(root, 'claude-sdk');
  const codexSessionsDir = join(root, 'codex-rollouts');
  for (const dir of [stateDir, workspace, sdkDir, codexSessionsDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const CLAUDE_SECRET = `CLAUDE_SECRET_${crypto.randomUUID()}`;
  const CODEX_SECRET = `CODEX_SECRET_${crypto.randomUUID()}`;
  const DELEG_SECRET = `DELEG_SECRET_${crypto.randomUUID()}`;

  try {
    // 1. ClaudeNativeOwner: non-delegated receives overlay + keeps identity; delegated excludes overlay.
    const claudeMachine = makeMachine({
      stateDir,
      rcPrefix: 'host-a',
      claudeNativeRuntime: true,
      claudeNativeSdk: sdkDir,
    });
    const claudeGen = crypto.randomUUID();
    const claudeSession = makeSession({
      name: 'claude-env',
      dir: workspace,
      uuid: claudeGen,
      agent: 'claude',
      runtime: 'native',
      registrationGeneration: claudeGen,
      nativeSession: { runtime: 'claude', id: claudeGen, version: 'fixture' },
    });
    await writeEnvOverlay(claudeMachine, claudeSession, [
      { name: 'SESSION_LLM_KEY', value: CLAUDE_SECRET },
    ]);
    const capturedClaudePath = join(root, 'claude-captured.json');
    writeFileSync(
      join(sdkDir, 'sdk.mjs'),
      `import { writeFileSync } from 'node:fs';
      export function query({ options }) {
        writeFileSync(${JSON.stringify(capturedClaudePath)}, JSON.stringify({
          sessionKey: options.env?.SESSION_LLM_KEY ?? null,
          identity: options.env?.STITCHMUX_SESSION ?? null,
        }));
        throw new Error('CLAUDE_ENV_CAPTURED');
      }`,
    );
    await expect(
      new ClaudeNativeOwner(claudeMachine, claudeSession, async () => {}).open(),
    ).rejects.toThrow('CLAUDE_ENV_CAPTURED');
    expect(JSON.parse(readFileSync(capturedClaudePath, 'utf8'))).toEqual({
      sessionKey: CLAUDE_SECRET,
      identity: claudeSession.name,
    });

    const parentGen = crypto.randomUUID();
    const realWorkspace = realpathSync(workspace);
    const delegPolicy = {
      access: 'read-only' as const,
      readScope: 'host' as const,
      workspace: realWorkspace,
      network: false,
    };
    const delegPolicyDigest = createHash('sha256')
      .update(stableJson(delegPolicy))
      .digest('hex');
    const claudeDeleg = makeSession({
      name: 'claude-deleg',
      dir: realWorkspace,
      uuid: crypto.randomUUID(),
      agent: 'claude',
      runtime: 'native',
      registrationGeneration: crypto.randomUUID(),
      nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: 'fixture' },
      delegation: {
        requestId: crypto.randomUUID(),
        parent: {
          target: managedPeer(
            'host-a',
            makeSession({ name: 'p', dir: workspace, uuid: parentGen }),
          ),
          registrationGeneration: parentGen,
        },
        policy: delegPolicy,
        policyDigest: delegPolicyDigest,
      },
    });
    await writeEnvOverlay(claudeMachine, claudeDeleg, [
      { name: 'SESSION_LLM_KEY', value: DELEG_SECRET },
    ]);
    await expect(
      new ClaudeNativeOwner(claudeMachine, claudeDeleg, async () => {}).open(),
    ).rejects.toThrow('CLAUDE_ENV_CAPTURED');
    expect(JSON.parse(readFileSync(capturedClaudePath, 'utf8'))).toEqual({
      sessionKey: null,
      identity: claudeDeleg.name,
    });

    // 2. Codex App Server env separation: serverEnv gets overlay + pins identity, clientEnv (TUI) never gets overlay,
    //    and delegated sessions exclude overlay from serverEnv.
    const codexGen = crypto.randomUUID();
    const codexInitial = makeSession({
      name: 'codex-env',
      dir: workspace,
      uuid: codexGen,
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: codexGen,
    });
    const codexMachine = makeMachine({
      stateDir,
      rcPrefix: 'host-a',
      pluginMode: true,
      codexSessionsDir,
      codexCorrelationTimeoutMs: 2_000,
    });
    await writeEnvOverlay(codexMachine, codexInitial, [
      { name: 'SESSION_LLM_KEY', value: CODEX_SECRET },
    ]);
    const built = buildOwnedCodexProcessEnv(codexMachine, codexInitial);
    expect(built.serverEnv.SESSION_LLM_KEY).toBe(CODEX_SECRET);
    expect(built.serverEnv.STITCHMUX_SESSION).toBe(codexInitial.name);
    expect(built.clientEnv.SESSION_LLM_KEY).toBeUndefined();
    expect(built.clientEnv.STITCHMUX_SESSION).toBe(codexInitial.name);

    const codexDeleg = makeSession({
      ...codexInitial,
      name: 'codex-deleg',
      uuid: crypto.randomUUID(),
      registrationGeneration: crypto.randomUUID(),
      delegation: claudeDeleg.delegation,
    });
    await writeEnvOverlay(codexMachine, codexDeleg, [
      { name: 'SESSION_LLM_KEY', value: DELEG_SECRET },
    ]);
    expect(
      buildOwnedCodexProcessEnv(codexMachine, codexDeleg).serverEnv.SESSION_LLM_KEY,
    ).toBeUndefined();

    // 3. Real OwnedCodexConnection.admit UUID migration + mid-admission failure cleanup + runOwnedCodexProcess promote failure cleanup!
    const promotedUuid = crypto.randomUUID();
    const sockPath = ownedCodexSocket(codexMachine, codexInitial.name);
    privateRuntimeDirectory(join(sockPath, '..'));
    let failAfterThreadStart = false;
    const codexWsServer = Bun.serve<unknown>({
      unix: sockPath,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: undefined })) return;
        return new Response(null, { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = z
            .looseObject({ id: z.number().optional(), method: z.string().optional() })
            .parse(JSON.parse(String(raw)));
          if (msg.method === 'initialize') {
            ws.send(
              JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.147.0' } }),
            );
          } else if (msg.method === 'config/read') {
            ws.send(JSON.stringify({ id: msg.id, result: { config: {} } }));
          } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
            const dir = join(codexSessionsDir, '2026', '12', '08');
            mkdirSync(dir, { recursive: true });
            writeFileSync(
              join(dir, `rollout-2026-12-08T00-00-00-${promotedUuid}.jsonl`),
              failAfterThreadStart
                ? ''
                : `${JSON.stringify({
                    type: 'session_meta',
                    payload: { id: promotedUuid, originator: 'test' },
                  })}\n`,
            );
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  thread: {
                    id: promotedUuid,
                    name: null,
                    source: 'cli',
                    status: { type: 'idle' },
                    canAcceptDirectInput: true,
                  },
                  model: 'model-current',
                  modelProvider: 'openai',
                  reasoningEffort: 'low',
                },
              }),
            );
          } else if (msg.method === 'thread/read') {
            if (failAfterThreadStart) {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  error: { code: -32000, message: 'history read failed' },
                }),
              );
              return;
            }
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  thread: {
                    id: promotedUuid,
                    name: null,
                    source: 'cli',
                    status: { type: 'idle' },
                    canAcceptDirectInput: true,
                    turns: [],
                  },
                },
              }),
            );
          } else if (msg.id !== undefined) {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
          }
        },
      },
    });
    try {
      // 3a. Mid-admission failure after migration cleans up migrated env-overlay.json (zero orphan)!
      failAfterThreadStart = true;
      const connFail = new OwnedCodexConnection(codexMachine, codexInitial, process.pid);
      await connFail.open(AbortSignal.timeout(5_000));
      await expect(connFail.admit(true, AbortSignal.timeout(5_000))).rejects.toThrow();
      await connFail.close('failed');
      expect(
        readEnvOverlay(codexMachine, { ...codexInitial, uuid: promotedUuid }),
      ).toBeNull();
      expect(
        existsSync(envOverlayPath(codexMachine, { ...codexInitial, uuid: promotedUuid })),
      ).toBe(false);

      // 3b. Happy-path migration moves env-overlay.json from initial.uuid -> promotedUuid!
      failAfterThreadStart = false;
      await writeEnvOverlay(codexMachine, codexInitial, [
        { name: 'SESSION_LLM_KEY', value: CODEX_SECRET },
      ]);
      const connOk = new OwnedCodexConnection(codexMachine, codexInitial, process.pid);
      await connOk.open(AbortSignal.timeout(5_000));
      const admitted = await connOk.admit(true, AbortSignal.timeout(5_000));
      await connOk.close('done');
      expect(admitted.uuid).toBe(promotedUuid);
      expect(existsSync(envOverlayPath(codexMachine, codexInitial))).toBe(false);
      expect(readEnvOverlay(codexMachine, admitted)).toEqual([
        { name: 'SESSION_LLM_KEY', value: CODEX_SECRET },
      ]);
    } finally {
      codexWsServer.stop(true);
    }

    // 3c. Live runOwnedCodexProcess: fake `codex` binary verifies process.env receives CODEX_SECRET
    //     and a throwing `promote` cleans up migrated env-overlay.json under promotedUuid!
    const codexProcGen = crypto.randomUUID();
    const codexProcPromoted = crypto.randomUUID();
    const codexProcSession = makeSession({
      name: 'codex-proc-env',
      dir: workspace,
      uuid: codexProcGen,
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: codexProcGen,
    });
    const fakeCodexEnvOut = join(root, 'fake-codex-env.json');
    const fakeCodexScript = join(root, 'fake-codex.ts');
    const fakeCodexBin = join(root, 'codex');
    writeFileSync(
      fakeCodexScript,
      `import { mkdirSync, writeFileSync } from 'node:fs';
      import { dirname, join } from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('codex-cli 0.171.0'); process.exit(0); }
      const listenIdx = args.indexOf('--listen');
      const unixPath = listenIdx >= 0 ? args[listenIdx + 1].replace(/^(?:ws\\+)?unix:\\/\\//, '') : '';
      writeFileSync(${JSON.stringify(fakeCodexEnvOut)}, JSON.stringify({
        sessionKey: process.env.SESSION_LLM_KEY ?? null,
        identity: process.env.STITCHMUX_SESSION ?? null,
      }));
      mkdirSync(dirname(unixPath), { recursive: true });
      const srv = Bun.serve({
        unix: unixPath,
        fetch(req, s) { return s.upgrade(req, { data: undefined }) ? undefined : new Response(null, { status: 400 }); },
        websocket: {
          message(ws, raw) {
            const msg = JSON.parse(String(raw));
            if (msg.method === 'initialize') ws.send(JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.171.0' } }));
            else if (msg.method === 'config/read') ws.send(JSON.stringify({ id: msg.id, result: { config: {} } }));
            else if (msg.method === 'thread/start') {
              const dir = join(${JSON.stringify(codexSessionsDir)}, '2026', '12', '08');
              mkdirSync(dir, { recursive: true });
              writeFileSync(
                join(dir, 'rollout-2026-12-08T00-00-00-' + ${JSON.stringify(codexProcPromoted)} + '.jsonl'),
                JSON.stringify({ type: 'session_meta', payload: { id: ${JSON.stringify(codexProcPromoted)}, originator: 'test' } }) + '\\n',
              );
              ws.send(JSON.stringify({ id: msg.id, result: {
                thread: { id: ${JSON.stringify(codexProcPromoted)}, name: null, source: 'cli', status: { type: 'idle' }, canAcceptDirectInput: true },
                model: 'model-current', modelProvider: 'openai', reasoningEffort: 'low',
              } }));
            } else if (msg.method === 'thread/read') {
              ws.send(JSON.stringify({ id: msg.id, result: { thread: { id: ${JSON.stringify(codexProcPromoted)}, name: null, source: 'cli', status: { type: 'idle' }, canAcceptDirectInput: true, turns: [] } } }));
            } else if (msg.method === 'turn/start') {
              ws.send(JSON.stringify({ id: msg.id, result: { turn: { id: 't1', status: 'completed' } } }));
              ws.send(JSON.stringify({ method: 'turn/completed', params: { threadId: ${JSON.stringify(codexProcPromoted)}, turn: { id: 't1', status: 'completed' } } }));
            } else if (msg.id !== undefined) ws.send(JSON.stringify({ id: msg.id, result: {} }));
          },
        },
      });
      process.on('SIGTERM', () => { srv.stop(true); process.exit(0); });
      `,
      { mode: 0o755 },
    );
    writeFileSync(
      fakeCodexBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCodexScript)} "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(fakeCodexBin, 0o755);
    const codexProcMachine = makeMachine({
      ...codexMachine,
      codexBin: fakeCodexBin,
    });
    await writeEnvOverlay(codexProcMachine, codexProcSession, [
      { name: 'SESSION_LLM_KEY', value: CODEX_SECRET },
    ]);
    await expect(
      runOwnedCodexProcess(codexProcMachine, codexProcSession, async () => {
        throw new Error('PROMOTE_FAILED');
      }),
    ).rejects.toThrow('PROMOTE_FAILED');
    expect(JSON.parse(readFileSync(fakeCodexEnvOut, 'utf8'))).toEqual({
      sessionKey: CODEX_SECRET,
      identity: codexProcSession.name,
    });
    expect(
      existsSync(
        envOverlayPath(codexProcMachine, {
          ...codexProcSession,
          uuid: codexProcPromoted,
        }),
      ),
    ).toBe(false);

    // 4. AntigravityOwner delegated exclusion: pre-existing env-overlay is NEVER injected into delegated ACP child!
    const agyFix = antigravityFixture();
    const agyDelegEnvOut = join(agyFix.dataDir, 'deleg-env.jsonl');
    writeFileSync(
      agyFix.binPath,
      readFileSync(agyFix.binPath, 'utf8').replace(
        `appendFileSync(join(import.meta.dir, '..', 'acp-spawns.log'), process.argv.slice(2).join(' ') + '\\n');`,
        `appendFileSync(${JSON.stringify(agyDelegEnvOut)}, JSON.stringify({ sessionKey: process.env.SESSION_LLM_KEY ?? null }) + '\\n');\ntry { appendFileSync(join(import.meta.dir, '..', 'acp-spawns.log'), process.argv.slice(2).join(' ') + '\\n'); } catch {}`,
      ),
      { mode: 0o755 },
    );
    chmodSync(agyFix.binPath, 0o755);
    try {
      const realAgyWorkspace = realpathSync(agyFix.workspace);
      const agyDelegPolicy = {
        access: 'read-only' as const,
        readScope: 'host' as const,
        workspace: realAgyWorkspace,
        network: false,
      };
      const agyDelegSession = makeSession({
        ...agyFix.session,
        dir: realAgyWorkspace,
        name: 'agy-deleg-env',
        uuid: crypto.randomUUID(),
        registrationGeneration: crypto.randomUUID(),
        delegation: {
          requestId: crypto.randomUUID(),
          parent: {
            target: managedPeer(
              agyFix.m.rcPrefix,
              makeSession({ name: 'p-agy', dir: agyFix.workspace, uuid: parentGen }),
            ),
            registrationGeneration: parentGen,
          },
          policy: agyDelegPolicy,
          policyDigest: createHash('sha256')
            .update(stableJson(agyDelegPolicy))
            .digest('hex'),
        },
      });
      await writeEnvOverlay(agyFix.m, agyDelegSession, [
        { name: 'SESSION_LLM_KEY', value: DELEG_SECRET },
      ]);
      const agyOwner = new AntigravityOwner(agyFix.m, agyDelegSession, async () => {});
      await agyOwner.open(AbortSignal.timeout(10_000));
      await agyOwner.close();
      const lines = readFileSync(agyDelegEnvOut, 'utf8')
        .trim()
        .split('\n')
        .map((l) =>
          z.looseObject({ sessionKey: z.string().nullable() }).parse(JSON.parse(l)),
        );
      expect(lines).toEqual([{ sessionKey: null }]);
    } finally {
      rmSync(agyFix.dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test('create rollback, UUID promotion migration, real forkControlSession non-inheritance, delegated refusal, and TUI/custom wake UNSUPPORTED', async () => {
  const root = shortTempDir('stitchmux-env-negatives-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  const binDir = join(root, 'bin');
  for (const dir of [stateDir, workspace, binDir])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fakeOpenCode = buildFakeOpenCode(binDir);
  const m = makeMachine({
    stateDir,
    rcPrefix: 'host-a',
    pluginMode: true,
    opencodeBin: fakeOpenCode,
  });
  const abort = new AbortController();
  const prevConfig = process.env.STITCHMUX_CONFIG;

  try {
    // 1. Non-native TUI and custom runtimes refuse caller-supplied environment on BOTH create and wake!
    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'tui-env-refused',
          workspace,
          runtime: 'claude',
          mode: 'tui',
          flags: [],
          environment: [{ name: 'SESSION_LLM_KEY', value: 'v1' }],
        },
        abort.signal,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const tuiSession = makeSession({
      name: 'tui-wake-refused',
      dir: workspace,
      uuid: crypto.randomUUID(),
      agent: 'claude',
      runtime: 'tui',
      registrationGeneration: crypto.randomUUID(),
    });
    const customSession = makeSession({
      name: 'custom-wake-refused',
      dir: workspace,
      uuid: crypto.randomUUID(),
      agent: 'custom',
      runtime: 'native',
      registrationGeneration: crypto.randomUUID(),
      nativeSession: { runtime: 'custom', id: 'cust_1', version: '1.0.0' },
    });
    await writeSessionsUnlocked(m, [tuiSession, customSession]);
    await expect(
      wakeSession(
        m,
        {
          target: managedPeer(m.rcPrefix, tuiSession),
          registrationGeneration: present(
            tuiSession.registrationGeneration,
            'tuiSession.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          environment: [{ name: 'SESSION_LLM_KEY', value: 'v1' }],
        },
        abort.signal,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(
      wakeSession(
        m,
        {
          target: managedPeer(m.rcPrefix, customSession),
          registrationGeneration: present(
            customSession.registrationGeneration,
            'customSession.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          environment: [{ name: 'SESSION_LLM_KEY', value: 'v1' }],
        },
        abort.signal,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    // 2. Delegated session refuses caller-supplied environment on create and wake with FORBIDDEN.
    const parentGen = crypto.randomUUID();
    const parent = makeSession({
      name: 'deleg-parent',
      dir: workspace,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: parentGen,
    });
    const delegatedChild = makeSession({
      name: 'deleg-child',
      dir: workspace,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: crypto.randomUUID(),
      delegation: {
        requestId: crypto.randomUUID(),
        parent: {
          target: managedPeer(m.rcPrefix, parent),
          registrationGeneration: parentGen,
        },
        policy: {
          access: 'read-only',
          readScope: 'host',
          workspace,
          network: false,
        },
        policyDigest: 'a'.repeat(64),
      },
    });
    await writeSessionsUnlocked(m, [tuiSession, customSession, parent, delegatedChild]);
    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'deleg-env-create',
          workspace,
          runtime: 'codex',
          flags: [],
          delegation: {
            parent: {
              target: managedPeer(m.rcPrefix, parent),
              registrationGeneration: parentGen,
            },
            policy: {
              access: 'read-only',
              readScope: 'host',
              workspace,
              network: false,
            },
          },
          environment: [{ name: 'SESSION_LLM_KEY', value: 'v1' }],
        },
        abort.signal,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      wakeSession(
        m,
        {
          target: managedPeer(m.rcPrefix, delegatedChild),
          registrationGeneration: present(
            delegatedChild.registrationGeneration,
            'delegatedChild.registrationGeneration',
          ),
          operationId: crypto.randomUUID(),
          environment: [{ name: 'SESSION_LLM_KEY', value: 'v1' }],
        },
        abort.signal,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 3. Failed createControlSession rollback deletes BOTH provisional env-overlay.json AND sandbox-opencode/<generation>!
    const rollbackSecret = `ROLLBACK_SECRET_${crypto.randomUUID()}`;
    const issued = await issueAppGrant(m, {
      appId: 'app-rollback',
      scope: 'owned-only',
      allowedWorkspaces: [workspace],
      sandbox: 'workspace-strict',
      sessionEnvironment: ['SESSION_LLM_KEY'],
    });
    let provisionalGen = '';
    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'oc-rollback',
          workspace,
          runtime: 'opencode',
          flags: [],
          environment: [{ name: 'SESSION_LLM_KEY', value: rollbackSecret }],
        },
        abort.signal,
        async (_machine, opts) => {
          provisionalGen = opts.registrationGeneration ?? '';
          // Simulate startOpenCodeServer creating the sandbox home before bootstrap fails.
          prepareOpenCodeSandboxHome({ uuid: provisionalGen });
          expect(existsSync(openCodeSandboxHomeRoot({ uuid: provisionalGen }))).toBe(
            true,
          );
          expect(
            existsSync(envOverlayPath(m, { name: opts.name, uuid: provisionalGen })),
          ).toBe(true);
          throw new Error('simulated bootstrap failure');
        },
        undefined,
        undefined,
        {
          kind: 'app-grant',
          source: 'stitchmux',
          machine: m.rcPrefix,
          grantId: issued.grant.grantId,
          appId: issued.grant.appId,
          appNamespace: issued.grant.appNamespace,
        },
      ),
    ).rejects.toMatchObject({ code: 'CREATE_FAILED' });
    expect(provisionalGen.length).toBeGreaterThan(0);
    expect(existsSync(openCodeSandboxHomeRoot({ uuid: provisionalGen }))).toBe(false);
    expect(
      existsSync(envOverlayPath(m, { name: 'oc-rollback', uuid: provisionalGen })),
    ).toBe(false);
    expect(findFilesContaining(stateDir, rollbackSecret)).toEqual([]);

    // 3b. clearProvisionalSessionOverlays cleans both env-overlay and sandbox-opencode (used by rollbackPending/bootstrap.block).
    const provDirect = makeSession({
      name: 'oc-direct-rb',
      dir: workspace,
      uuid: crypto.randomUUID(),
      agent: 'opencode',
      runtime: 'native',
      sandbox: 'workspace-strict',
      registrationGeneration: crypto.randomUUID(),
    });
    prepareOpenCodeSandboxHome(provDirect);
    await writeEnvOverlay(m, provDirect, [{ name: 'SESSION_LLM_KEY', value: 'temp' }]);
    clearProvisionalSessionOverlays(m, provDirect);
    expect(existsSync(openCodeSandboxHomeRoot(provDirect))).toBe(false);
    expect(existsSync(envOverlayPath(m, provDirect))).toBe(false);

    // 4. createControlSession UUID promotion migrates env-overlay.json when ready.uuid !== row.generation!
    const promoteSecret = `PROMOTE_SECRET_${crypto.randomUUID()}`;
    const promotedUuid = crypto.randomUUID();
    let seenProvisionalUuid = '';
    const promoteReceipt = await createControlSession(
      m,
      {
        requestId: crypto.randomUUID(),
        name: 'codex-promote-env',
        workspace,
        runtime: 'codex',
        flags: [],
        environment: [{ name: 'SESSION_LLM_KEY', value: promoteSecret }],
      },
      abort.signal,
      async (machine, opts) => {
        seenProvisionalUuid = opts.registrationGeneration ?? '';
        const created = makeSession({
          name: opts.name,
          dir: opts.dir,
          agent: opts.agent,
          runtime: 'app-server',
          uuid: promotedUuid,
          registrationGeneration: seenProvisionalUuid,
        });
        await writeSessionsUnlocked(machine, [...loadSessions(machine), created]);
        return created;
      },
    );
    expect(promoteReceipt.target.threadId).toBe(promotedUuid);
    expect(seenProvisionalUuid).not.toBe(promotedUuid);
    expect(
      existsSync(
        envOverlayPath(m, { name: 'codex-promote-env', uuid: seenProvisionalUuid }),
      ),
    ).toBe(false);
    expect(
      readEnvOverlay(m, {
        name: 'codex-promote-env',
        uuid: promotedUuid,
        registrationGeneration: seenProvisionalUuid,
      }),
    ).toEqual([{ name: 'SESSION_LLM_KEY', value: promoteSecret }]);

    // 5. Real forkControlSession on a non-sandboxed OpenCode session NEVER copies env-overlay.json!
    const forkSecret = `FORK_SOURCE_ONLY_${crypto.randomUUID()}`;
    const sourceGen = crypto.randomUUID();
    const source = makeSession({
      name: 'oc-fork-source',
      dir: workspace,
      uuid: crypto.randomUUID(),
      agent: 'opencode',
      runtime: 'native',
      registrationGeneration: sourceGen,
      nativeSession: { runtime: 'opencode', id: 'ses_src', version: '1.19.6' },
    });
    await writeSessionsUnlocked(m, [...loadSessions(m), source]);
    await writeEnvOverlay(m, source, [{ name: 'SESSION_LLM_KEY', value: forkSecret }]);
    await seedNativeSelection(m, source, {
      runtime: 'opencode',
      model: { provider: 'forktest', model: 'base' },
    });
    const proj = new OpenCodeProjection(m, source, process.pid);
    const nowMs = Date.now();
    const statusWriter = new ManagedRuntimeStatusWriter(m, source);
    const snap = {
      ...proj.snapshot(),
      connected: true,
      state: 'idle' as const,
      reason: null,
      observedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + NATIVE_RUNTIME_TTL_MS).toISOString(),
    };
    await statusWriter.write(snap);

    const forkMachinePath = join(root, 'fork-machine.json');
    writeFileSync(forkMachinePath, JSON.stringify(m), { mode: 0o600 });
    process.env.STITCHMUX_CONFIG = forkMachinePath;
    try {
      const forked = await forkControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          target: managedPeer(m.rcPrefix, source),
          registrationGeneration: sourceGen,
          generation: snap.generation,
          name: 'oc-fork-dest',
        },
        AbortSignal.timeout(15_000),
      );
      const destSession = loadSessions(m).find(
        (row) => row.name === forked.target.session,
      );
      expect(destSession).toBeDefined();
      if (!destSession) throw new Error('expected forked destination session');
      expect(readEnvOverlay(m, destSession)).toBeNull();
      expect(existsSync(envOverlayPath(m, destSession))).toBe(false);
      expect(readEnvOverlay(m, source)).toEqual([
        { name: 'SESSION_LLM_KEY', value: forkSecret },
      ]);
      expect(findFilesContaining(stateDir, forkSecret)).toEqual([
        envOverlayPath(m, source),
      ]);
    } finally {
      await stopSessionHost(m, 'oc-fork-dest').catch(() => undefined);
    }
  } finally {
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test('stitchmux control grant CLI parses --session-env, displays SESSION ENV, and rejects invalid/reserved names', async () => {
  const root = shortTempDir('stitchmux-grant-env-cli-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  for (const dir of [stateDir, workspace])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  const configPath = join(root, 'machine.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      claudeBin: '/bin/false',
      tmuxBin: '/bin/false',
      projectsDir: join(root, 'projects'),
      rcPrefix: 'host-a',
      stateDir,
      bootLabel: 'stitchmux.test',
    }),
    { mode: 0o600 },
  );

  const runCli = (args: string[]) =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args], {
      env: {
        ...process.env,
        STITCHMUX_CONFIG: configPath,
        STITCHMUX_STATE_DIR: stateDir,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

  try {
    const help = runCli(['control', 'grant', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain('--session-env');

    const issued = runCli([
      'control',
      'grant',
      'issue',
      'app-cli',
      '--workspace',
      workspace,
      '--session-env',
      'SESSION_LLM_KEY',
      '--session-env',
      'SESSION_PROXY_TOKEN',
    ]);
    expect(issued.exitCode).toBe(0);
    expect(issued.stdout.toString()).toContain(
      'session env: SESSION_LLM_KEY, SESSION_PROXY_TOKEN',
    );

    const listed = runCli(['control', 'grant', 'list']);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.toString()).toContain('SESSION ENV');
    expect(listed.stdout.toString()).toContain('SESSION_LLM_KEY, SESSION_PROXY_TOKEN');

    // Pairing request & approve CLI display session env.
    const m = makeMachine({ stateDir, rcPrefix: 'host-a' });
    const req = await createGrantPairingRequest(m, {
      appId: 'app-cli-pair',
      allowedWorkspaces: [workspace],
      sessionEnvironment: ['SESSION_LLM_KEY'],
    });
    const reqs = runCli(['control', 'grant', 'requests']);
    expect(reqs.exitCode).toBe(0);
    expect(reqs.stdout.toString()).toContain('SESSION ENV');
    expect(reqs.stdout.toString()).toContain('SESSION_LLM_KEY');

    const approved = runCli(['control', 'grant', 'approve', req.requestId]);
    expect(approved.exitCode).toBe(0);
    expect(approved.stdout.toString()).toContain('session env: SESSION_LLM_KEY');

    // Invalid flags: reserved name, lowercase name, missing value, wrong subcommand.
    expect(
      runCli(['control', 'grant', 'issue', 'app-bad', '--session-env', 'PATH']).exitCode,
    ).not.toBe(0);
    expect(
      runCli(['control', 'grant', 'issue', 'app-bad', '--session-env', 'lowercase_key'])
        .exitCode,
    ).not.toBe(0);
    expect(
      runCli(['control', 'grant', 'issue', 'app-bad', '--session-env']).exitCode,
    ).not.toBe(0);
    expect(
      runCli(['control', 'grant', 'list', '--session-env', 'SESSION_KEY']).exitCode,
    ).not.toBe(0);

    // Ensure issueAppGrant direct path also rejects reserved names.
    await expect(
      issueAppGrant(m, {
        appId: 'app-bad',
        sessionEnvironment: ['OPENCODE_CONFIG_CONTENT'],
      }),
    ).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
