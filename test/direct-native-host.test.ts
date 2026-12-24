import { expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkOwnerSchema, workUnitName } from 'stitchkit/service-host/work';
import { composeSnapshot } from '../src/agent/claude/native/snapshot.ts';
import { initialTurn } from '../src/agent/claude/native/turn.ts';
import { buildPrompt } from '../src/agent/prompt/managePrompt.ts';
import { buildEnvelope } from '../src/chat/compose.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { cmdInbox } from '../src/commands/inbox.ts';
import { cmdLogs } from '../src/commands/logs.ts';
import { reportSweep } from '../src/commands/restartAll.ts';
import { cmdAttach } from '../src/commands/sleep.ts';
import { cmdWindow } from '../src/commands/window.ts';
import { pidExists } from '../src/external/terminate.ts';
import { collectRows } from '../src/inventory/rows.ts';
import {
  observedAgentPanes,
  observedSessionInventory,
  observedTmuxSessions,
} from '../src/monitoring/tmux.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { buildSessionWorkOwner } from '../src/session/boundary.ts';
import {
  buildDirectChildEnv,
  isDirectSessionRunning,
  startDirectSupervisor,
  stopDirectSupervisor,
  stopDirectSupervisorIfGeneration,
} from '../src/session/directHost.ts';
import { stopSessionHost, tmuxAttachRefusal } from '../src/session/host.ts';
import { usesDirectSessionHost } from '../src/session/hostKind.ts';
import { typeKeys } from '../src/session/keys.ts';
import { reservePendingSession } from '../src/session/pending.ts';
import { appendSession } from '../src/session/registry.ts';
import { PendingSessionSchema } from '../src/session/schema.ts';
import { sleepIdleSessions } from '../src/session/sleep/autoSleep.ts';
import { tmuxSessionAlive } from '../src/session/sleep/release.ts';
import { readSleep, writeSleep } from '../src/session/sleep/store.ts';
import { wakeSession } from '../src/session/sleep/wake.ts';
import { startBootstrapSession, startSession } from '../src/session/start.ts';
import { steerNativeTurn } from '../src/steering/service.ts';
import { newTmuxSession } from '../src/tmux/tmux.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { killTmuxServer, makeMachine, makeSession } from './helpers.ts';

function makeFailingTmuxBin(dir: string): { bin: string; callsFile: string } {
  const callsFile = join(dir, 'tmux-calls.log');
  const bin = join(dir, 'fake-tmux.sh');
  writeFileSync(
    bin,
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(callsFile)}\nexit 99\n`,
    'utf8',
  );
  chmodSync(bin, 0o755);
  return { bin, callsFile };
}

function makeNoServerTmuxBin(dir: string): string {
  const bin = join(dir, 'no-server-tmux.sh');
  writeFileSync(
    bin,
    '#!/bin/sh\necho "no server running on /tmp/tmux-fake/default" >&2\nexit 1\n',
    'utf8',
  );
  chmodSync(bin, 0o755);
  return bin;
}

function makeHangingClaudeSdk(dir: string): string {
  const sdkDir = join(dir, 'claude-sdk');
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `export function query({ options }) {
  const signal = options?.abortController?.signal;
  const wait = () => new Promise((resolve) => {
    if (signal?.aborted) { resolve(undefined); return; }
    signal?.addEventListener('abort', () => resolve(undefined), { once: true });
    setTimeout(() => resolve(undefined), 60_000);
  });
  return {
    initializationResult: () => wait().then(() => ({ models: [], commands: [], account: {} })),
    supportedModels: async () => [],
    supportedCommands: async () => [],
    accountInfo: async () => ({}),
    mcpServerStatus: async () => [],
    close: async () => {},
    [Symbol.asyncIterator]: async function* () { await wait(); },
  };
}
`,
    'utf8',
  );
  return sdkDir;
}

test('headless native sessions start via DirectSessionHost without launching in tmux even when tmux is configured', async () => {
  const f = antigravityFixture();
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-start-'));
  const tmux = makeFailingTmuxBin(root);
  const hangingSdk = makeHangingClaudeSdk(root);
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir: join(root, 'state'),
    tmuxBin: tmux.bin,
    tmuxSocket: `sock-${crypto.randomUUID()}`,
    antigravityBin: f.binPath,
    antigravityDataDir: f.dataDir,
    claudeBin: '/bin/sh',
    claudeNativeRuntime: true,
    claudeNativeSdk: hangingSdk,
  });
  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const prevConfig = process.env.STITCHMUX_CONFIG;
  process.env.STITCHMUX_CONFIG = configPath;

  const s = makeSession({
    name: 'native-claude-headless',
    uuid: crypto.randomUUID(),
    agent: 'claude',
    runtime: 'native',
    dir: root,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: '1.0.0' },
  });
  await appendSession(m, s);
  const bootGen = crypto.randomUUID();
  const pending = PendingSessionSchema.parse({
    generation: bootGen,
    marker: `stitchmux_${bootGen}`,
    operation: { kind: 'create' },
    session: {
      name: 'native-bootstrap-headless',
      dir: f.workspace,
      agent: 'antigravity',
      runtime: 'native',
      flags: [],
      router: false,
      registrationGeneration: bootGen,
    },
    createdAt: new Date().toISOString(),
    status: 'pending',
  });
  await reservePendingSession(m, pending);
  try {
    // Cold native bootstrap must not touch tmuxBin at all, and the supervisor must stay alive.
    await startBootstrapSession(m, pending);
    await Bun.sleep(250);
    expect(existsSync(tmux.callsFile)).toBe(false);
    expect(await isDirectSessionRunning(m, pending.session.name)).toBe(true);

    // startSession for an existing headless native session never calls tmux new-session and stays alive.
    await startSession(m, s.name, s.dir);
    await Bun.sleep(500);
    const tmuxCalls = existsSync(tmux.callsFile)
      ? readFileSync(tmux.callsFile, 'utf8')
      : '';
    expect(tmuxCalls).not.toContain('new-session');
    expect(await isDirectSessionRunning(m, s.name)).toBe(true);
  } finally {
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    await stopSessionHost(m, pending.session.name).catch(() => undefined);
    await stopSessionHost(m, s.name).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('buildSessionWorkOwner assigns unique scope names across restarts and caps id/label within StitchKit schema limits', () => {
  const longId = 'a'.repeat(120);
  const longLabel = 'session-'.repeat(35); // 280 chars (> 120)
  const first = WorkOwnerSchema.parse(buildSessionWorkOwner(longId, longLabel));
  const second = WorkOwnerSchema.parse(buildSessionWorkOwner(longId, longLabel));
  expect(first.id.length).toBeLessThanOrEqual(96);
  expect(first.label.length).toBeLessThanOrEqual(120);
  expect(second.id.length).toBeLessThanOrEqual(96);
  expect(second.label.length).toBeLessThanOrEqual(120);
  const unit1 = workUnitName({ launcher: first.launcher, id: first.id });
  const unit2 = workUnitName({ launcher: second.launcher, id: second.id });
  expect(unit1).not.toBe(unit2);
});

test('collectRows reports tmux=null with live uptime for direct sessions and tmux!=null for coexisting tmux sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-rows-'));
  const realTmux = Bun.which('tmux');
  const tmuxBin = realTmux ?? makeNoServerTmuxBin(root);
  const socket = `sock-${crypto.randomUUID()}`;
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir: join(root, 'state'),
    tmuxBin,
    tmuxSocket: socket,
  });
  const directSession = makeSession({
    name: 'direct-agy',
    uuid: crypto.randomUUID(),
    agent: 'antigravity',
    runtime: 'native',
    dir: root,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1.0.0' },
  });
  const tmuxSession = makeSession({
    name: 'tui-claude',
    uuid: crypto.randomUUID(),
    agent: 'claude',
    runtime: 'tui',
    dir: root,
    registrationGeneration: crypto.randomUUID(),
  });
  await appendSession(m, directSession);
  await appendSession(m, tmuxSession);
  try {
    await startDirectSupervisor(m, {
      name: directSession.name,
      dir: root,
      sessionId: directSession.uuid,
      cmd: ['/bin/sleep', '30'],
    });
    if (realTmux) {
      await newTmuxSession(m, tmuxSession.name, root, ['/bin/sleep', '30'], {});
    }

    const cliRows = await collectRows(m);
    const cliDirect = cliRows.find((r) => r.session.name === directSession.name);
    expect(cliDirect?.running).toBe(true);
    expect(cliDirect?.uptimeSeconds).not.toBeNull();
    expect(cliDirect?.createdAt).not.toBeNull();
    expect(cliDirect?.tmux).toBeNull();
    if (realTmux) {
      const cliTmux = cliRows.find((r) => r.session.name === tmuxSession.name);
      expect(cliTmux?.running).toBe(true);
      expect(cliTmux?.uptimeSeconds).not.toBeNull();
      expect(cliTmux?.tmux?.session).toBe(tmuxSession.name);
    }

    const created = await observedSessionInventory(m);
    const daemonRows = await collectRows(m, {
      observation: {
        created,
        agentPanes: observedAgentPanes(m),
        tmuxSessions: observedTmuxSessions(m),
        panes: new Map(),
      },
    });
    const daemonDirect = daemonRows.find((r) => r.session.name === directSession.name);
    expect(daemonDirect?.running).toBe(true);
    expect(daemonDirect?.uptimeSeconds).not.toBeNull();
    expect(daemonDirect?.tmux).toBeNull();
    if (realTmux) {
      const daemonTmux = daemonRows.find((r) => r.session.name === tmuxSession.name);
      expect(daemonTmux?.running).toBe(true);
      expect(daemonTmux?.tmux?.session).toBe(tmuxSession.name);
    }
  } finally {
    await stopDirectSupervisor(m, directSession.name).catch(() => undefined);
    if (realTmux) {
      await killTmuxServer(realTmux, socket, root).catch(() => undefined);
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('tmuxSessionAlive detects a live direct supervisor on a tmux-configured host', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-alive-'));
  const tmuxBin = makeNoServerTmuxBin(root);
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir: join(root, 'state'),
    tmuxBin,
    tmuxSocket: `sock-${crypto.randomUUID()}`,
  });
  try {
    await startDirectSupervisor(m, {
      name: 'direct-wake-target',
      dir: root,
      sessionId: crypto.randomUUID(),
      cmd: ['/bin/sleep', '30'],
    });
    expect(await tmuxSessionAlive(m, 'direct-wake-target')).toBe(true);
  } finally {
    await stopDirectSupervisor(m, 'direct-wake-target').catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('delegated Codex app-server steers without tmux pane checks and typeKeys returns no-composer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-codex-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmuxBin = makeNoServerTmuxBin(root);
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir,
    tmuxBin,
    tmuxSocket: `sock-${crypto.randomUUID()}`,
  });
  const regGen = crypto.randomUUID();
  const statusGen = crypto.randomUUID();
  const s = makeSession({
    name: 'codex-delegated',
    agent: 'codex',
    runtime: 'app-server',
    dir: root,
    registrationGeneration: regGen,
    delegation: {
      requestId: crypto.randomUUID(),
      parent: {
        target: {
          kind: 'managed',
          source: 'stitchmux',
          agent: 'codex',
          machine: 'host-a',
          session: 'parent-a',
          threadId: crypto.randomUUID(),
        },
        registrationGeneration: crypto.randomUUID(),
      },
      policy: {
        workspace: root,
        access: 'workspace-write',
        readScope: 'host',
        network: false,
      },
      policyDigest: 'a'.repeat(64),
    },
  });
  await appendSession(m, s);

  try {
    const keysResult = await typeKeys(m, s, '/status', 'cli');
    expect(keysResult?.reason).toBe('no-composer');

    let gateCalled = false;
    let typingCalled = false;
    let captureCalled = false;
    const receipt = await steerNativeTurn(
      m,
      cliPrincipal(m.rcPrefix),
      {
        operationId: crypto.randomUUID(),
        target: managedPeer(m.rcPrefix, s),
        registrationGeneration: regGen,
        generation: statusGen,
        expectedTurnId: 'turn-1',
        body: 'keep going',
        images: [],
      },
      AbortSignal.timeout(10_000),
      {
        connect: async () => ({
          readThread: async () => ({
            thread: {
              id: s.uuid,
              status: { type: 'active', activeFlags: [] },
            },
          }),
          steerTurn: async () => ({ turnId: 'turn-1' }),
          listTurns: async () => ({ data: [], nextCursor: null }),
          close: async () => undefined,
        }),
        readStatus: () => ({
          protocol: 1,
          status: 'live',
          reason: null,
          snapshot: {
            protocol: 1,
            provider: 'codex',
            machine: m.rcPrefix,
            session: s.name,
            threadId: s.uuid,
            generation: statusGen,
            sequence: 1,
            pid: process.pid,
            providerPid: process.pid,
            version: '0.151.0',
            connected: true,
            state: 'working',
            reason: null,
            observedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            turn: {
              id: 'turn-1',
              status: 'inProgress',
              startedAt: new Date().toISOString(),
            },
            events: [],
            nativeSequence: 0,
            nativeItems: [],
            pendingRequests: [],
            nativeSelection: null,
          },
        }),
        typing: async () => {
          typingCalled = true;
          return false;
        },
        gate: async () => {
          gateCalled = true;
          return false;
        },
        capture: async () => {
          captureCalled = true;
          return '';
        },
        images: async () => undefined,
      },
    );
    expect(receipt.state).toBe('submitted');
    expect(typingCalled).toBe(false);
    expect(gateCalled).toBe(false);
    expect(captureCalled).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sleepIdleSessions honors DirectSessionHost startedAt grace window over a stale awake anchor and reportSweep recognizes live direct callers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-autosleep-'));
  const tmuxBin = makeNoServerTmuxBin(root);
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir: join(root, 'state'),
    tmuxBin,
    tmuxSocket: `sock-${crypto.randomUUID()}`,
  });
  const regGen = crypto.randomUUID();
  const statusGen = crypto.randomUUID();
  const s = makeSession({
    name: 'direct-claude-idle',
    uuid: crypto.randomUUID(),
    agent: 'claude',
    runtime: 'native',
    dir: root,
    chatEnabled: true,
    registrationGeneration: regGen,
    nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: '1.0.0' },
  });
  await appendSession(m, s);
  await seedNativeSelection(m, s, {
    runtime: 'claude',
    model: { provider: 'claude', model: 'sonnet' },
  });
  const now = Date.now();
  await new ManagedRuntimeStatusWriter(m, s).write({
    ...composeSnapshot({
      identity: {
        machine: m.rcPrefix,
        session: s.name,
        threadId: s.uuid,
        generation: statusGen,
        pid: process.pid,
        providerPid: process.pid,
        version: '1.0.0',
      },
      sequence: 1,
      connected: true,
      turn: initialTurn,
      turnId: null,
      turnStartedAt: null,
      items: [],
      pending: [],
      selection: null,
      permissionMode: undefined,
      contextUsage: undefined,
      planLimits: undefined,
      account: undefined,
      spend: undefined,
      fileCheckpoints: false,
      mcpServers: undefined,
      now,
    }),
    nativeSession: s.nativeSession,
    registrationGeneration: regGen,
  });

  // Real readable old idle anchor: `sleep.json` with `phase: 'awake'` two hours ago.
  const twoHoursAgoIso = new Date(now - 2 * 60 * 60_000).toISOString();
  const peer = managedPeer(m.rcPrefix, s);
  await writeSleep(m, s, {
    target: peer,
    operationId: crypto.randomUUID(),
    registrationGeneration: regGen,
    phase: 'awake',
    proof: {
      target: peer,
      registrationGeneration: regGen,
      revision: 'd'.repeat(64),
      generation: null,
      observedAt: twoHoursAgoIso,
      eligible: true,
      reason: null,
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      processes: [],
    },
    updatedAt: twoHoursAgoIso,
  });

  try {
    // Negative control: without a direct supervisor startedAt, the 2h-old awake anchor IS old enough
    // to qualify as an idle-sleep candidate (passes past the idleAfterMs gate into previewSleep).
    const beforeDirect = await sleepIdleSessions(m, {
      idleAfterMs: 30 * 60_000,
      dryRun: true,
      now,
    });
    expect(beforeDirect.length).toBe(1);
    expect(beforeDirect[0]?.target).toEqual(peer);

    // Positive control: once DirectSessionHost started NOW, its startedAt overrides the 2h-old
    // awake anchor and preserves the full idleAfterMs grace window (empty receipts = not idle).
    await startDirectSupervisor(m, {
      name: s.name,
      dir: root,
      sessionId: s.uuid,
      cmd: ['/bin/sleep', '30'],
    });
    const afterDirect = await sleepIdleSessions(m, {
      idleAfterMs: 30 * 60_000,
      dryRun: true,
      now,
    });
    expect(afterDirect).toEqual([]);

    await reportSweep(m, s.name, [s.name], null);
    const ledger = loadLedger(m);
    const last = ledger.at(-1);
    expect(last?.to).toEqual(peer);
    expect(last?.body).not.toContain('did NOT come back up');
  } finally {
    await stopDirectSupervisor(m, s.name).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('usesDirectSessionHost routes headless natives and delegated Codex to DirectSessionHost while keeping TUI and interactive Codex in tmux', () => {
  const tmuxM = makeMachine({ tmuxBin: '/bin/sh', pluginMode: false });
  const pluginM = makeMachine({ tmuxBin: '/bin/sh', pluginMode: true });
  const noTmuxM = makeMachine({ tmuxBin: undefined, pluginMode: false });

  expect(usesDirectSessionHost(tmuxM, { agent: 'claude', runtime: 'native' })).toBe(true);
  expect(usesDirectSessionHost(tmuxM, { agent: 'antigravity', runtime: 'native' })).toBe(
    true,
  );
  expect(usesDirectSessionHost(tmuxM, { agent: 'opencode', runtime: 'native' })).toBe(
    true,
  );
  expect(usesDirectSessionHost(tmuxM, { agent: 'custom', runtime: 'native' })).toBe(true);
  expect(
    usesDirectSessionHost(tmuxM, {
      agent: 'codex',
      runtime: 'app-server',
      delegation: {
        requestId: crypto.randomUUID(),
        parent: {
          target: {
            kind: 'managed',
            source: 'stitchmux',
            agent: 'codex',
            machine: 'host-a',
            session: 'parent-a',
            threadId: crypto.randomUUID(),
          },
          registrationGeneration: crypto.randomUUID(),
        },
        policy: {
          workspace: '/tmp',
          access: 'read-only',
          readScope: 'host',
          network: false,
        },
        policyDigest: 'b'.repeat(64),
      },
    }),
  ).toBe(true);
  expect(usesDirectSessionHost(tmuxM, { agent: 'codex', runtime: 'app-server' })).toBe(
    false,
  );
  expect(usesDirectSessionHost(tmuxM, { agent: 'claude', runtime: 'tui' })).toBe(false);
  expect(usesDirectSessionHost(tmuxM, { agent: 'codex', runtime: 'tui' })).toBe(false);
  expect(usesDirectSessionHost(tmuxM)).toBe(false);

  expect(usesDirectSessionHost(pluginM, { agent: 'claude', runtime: 'tui' })).toBe(true);
  expect(usesDirectSessionHost(noTmuxM, { agent: 'codex', runtime: 'app-server' })).toBe(
    true,
  );

  const delegatedPrompt = buildPrompt(
    'c-del',
    'stitchmux',
    'codex',
    'stitchmux',
    false,
    [],
    undefined,
    'host-a',
    {
      platform: 'darwin',
      host: tmuxM,
      session: {
        agent: 'codex',
        runtime: 'app-server',
        delegation: {
          requestId: crypto.randomUUID(),
          parent: {
            target: {
              kind: 'managed',
              source: 'stitchmux',
              agent: 'codex',
              machine: 'host-a',
              session: 'parent-a',
              threadId: crypto.randomUUID(),
            },
            registrationGeneration: crypto.randomUUID(),
          },
          policy: {
            workspace: '/tmp',
            access: 'read-only',
            readScope: 'host',
            network: false,
          },
          policyDigest: 'c'.repeat(64),
        },
      },
    },
  );
  const interactiveCodexPrompt = buildPrompt(
    'c-int',
    'stitchmux',
    'codex',
    'stitchmux',
    false,
    [],
    undefined,
    'host-a',
    {
      platform: 'darwin',
      host: tmuxM,
      session: { agent: 'codex', runtime: 'app-server' },
    },
  );
  expect(delegatedPrompt).not.toContain('install --restart-tmux');
  expect(interactiveCodexPrompt).toContain('install --restart-tmux');
});

test('buildDirectChildEnv strips caller session, plugin-mode, tmux, and provider markers while applying extraEnv overrides and deletions', () => {
  const m = makeMachine({ stateDir: '/tmp/stitchmux-env-test', pluginMode: false });
  const env = buildDirectChildEnv(
    m,
    {
      STITCHMUX_BOOTSTRAP_GENERATION: 'gen-123',
      CLAUDE_CONFIG_DIR: undefined,
      CUSTOM_KEEP: 'ok',
    },
    {
      PATH: '/usr/bin:/bin',
      STITCHMUX_SESSION: 'caller-session',
      STITCHMUX_ADDRESS: 'host-a:caller-session',
      STITCHMUX_CHAT_CREDENTIAL: 'secret-token',
      STITCHMUX_BOOTSTRAP_GENERATION: 'old-gen',
      STITCHMUX_PLUGIN_MODE: '1',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SSE_PORT: '12345',
      CLAUDE_CODE_SESSION_ID: 'caller-claude-id',
      CLAUDE_CONFIG_DIR: '/tmp/caller-profile',
      TMUX: '/tmp/tmux-1000/default,1,0',
      TMUX_PANE: '%7',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'parent',
      OPENCODE_SERVER_USERNAME: 'u',
      OPENCODE_SERVER_PASSWORD: 'p',
      IS_SANDBOX: '1',
      STITCHKIT_WORK_ORIGIN: 'parent-origin',
    },
  );
  expect(env.STITCHMUX_STATE_DIR).toBe('/tmp/stitchmux-env-test');
  expect(env.STITCHMUX_BOOTSTRAP_GENERATION).toBe('gen-123');
  expect(env.CUSTOM_KEEP).toBe('ok');
  for (const forbidden of [
    'STITCHMUX_SESSION',
    'STITCHMUX_ADDRESS',
    'STITCHMUX_CHAT_CREDENTIAL',
    'STITCHMUX_PLUGIN_MODE',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_SSE_PORT',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CONFIG_DIR',
    'TMUX',
    'TMUX_PANE',
    'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
    'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
    'OPENCODE_SERVER_USERNAME',
    'OPENCODE_SERVER_PASSWORD',
    'IS_SANDBOX',
    'STITCHKIT_WORK_ORIGIN',
  ]) {
    expect(env[forbidden]).toBeUndefined();
  }
  const pluginM = makeMachine({ stateDir: '/tmp/stitchmux-env-test', pluginMode: true });
  expect(
    buildDirectChildEnv(pluginM, {}, { PATH: '/usr/bin' }).STITCHMUX_PLUGIN_MODE,
  ).toBe('1');
  const withProfile = buildDirectChildEnv(
    m,
    { CLAUDE_CONFIG_DIR: '/tmp/selected-profile' },
    { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/tmp/caller-profile' },
  );
  expect(withProfile.CLAUDE_CONFIG_DIR).toBe('/tmp/selected-profile');
});

test('concurrent startDirectSupervisor calls serialize under lock and stopDirectSupervisorIfGeneration checks generation under lock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-lock-'));
  const spawnCountFile = join(root, 'spawns.log');
  const script = join(root, 'sleeper.sh');
  writeFileSync(
    script,
    `#!/bin/sh\necho $$ >> ${JSON.stringify(spawnCountFile)}\nexec /bin/sleep 30\n`,
    'utf8',
  );
  chmodSync(script, 0o755);
  const m = makeMachine({ rcPrefix: 'host-a', stateDir: join(root, 'state') });
  try {
    const genA = crypto.randomUUID();
    const genB = crypto.randomUUID();
    const [first, second] = await Promise.all([
      startDirectSupervisor(m, {
        name: 'locked-direct',
        dir: root,
        sessionId: crypto.randomUUID(),
        generation: genA,
        cmd: [script],
      }),
      startDirectSupervisor(m, {
        name: 'locked-direct',
        dir: root,
        sessionId: crypto.randomUUID(),
        generation: genA,
        cmd: [script],
      }),
    ]);
    expect(first.pid).toBe(second.pid);
    const deadline = Date.now() + 5_000;
    let raw = '';
    while (Date.now() < deadline) {
      if (existsSync(spawnCountFile)) {
        raw = readFileSync(spawnCountFile, 'utf8');
        if (raw.includes('\n')) break;
      }
      await Bun.sleep(25);
    }
    const pids = raw
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    expect(pids).toEqual([String(first.pid)]);

    // Wrong generation must NOT kill or delete the live supervisor record.
    expect(await stopDirectSupervisorIfGeneration(m, 'locked-direct', genB)).toEqual({
      killed: false,
      lingering: null,
    });
    expect(await isDirectSessionRunning(m, 'locked-direct')).toBe(true);

    // Matching generation stops it cleanly under the same lock.
    expect(await stopDirectSupervisorIfGeneration(m, 'locked-direct', genA)).toEqual({
      killed: true,
      lingering: null,
    });
    expect(await isDirectSessionRunning(m, 'locked-direct')).toBe(false);
    const finalPids = readFileSync(spawnCountFile, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    expect(finalPids).toEqual([String(first.pid)]);
  } finally {
    await stopDirectSupervisor(m, 'locked-direct').catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('startDirectSupervisor handles spawn errors safely, falls back on missing cwd, and terminates unobserved children', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-safety-'));
  const m = makeMachine({ rcPrefix: 'host-a', stateDir: join(root, 'state') });
  try {
    // 1. Nonexistent executable rejects cleanly without crashing the process with an uncaught error event.
    await expect(
      startDirectSupervisor(m, {
        name: 'bad-exec',
        dir: root,
        sessionId: crypto.randomUUID(),
        cmd: ['/nonexistent/stitchmux-supervisor-bin'],
      }),
    ).rejects.toThrow(/DirectSessionHost failed to spawn supervisor/);

    // 2. Missing session directory falls back to stateDir so `_run` can start and record LifecycleBlock.
    const missingDirRec = await startDirectSupervisor(m, {
      name: 'missing-cwd',
      dir: join(root, 'vanished-workspace'),
      sessionId: crypto.randomUUID(),
      cmd: ['/bin/sleep', '30'],
    });
    expect(await isDirectSessionRunning(m, 'missing-cwd')).toBe(true);
    expect(pidExists(missingDirRec.pid)).toBe(true);
    await stopDirectSupervisor(m, 'missing-cwd');

    // 3. If observeProcessInstance returns unavailable for a live child, the child is terminated (no orphan).
    let spawnedPid = 0;
    await expect(
      startDirectSupervisor(m, {
        name: 'unobserved-child',
        dir: root,
        sessionId: crypto.randomUUID(),
        cmd: ['/bin/sleep', '30'],
        observe: async (pid) => {
          spawnedPid = pid;
          return { state: 'unavailable', cause: 'test-unavailable' };
        },
      }),
    ).rejects.toThrow(/could not observe ProcessInstance/);
    expect(spawnedPid).toBeGreaterThan(0);
    const waitDead = Date.now() + 10_000;
    while (pidExists(spawnedPid) && Date.now() < waitDead) {
      await Bun.sleep(20);
    }
    expect(pidExists(spawnedPid)).toBe(false);
  } finally {
    await stopDirectSupervisor(m, 'missing-cwd').catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('wakeSession fast-fails with WAKE_FAILED when a direct native supervisor exits early without touching tmux', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-wake-fail-'));
  const tmux = makeFailingTmuxBin(root);
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir: join(root, 'state'),
    tmuxBin: tmux.bin,
    tmuxSocket: `sock-${crypto.randomUUID()}`,
    antigravityBin: '/nonexistent/agy',
  });
  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const prevConfig = process.env.STITCHMUX_CONFIG;
  process.env.STITCHMUX_CONFIG = configPath;

  const regGen = crypto.randomUUID();
  const s = makeSession({
    name: 'direct-wake-fastfail',
    uuid: crypto.randomUUID(),
    agent: 'antigravity',
    runtime: 'native',
    dir: root,
    registrationGeneration: regGen,
    nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1.0.0' },
  });
  await appendSession(m, s);
  const peer = managedPeer(m.rcPrefix, s);
  const nowIso = new Date().toISOString();
  await writeSleep(m, s, {
    target: peer,
    operationId: crypto.randomUUID(),
    registrationGeneration: regGen,
    phase: 'sleeping',
    proof: {
      target: peer,
      registrationGeneration: regGen,
      revision: 'e'.repeat(64),
      generation: null,
      observedAt: nowIso,
      eligible: true,
      reason: null,
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      processes: [],
    },
    updatedAt: nowIso,
  });

  const startedAt = performance.now();
  try {
    // Pre-start a short-lived direct supervisor that exits cleanly without writing a LifecycleBlock
    // so wakeSession exercises the `directTracked` -> `isDirectSessionRunning` -> `WAKE_FAILED` path
    // without ever touching the failing tmuxBin.
    await startDirectSupervisor(m, {
      name: s.name,
      dir: root,
      sessionId: s.uuid,
      cmd: ['/bin/sh', '-c', 'sleep 0.35'],
    });
    await expect(
      wakeSession(
        m,
        {
          target: peer,
          registrationGeneration: regGen,
          operationId: crypto.randomUUID(),
        },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toMatchObject({
      code: 'WAKE_FAILED',
      message: `Session '${s.name}' exited before becoming ready`,
    });
    expect(existsSync(tmux.callsFile)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(7_500);
    expect(readSleep(m, s)?.phase).toBe('sleeping');
  } finally {
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    await stopSessionHost(m, s.name).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI commands (inbox, logs, attach, window) support live and sleeping direct native sessions truthfully', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-direct-cli-'));
  const tmuxBin = makeNoServerTmuxBin(root);
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir: join(root, 'state'),
    tmuxBin,
    tmuxSocket: `sock-${crypto.randomUUID()}`,
  });
  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const prevConfig = process.env.STITCHMUX_CONFIG;
  const prevState = process.env.STITCHMUX_STATE_DIR;
  process.env.STITCHMUX_CONFIG = configPath;
  process.env.STITCHMUX_STATE_DIR = m.stateDir;

  const liveSession = makeSession({
    name: 'direct-cli-live',
    uuid: crypto.randomUUID(),
    agent: 'claude',
    runtime: 'native',
    dir: root,
    chatEnabled: true,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: '1.0.0' },
  });
  const sleepingSession = makeSession({
    name: 'direct-cli-sleep',
    uuid: crypto.randomUUID(),
    agent: 'antigravity',
    runtime: 'native',
    dir: root,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1.0.0' },
  });
  await appendSession(m, liveSession);
  await appendSession(m, sleepingSession);
  await seedNativeSelection(m, liveSession, {
    runtime: 'claude',
    model: { provider: 'claude', model: 'sonnet' },
  });
  const sleepingPeer = managedPeer(m.rcPrefix, sleepingSession);
  const nowIso = new Date().toISOString();
  await writeSleep(m, sleepingSession, {
    target: sleepingPeer,
    operationId: crypto.randomUUID(),
    registrationGeneration: sleepingSession.registrationGeneration ?? '',
    phase: 'sleeping',
    proof: {
      target: sleepingPeer,
      registrationGeneration: sleepingSession.registrationGeneration ?? '',
      revision: 'a'.repeat(64),
      generation: null,
      observedAt: nowIso,
      eligible: true,
      reason: null,
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      processes: [],
    },
    updatedAt: nowIso,
  });
  appendMessage(
    m,
    buildEnvelope(
      cliPrincipal(m.rcPrefix),
      managedPeer(m.rcPrefix, liveSession),
      'hello direct',
    ),
  );

  const out: string[] = [];
  const err: string[] = [];
  const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  });
  const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    err.push(a.map(String).join(' '));
  });
  const writeSpy = spyOn(process.stdout, 'write').mockImplementation(
    (chunk: string | Uint8Array) => {
      out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
  );

  try {
    await startDirectSupervisor(m, {
      name: liveSession.name,
      dir: root,
      sessionId: liveSession.uuid,
      cmd: ['/bin/sleep', '30'],
    });

    // 1. cmdInbox sees live direct native session as running + chatDeliverable (deferred at turn boundary, not stopped).
    out.length = 0;
    expect(await cmdInbox([liveSession.name, '--peek'])).toBe(0);
    const inboxText = out.join('\n');
    expect(inboxText).toContain('hello direct');
    expect(inboxText).toContain('deferred — delivered at the recipient');
    expect(inboxText).not.toContain('recipient is not running');
    expect(inboxText).not.toContain('agent-unsupported');

    // 2. cmdLogs --json reports running: true for live direct session; text reports headless cleanly.
    out.length = 0;
    expect(await cmdLogs([liveSession.name, '--json'])).toBe(0);
    const logsJson = JSON.parse(out.join(''));
    expect(logsJson.running).toBe(true);
    expect(logsJson.text).toBe('');

    out.length = 0;
    expect(await cmdLogs([liveSession.name])).toBe(0);
    expect(out.join('')).toContain('running headless under DirectSessionHost');

    // 3. cmdAttach refuses non-TTY attach to a sleeping headless native session BEFORE waking (stays sleeping!),
    //    and routes interactive TTY attach cleanly to runNativeClient with --no-wake / --verbose flags.
    err.length = 0;
    expect(await cmdAttach([sleepingSession.name], { isTTY: () => false })).toBe(1);
    expect(err.join('\n')).toContain('TTY');
    expect(readSleep(m, sleepingSession)?.phase).toBe('sleeping');
    let launched: {
      isRemote?: boolean;
      autoWake?: boolean;
      detail?: string;
      target: { session: string; agent: string };
    } | null = null;
    expect(
      await cmdAttach([sleepingSession.name, '--no-wake', '--verbose'], {
        isTTY: () => true,
        runNative: async (opts) => {
          launched = opts;
          return 0;
        },
      }),
    ).toBe(0);
    expect(launched).toMatchObject({
      isRemote: false,
      autoWake: false,
      detail: 'verbose',
      target: { session: sleepingSession.name, agent: 'antigravity' },
    });
    expect(await cmdAttach([sleepingSession.name, '--verbose', '--compact'])).toBe(1);
    expect(await tmuxAttachRefusal(m, liveSession)).toContain('DirectSessionHost');

    // 4. cmdWindow reports truthful headless error instead of lying "is not running".
    err.length = 0;
    expect(await cmdWindow([liveSession.name])).toBe(1);
    expect(err.join('\n')).toContain('DirectSessionHost');
    expect(err.join('\n')).not.toContain('is not running');
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    writeSpy.mockRestore();
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    if (prevState === undefined) delete process.env.STITCHMUX_STATE_DIR;
    else process.env.STITCHMUX_STATE_DIR = prevState;
    await stopDirectSupervisor(m, liveSession.name).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
