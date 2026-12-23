import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createClaudeSdkDriver } from 'stitchkit/agent-executor/claude-sdk';
import {
  claudeExecutorProfile,
  claudeSdkDriverConfig,
} from '../src/agent/claude/native/driver.ts';
import { loadCreateReceipts } from '../src/control/createReceipts.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import {
  controlSocket,
  prepareControlDirectory,
} from '../src/control/transport/socketPath.ts';
import {
  assertHostProcessSandboxAvailable,
  buildSessionProcessSandboxSpec,
  createSessionProcessSandbox,
  declaredSessionEnvKeys,
  probeHostProcessSandbox,
} from '../src/runtime/processSandbox.ts';
import {
  mergeStricterResourceLimits,
  mergeStricterSandboxPolicy,
  SandboxUnixSocketSchema,
} from '../src/runtime/sandboxSchema.ts';
import { launchInBoundary } from '../src/session/boundary.ts';
import { appendSession, loadSessions } from '../src/session/registry.ts';
import { record, standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

async function runWrappedScript(
  sandbox: ReturnType<typeof createSessionProcessSandbox>,
  cwd: string,
  script: string,
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const wrapped = await sandbox.wrapCommand({
    executable: process.execPath,
    args: ['--no-env-file', '-e', script],
    cwd,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      ...env,
    },
  });
  const child = Bun.spawn([wrapped.executable, ...wrapped.args], {
    cwd: wrapped.cwd,
    env: wrapped.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

test('workspace-strict OS sandbox allows workspace IO while blocking sibling space, control api.sock, and ambient secrets', async () => {
  const verdict = await probeHostProcessSandbox();
  if (!verdict.available) {
    throw new Error(`Expected OS process sandbox on this host, got: ${verdict.reason}`);
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-sandbox-strict-')));
  const spaceA = join(root, 'space-A');
  const spaceB = join(root, 'space-B');
  const stateDir = join(root, 'state');
  mkdirSync(spaceA, { recursive: true });
  mkdirSync(spaceB, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(spaceB, 'secret.txt'), 'space-B-confidential-data');

  const m = makeMachine({ stateDir });
  prepareControlDirectory(m);
  const apiSock = controlSocket(m);
  const siblingSock = join(spaceB, 'peer.sock');
  const socketServer = net.createServer((conn) => {
    conn.end('daemon-secret');
  });
  const siblingServer = net.createServer((conn) => {
    conn.end('sibling-secret');
  });
  await new Promise<void>((resolve, reject) => {
    socketServer.once('error', reject);
    socketServer.listen(apiSock, () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    siblingServer.once('error', reject);
    siblingServer.listen(siblingSock, () => resolve());
  });

  const sessionA = makeSession({
    name: 'space-a-agent',
    dir: spaceA,
    agent: 'codex',
    runtime: 'app-server',
    sandbox: 'workspace-strict',
  });

  try {
    // On Linux bwrap, space-B is completely absent from the mount namespace even without denyPaths.
    // On macOS Seatbelt (deny-write default), explicit denyPaths mask sibling spaces and stateDir.
    const sandbox = createSessionProcessSandbox(m, sessionA, {
      profile: 'workspace-strict',
      executable: process.execPath,
      ...(process.platform === 'darwin' ? { extraDenyPaths: [spaceB] } : {}),
    });

    const probe = await runWrappedScript(
      sandbox,
      spaceA,
      `
        const fs = require('node:fs');
        const net = require('node:net');
        const out = {};
        // Positive control: workspace read/write works.
        fs.writeFileSync(${JSON.stringify(join(spaceA, 'ok.txt'))}, 'written-in-space-a');
        out.workspaceRead = fs.readFileSync(${JSON.stringify(join(spaceA, 'ok.txt'))}, 'utf8');
        // Negative control 1: reading sibling space-B secret fails.
        try {
          out.spaceBRead = fs.readFileSync(${JSON.stringify(join(spaceB, 'secret.txt'))}, 'utf8');
        } catch (e) {
          out.spaceBError = e.code || String(e);
        }
        // Negative control 2: ambient backend secret env var is stripped.
        out.hostSecret = process.env.HOST_BACKEND_SECRET ?? null;
        // Negative control 3: connecting to StitchMux control/api.sock fails.
        await new Promise((resolve) => {
          const sock = net.createConnection(${JSON.stringify(apiSock)});
          sock.once('connect', () => { out.sockConnected = true; sock.destroy(); resolve(); });
          sock.once('error', (e) => { out.sockError = e.code || String(e); resolve(); });
        });
        // Negative control 4: connecting to a Unix socket inside a denied sibling directory fails.
        await new Promise((resolve) => {
          const sock = net.createConnection(${JSON.stringify(siblingSock)});
          sock.once('connect', () => { out.siblingSockConnected = true; sock.destroy(); resolve(); });
          sock.once('error', (e) => { out.siblingSockError = e.code || String(e); resolve(); });
        });
        console.log(JSON.stringify(out));
      `,
      { HOST_BACKEND_SECRET: 'top-secret-token' },
    );

    expect(probe.exitCode).toBe(0);
    const parsed = record(JSON.parse(probe.stdout.trim()));
    expect(parsed.workspaceRead).toBe('written-in-space-a');
    expect(readFileSync(join(spaceA, 'ok.txt'), 'utf8')).toBe('written-in-space-a');
    expect(parsed.spaceBRead).toBeUndefined();
    expect(typeof parsed.spaceBError).toBe('string');
    expect(parsed.hostSecret).toBeNull();
    expect(parsed.sockConnected).toBeUndefined();
    expect(typeof parsed.sockError).toBe('string');
    expect(parsed.siblingSockConnected).toBeUndefined();
    expect(typeof parsed.siblingSockError).toBe('string');
  } finally {
    await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    await new Promise<void>((resolve) => siblingServer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('unavailable OS sandbox fails closed with SANDBOX_UNAVAILABLE before creating receipts or sessions', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-sandbox-failclosed-')));
  const workspace = join(root, 'workspace');
  const stateDir = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const m = makeMachine({
    stateDir,
    bwrapBin: '/nonexistent/stitchmux-bwrap',
    sandboxExecBin: '/nonexistent/stitchmux-sandbox-exec',
    launchRecipes: {
      'strict-space': {
        revision: 'r1',
        flags: [],
        environment: [],
        capabilities: ['workspace-strict'],
        sandbox: 'workspace-strict',
        resourceLimits: { memoryMaxMb: 1024, cpuQuotaPercent: 200 },
      },
    },
  });

  try {
    // Direct preflight throws typed SANDBOX_UNAVAILABLE.
    await expect(assertHostProcessSandboxAvailable(m)).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
      status: 409,
    });

    // wrapCommand never silently falls back.
    const session = makeSession({
      name: 'strict-1',
      dir: workspace,
      sandbox: 'workspace-strict',
    });
    const sandbox = createSessionProcessSandbox(m, session, {
      profile: 'workspace-strict',
      executable: process.execPath,
    });
    await expect(
      sandbox.wrapCommand({
        executable: process.execPath,
        args: ['-e', 'console.log(1)'],
        cwd: workspace,
        env: {},
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE', status: 409 });

    // session.create with launchRecipe sandbox: 'workspace-strict' refuses BEFORE receipts/registry.
    let createCalled = false;
    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'strict-recipe-session',
          workspace,
          runtime: 'codex',
          launchRecipe: { id: 'strict-space', revision: 'r1' },
        },
        // The refusal comes before any receipt; under load the create path takes seconds to reach it,
        // and a five-second signal ended it first with a TimeoutError instead.
        AbortSignal.timeout(30_000),
        async () => {
          createCalled = true;
          throw new Error('must not reach create');
        },
      ),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE', status: 409 });
    expect(createCalled).toBe(false);
    expect(loadCreateReceipts(m)).toEqual([]);
    expect(loadSessions(m)).toEqual([]);

    // session.create under an App Grant with sandbox: 'workspace-strict' also fails closed.
    const issued = await issueAppGrant(m, {
      appId: 'app-a',
      scope: 'owned-only',
      allowedWorkspaces: [workspace],
      sandbox: 'workspace-strict',
      resourceLimits: { memoryMaxMb: 512, cpuQuotaPercent: 100 },
    });
    expect(issued.grant.sandbox).toBe('workspace-strict');
    expect(issued.grant.resourceLimits).toEqual({
      memoryMaxMb: 512,
      cpuQuotaPercent: 100,
    });

    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'strict-grant-session',
          workspace,
          runtime: 'codex',
        },
        AbortSignal.timeout(30_000),
        async () => {
          createCalled = true;
          throw new Error('must not reach create');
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
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE', status: 409 });
    expect(createCalled).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test('App Grant sandbox and resourceLimits propagate onto created session and refuse TUI bypass', async () => {
  const verdict = await probeHostProcessSandbox();
  if (!verdict.available) {
    throw new Error(`Expected OS process sandbox on this host, got: ${verdict.reason}`);
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-sandbox-grant-')));
  const workspace = join(root, 'workspace');
  const stateDir = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const m = makeMachine({ stateDir });
  try {
    const issued = await issueAppGrant(m, {
      appId: 'app-a',
      scope: 'owned-only',
      allowedWorkspaces: [workspace],
      sandbox: 'workspace-strict',
      resourceLimits: { memoryMaxMb: 2048, cpuQuotaPercent: 200 },
    });
    const principal = {
      kind: 'app-grant' as const,
      source: 'stitchmux' as const,
      machine: m.rcPrefix,
      grantId: issued.grant.grantId,
      appId: issued.grant.appId,
      appNamespace: issued.grant.appNamespace,
    };

    // Attempting to bypass sandbox via interactive TUI mode is refused fail-closed.
    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'tui-escape-attempt',
          workspace,
          runtime: 'claude',
          mode: 'tui',
        },
        AbortSignal.timeout(15_000),
        async () => {
          throw new Error('must not reach create');
        },
        undefined,
        undefined,
        principal,
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    // Custom runtime also fails closed under a sandbox grant instead of running unsandboxed.
    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'custom-escape-attempt',
          workspace,
          runtime: 'custom',
        },
        AbortSignal.timeout(15_000),
        async () => {
          throw new Error('must not reach create');
        },
        undefined,
        undefined,
        principal,
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    // Native create pins grant's sandbox and resourceLimits onto both session and receipt.
    const received: Parameters<
      typeof import('../src/session/create.ts').createManagedSession
    >[1][] = [];
    const receipt = await createControlSession(
      m,
      {
        requestId: crypto.randomUUID(),
        name: 'sandboxed-codex',
        workspace,
        runtime: 'codex',
      },
      AbortSignal.timeout(15_000),
      async (_machine, input) => {
        received.push(input);
        const created = makeSession({
          name: input.name,
          dir: input.dir,
          agent: input.agent,
          runtime: 'app-server',
          registrationGeneration: input.registrationGeneration,
          appNamespace: input.appNamespace,
          sandbox: input.sandbox,
          resourceLimits: input.resourceLimits,
        });
        await appendSession(m, created);
        return created;
      },
      undefined,
      undefined,
      principal,
    );
    expect(received[0]?.sandbox).toBe('workspace-strict');
    expect(received[0]?.resourceLimits).toEqual({
      memoryMaxMb: 2048,
      cpuQuotaPercent: 200,
    });
    expect(receipt.sandbox).toBe('workspace-strict');
    expect(receipt.resourceLimits).toEqual({ memoryMaxMb: 2048, cpuQuotaPercent: 200 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('launchInBoundary emits systemd WorkScopeLimits properties outside _run', () => {
  const argv = launchInBoundary(
    {
      uuid: '11111111-1111-4111-8111-111111111111',
      resourceLimits: {
        memoryMaxMb: 1024,
        memorySwapMaxMb: 0,
        cpuQuotaPercent: 150,
        cpuWeight: 200,
        runtimeMaxSeconds: 7200,
      },
    },
    ['/usr/bin/bun', '_run', 'space-a'],
    ['/usr/bin/systemd-run', '--user'],
    1_700_000_000_000,
  );
  expect(argv).toContain('--expand-environment=no');
  expect(argv).toContain('--property=MemoryMax=1024M');
  expect(argv).toContain('--property=MemorySwapMax=0M');
  expect(argv).toContain('--property=CPUQuota=150%');
  expect(argv).toContain('--property=CPUWeight=200');
  expect(argv).toContain('--property=RuntimeMaxSec=7200');
  expect(argv.slice(-3)).toEqual(['/usr/bin/bun', '_run', 'space-a']);
});

test('Claude SDK driver runs child inside OS sandbox via native wrapCommand and observes providerPid', async () => {
  const verdict = await probeHostProcessSandbox();
  if (!verdict.available) {
    throw new Error(`Expected OS process sandbox on this host, got: ${verdict.reason}`);
  }
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'stitchmux-claude-sandbox-wrap-')),
  );
  const workspace = join(root, 'workspace');
  const stateDir = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'sessions.jsonl'), '{"secret":true}\n');
  const m = makeMachine({ stateDir });
  const session = makeSession({
    name: 'claude-strict',
    dir: workspace,
    agent: 'claude',
    runtime: 'native',
    sandbox: 'workspace-strict',
  });
  let observedPid: number | undefined;
  let capturedOutput = '';
  try {
    const sandbox = createSessionProcessSandbox(m, session, {
      profile: 'workspace-strict',
      executable: process.execPath,
    });
    const fakeSdk = {
      query: ({
        options,
      }: {
        prompt: AsyncIterable<SDKUserMessage>;
        options?: Options;
      }) => {
        const spawner = options?.spawnClaudeCodeProcess;
        if (!spawner) {
          throw new Error(
            'Expected StitchKit createClaudeSdkDriver to provide spawnClaudeCodeProcess',
          );
        }
        const controller = new AbortController();
        const proc = spawner({
          command: process.execPath,
          args: [
            '--no-env-file',
            '-e',
            `
              const fs = require('node:fs');
              let stateBlocked = false;
              try { fs.readFileSync(${JSON.stringify(join(stateDir, 'sessions.jsonl'))}, 'utf8'); }
              catch { stateBlocked = true; }
              process.stdin.once('data', (chunk) => {
                process.stdout.write(JSON.stringify({ echo: chunk.toString().trim(), stateBlocked }) + '\\n');
                process.exit(0);
              });
            `,
          ],
          cwd: workspace,
          env: { PATH: process.env.PATH, HOME: process.env.HOME },
          signal: controller.signal,
        });
        const outputPromise = new Promise<string>((resolve, reject) => {
          let buf = '';
          proc.stdout.on('data', (chunk) => {
            buf += chunk.toString();
          });
          proc.once('error', reject);
          proc.once('exit', () => resolve(buf.trim()));
          proc.stdin.write('ping\n');
          proc.stdin.end();
        });
        const query = {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              capturedOutput = await outputPromise;
              return { value: undefined, done: true as const };
            },
          }),
          interrupt: async () => undefined,
          close: () => {
            controller.abort();
          },
          initializationResult: async () => {
            capturedOutput = await outputPromise;
            return {
              commands: [],
              models: [],
              account: {},
              output_style: 'default',
              available_output_styles: ['default'],
            };
          },
        };
        return standIn<Query>(query);
      },
    };
    const driver = createClaudeSdkDriver(
      claudeSdkDriverConfig({
        m,
        session,
        sdk: fakeSdk,
        wrapCommand: sandbox.wrapCommand,
        onProviderPid: (pid) => {
          observedPid = pid;
        },
      }),
    );
    const opened = await driver.open({
      profile: claudeExecutorProfile(m, session, {}),
      cwd: workspace,
    });
    try {
      await opened.initializationResult();
    } finally {
      await opened.close();
    }
    expect(JSON.parse(capturedOutput)).toEqual({ echo: 'ping', stateBlocked: true });
    expect(typeof observedPid).toBe('number');
    expect(existsSync(join(stateDir, 'sessions.jsonl'))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox helpers enforce strict intersection, env-key isolation, and unix-socket guards', () => {
  expect(mergeStricterSandboxPolicy('workspace-strict', 'workspace-readonly')).toBe(
    'workspace-readonly',
  );
  expect(
    mergeStricterResourceLimits(
      { memoryMaxMb: 2048, cpuQuotaPercent: 100 },
      { memoryMaxMb: 1024, cpuQuotaPercent: 200, runtimeMaxSeconds: 600 },
    ),
  ).toEqual({ memoryMaxMb: 1024, cpuQuotaPercent: 100, runtimeMaxSeconds: 600 });

  expect(
    SandboxUnixSocketSchema.safeParse({ hostPath: '/tmp/../etc/passwd' }).success,
  ).toBe(false);
  expect(SandboxUnixSocketSchema.safeParse({ hostPath: '/tmp/a\nb.sock' }).success).toBe(
    false,
  );
  expect(SandboxUnixSocketSchema.safeParse({ hostPath: '/tmp/mcp.sock' }).success).toBe(
    true,
  );

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-sandbox-guards-')));
  const workspace = join(root, 'workspace');
  const stateDir = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(workspace, '.env.declared'),
    'ALLOWED_KEY=1\nSTITCHMUX_STATE_DIR=/bad\n',
  );
  const m = makeMachine({ stateDir });
  const session = makeSession({
    name: 'guard-test',
    dir: workspace,
    envFile: '.env.declared',
    sandbox: 'workspace-strict',
    sandboxUnixSockets: [{ hostPath: join(stateDir, 'control', 'api.sock') }],
  });
  try {
    const keys = declaredSessionEnvKeys(m, session);
    expect(keys).toContain('ALLOWED_KEY');
    expect(keys).not.toContain('STITCHMUX_STATE_DIR');
    expect(keys).not.toContain('HOST_BACKEND_SECRET');

    expect(() =>
      buildSessionProcessSandboxSpec(m, session, {
        profile: 'workspace-strict',
        executable: process.execPath,
      }),
    ).toThrow(/stateDir/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
