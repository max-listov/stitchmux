import { expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeClaudeCatalog } from '../src/agent/claude/native/catalog.ts';
import { composeSnapshot } from '../src/agent/claude/native/snapshot.ts';
import { initialTurn } from '../src/agent/claude/native/turn.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import { forkControlSession } from '../src/control/fork.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import { probeHostProcessSandbox } from '../src/runtime/processSandbox.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { createManagedSession } from '../src/session/create.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { makeMachine, makeSession } from './helpers.ts';

function makeCountingSandboxBin(
  dir: string,
  mode: 'fail' | 'pass',
): {
  bin: string;
  countFile: string;
  readCount: () => number;
} {
  const countFile = join(dir, `probe-count-${mode}-${crypto.randomUUID()}.log`);
  const bin = join(dir, `sandbox-probe-${mode}-${crypto.randomUUID()}.sh`);
  const realBin =
    process.platform === 'darwin'
      ? '/usr/bin/sandbox-exec'
      : (Bun.which('bwrap') ?? '/usr/bin/bwrap');
  const script =
    mode === 'fail'
      ? `#!/bin/sh\necho 1 >> ${JSON.stringify(countFile)}\nexit 1\n`
      : `#!/bin/sh\necho 1 >> ${JSON.stringify(countFile)}\nexec ${JSON.stringify(realBin)} "$@"\n`;
  writeFileSync(bin, script, 'utf8');
  chmodSync(bin, 0o755);
  return {
    bin,
    countFile,
    readCount: () => {
      try {
        return readFileSync(countFile, 'utf8')
          .split('\n')
          .filter((line) => line.trim() !== '').length;
      } catch {
        return 0;
      }
    },
  };
}

function sandboxOverrides(bin: string): { bwrapBin: string; sandboxExecBin: string } {
  return { bwrapBin: bin, sandboxExecBin: bin };
}

test('delegated Antigravity and sandboxed create/fork probe the host OS sandbox at most once', async () => {
  const f = antigravityFixture();
  const extraDir = mkdtempSync(join(tmpdir(), 'stitchmux-sandbox-probe-'));
  const workspace = realpathSync(f.workspace);
  const ownerPrincipal = cliPrincipal('host-a');
  const parentSession = makeSession({
    name: 'parent-session',
    agent: 'codex',
    runtime: 'app-server',
    dir: workspace,
    registrationGeneration: crypto.randomUUID(),
  });
  const baseM = makeMachine({
    rcPrefix: 'host-a',
    stateDir: f.stateDir,
    antigravityBin: f.binPath,
    antigravityDataDir: f.dataDir,
    delegationAuthorities: [
      {
        parent: {
          target: {
            kind: 'managed',
            source: 'stitchmux',
            agent: 'codex',
            machine: 'host-a',
            session: 'parent-session',
            threadId: parentSession.uuid,
          },
          registrationGeneration: parentSession.registrationGeneration ?? '',
        },
        policy: {
          workspace,
          access: 'read-only',
          readScope: 'host',
          network: false,
        },
      },
    ],
  });
  await appendSession(baseM, parentSession);
  const parentRef = {
    target: managedPeer(baseM.rcPrefix, parentSession),
    registrationGeneration: parentSession.registrationGeneration ?? '',
  };

  try {
    // 1. Unavailable sandbox on delegated Antigravity: single probe, SANDBOX_UNAVAILABLE (409).
    const failProbe = makeCountingSandboxBin(extraDir, 'fail');
    await expect(
      createControlSession(
        { ...baseM, ...sandboxOverrides(failProbe.bin) },
        {
          requestId: crypto.randomUUID(),
          name: 'agy-unavail',
          workspace,
          runtime: 'antigravity',
          initialization: 'no-inference',
          modelSelection: { provider: 'antigravity', model: 'gemini-4-neon' },
          delegation: {
            parent: parentRef,
            policy: {
              workspace,
              access: 'read-only',
              readScope: 'host',
              network: false,
            },
          },
        },
        AbortSignal.timeout(15_000),
        undefined,
        undefined,
        undefined,
        ownerPrincipal,
      ),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE', status: 409 });
    expect(failProbe.readCount()).toBe(1);

    // 2. Non-delegated Antigravity with no-inference and unavailable sandbox: preserves
    // NO_INFERENCE_CREATE_UNSUPPORTED precedence and still probes only once.
    const nonDelegatedFail = makeCountingSandboxBin(extraDir, 'fail');
    await expect(
      createControlSession(
        { ...baseM, ...sandboxOverrides(nonDelegatedFail.bin) },
        {
          requestId: crypto.randomUUID(),
          name: 'agy-no-inf-unavail',
          workspace,
          runtime: 'antigravity',
          initialization: 'no-inference',
          modelSelection: { provider: 'antigravity', model: 'gemini-4-neon' },
        },
        AbortSignal.timeout(15_000),
        undefined,
        undefined,
        undefined,
        ownerPrincipal,
      ),
    ).rejects.toMatchObject({ code: 'NO_INFERENCE_CREATE_UNSUPPORTED' });
    expect(nonDelegatedFail.readCount()).toBe(1);

    // 3. Direct createManagedSession (without createControlSession) on unavailable sandbox: single probe.
    const directFail = makeCountingSandboxBin(extraDir, 'fail');
    await expect(
      createManagedSession(
        { ...baseM, ...sandboxOverrides(directFail.bin) },
        {
          name: 'direct-sandbox-fail',
          dir: workspace,
          agent: 'antigravity',
          runtime: 'native',
          flags: [],
          router: false,
          sandbox: 'workspace-readonly',
        },
      ),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE', status: 409 });
    expect(directFail.readCount()).toBe(1);

    // 3b. PRECONDITION_FAILED for interactive TUI under a sandbox recipe must fail BEFORE probing.
    const tuiZeroProbe = makeCountingSandboxBin(extraDir, 'fail');
    await expect(
      createControlSession(
        {
          ...baseM,
          ...sandboxOverrides(tuiZeroProbe.bin),
          launchRecipes: {
            'strict-space': {
              revision: 'r1',
              flags: [],
              environment: [],
              capabilities: [],
              sandbox: 'workspace-strict',
            },
          },
        },
        {
          requestId: crypto.randomUUID(),
          name: 'claude-tui-sandbox-refused',
          workspace,
          runtime: 'claude',
          mode: 'tui',
          launchRecipe: { id: 'strict-space', revision: 'r1' },
        },
        AbortSignal.timeout(15_000),
        undefined,
        undefined,
        undefined,
        ownerPrincipal,
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(tuiZeroProbe.readCount()).toBe(0);

    // 4. Available sandbox on delegated Antigravity with mocked create: single probe across
    // preflightCreateInference + resolveCreateExecutionPolicy.
    const hostSandbox = await probeHostProcessSandbox();
    if (!hostSandbox.available) {
      throw new Error(
        `Expected OS process sandbox on this host, got: ${hostSandbox.reason}`,
      );
    }
    const passProbeMocked = makeCountingSandboxBin(extraDir, 'pass');
    const receipt = await createControlSession(
      { ...baseM, ...sandboxOverrides(passProbeMocked.bin) },
      {
        requestId: crypto.randomUUID(),
        name: 'agy-mocked-pass',
        workspace,
        runtime: 'antigravity',
        initialization: 'no-inference',
        modelSelection: { provider: 'antigravity', model: 'gemini-4-neon' },
        delegation: {
          parent: parentRef,
          policy: {
            workspace,
            access: 'read-only',
            readScope: 'host',
            network: false,
          },
        },
      },
      AbortSignal.timeout(15_000),
      async (machine, input) => {
        const s = makeSession({
          name: input.name,
          dir: input.dir,
          agent: 'antigravity',
          runtime: 'native',
          uuid: input.registrationGeneration ?? crypto.randomUUID(),
          registrationGeneration: input.registrationGeneration ?? crypto.randomUUID(),
          delegation: input.delegation,
          initialization: input.initialization,
          modelSelection: input.modelSelection,
          sandbox: input.sandbox,
          nativeSession: {
            runtime: 'antigravity',
            id: crypto.randomUUID(),
            version: '1.0.0',
          },
        });
        await appendSession(machine, s);
        return s;
      },
      undefined,
      undefined,
      ownerPrincipal,
    );
    expect(receipt.sandbox).toBe('workspace-readonly');
    expect(passProbeMocked.readCount()).toBe(1);

    // 5. Real createManagedSession through createControlSession (failing right after sandbox
    // preflight on duplicate session name): still probes only once across all 3 stages.
    const passProbeReal = makeCountingSandboxBin(extraDir, 'pass');
    await expect(
      createControlSession(
        {
          ...baseM,
          ...sandboxOverrides(passProbeReal.bin),
        },
        {
          requestId: crypto.randomUUID(),
          name: parentSession.name,
          workspace,
          runtime: 'antigravity',
          initialization: 'no-inference',
          modelSelection: { provider: 'antigravity', model: 'gemini-4-neon' },
          delegation: {
            parent: parentRef,
            policy: {
              workspace,
              access: 'read-only',
              readScope: 'host',
              network: false,
            },
          },
        },
        AbortSignal.timeout(15_000),
        createManagedSession,
        undefined,
        undefined,
        ownerPrincipal,
      ),
    ).rejects.toMatchObject({ code: 'CREATE_FAILED' });
    expect(passProbeReal.readCount()).toBe(1);

    // 6. forkControlSession on a sandboxed Claude native session: single probe across
    // resolveCreateExecutionPolicy -> createNativeBootstrap (fails right after sandbox preflight
    // in nativeDriver.preflight because claudeNativeSdk is unset).
    const forkProbe = makeCountingSandboxBin(extraDir, 'pass');
    const forkSourceDir = realpathSync(
      mkdirSync(join(extraDir, 'fork-ws'), { recursive: true }) ??
        join(extraDir, 'fork-ws'),
    );
    const sourceGen = crypto.randomUUID();
    const sourceStatusGen = crypto.randomUUID();
    const sourceSession = makeSession({
      name: 'claude-sandbox-src',
      agent: 'claude',
      runtime: 'native',
      dir: forkSourceDir,
      uuid: crypto.randomUUID(),
      registrationGeneration: sourceGen,
      sandbox: 'workspace-readonly',
      modelSelection: { provider: 'claude', model: 'sonnet' },
      nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: '1.0.0' },
    });
    const forkM = {
      ...baseM,
      ...sandboxOverrides(forkProbe.bin),
      claudeBin: '/bin/sh',
      claudeNativeRuntime: true,
    };
    await appendSession(forkM, sourceSession);
    await writeClaudeCatalog(forkM, sourceSession, [
      {
        provider: 'claude',
        id: 'sonnet',
        model: 'sonnet',
        displayName: 'Sonnet',
        description: '',
        hidden: false,
        isDefault: true,
        inputModalities: ['text', 'image'],
        serviceTiers: [],
        supportedReasoningEfforts: [],
      },
    ]);
    const now = Date.now();
    await new ManagedRuntimeStatusWriter(forkM, sourceSession).write({
      ...composeSnapshot({
        identity: {
          machine: forkM.rcPrefix,
          session: sourceSession.name,
          threadId: sourceSession.uuid,
          generation: sourceStatusGen,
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
        selection: {
          model: { provider: 'claude', model: 'sonnet' },
          options: {
            runtime: 'claude',
            model: { provider: 'claude', model: 'sonnet' },
          },
          source: 'admission',
          turnId: null,
        },
        permissionMode: undefined,
        contextUsage: undefined,
        planLimits: undefined,
        account: undefined,
        spend: undefined,
        fileCheckpoints: false,
        mcpServers: undefined,
        now,
      }),
      nativeSession: sourceSession.nativeSession,
      registrationGeneration: sourceGen,
    });
    await expect(
      forkControlSession(
        forkM,
        {
          requestId: crypto.randomUUID(),
          name: parentSession.name,
          target: managedPeer(forkM.rcPrefix, sourceSession),
          registrationGeneration: sourceGen,
          generation: sourceStatusGen,
        },
        AbortSignal.timeout(15_000),
        ownerPrincipal,
      ),
    ).rejects.toMatchObject({ code: 'FORK_PENDING' });
    expect(forkProbe.readCount()).toBe(1);
  } finally {
    rmSync(extraDir, { recursive: true, force: true });
    rmSync(f.dir, { recursive: true, force: true });
  }
});
