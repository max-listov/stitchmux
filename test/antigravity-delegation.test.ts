import { expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { setControlPermissionMode } from '../src/control/command.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import { readControlNative, respondControlNative } from '../src/control/nativeFeed.ts';
import { openApplicationAuthority } from '../src/delegation/application.ts';
import { readDelegationEvidence } from '../src/delegation/evidence.ts';
import { stopDelegationRequest } from '../src/delegation/stopRecord.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { readRuntimeCatalog } from '../src/runtime/catalog.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { writeRuntimeInterrupt } from '../src/runtime/interrupt.ts';
import { probeHostProcessSandbox } from '../src/runtime/processSandbox.ts';
import { readRuntimeMode, writeRuntimeMode } from '../src/runtime/sessionMode.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

test('readRuntimeCatalog publishes Antigravity delegation and noInference only when OS sandbox is available', async () => {
  const verdict = await probeHostProcessSandbox();
  if (!verdict.available) {
    throw new Error(`Expected OS process sandbox on this host, got: ${verdict.reason}`);
  }
  const f = antigravityFixture();
  try {
    const availableCatalog = await readRuntimeCatalog(f.m);
    const agyAvailable = availableCatalog.runtimes.find(
      (row) => row.runtime === 'antigravity' && row.mode === 'native',
    );
    expect(agyAvailable?.availability).toBe('configured');
    expect(agyAvailable?.capabilities.delegation).toBe(true);
    expect(agyAvailable?.capabilities.creation).toEqual({
      noInference: true,
      inference: 'deferred',
      reason: 'delegated-input-only',
      requirements: ['delegation', 'explicit-model'],
    });

    const unavailableCatalog = await readRuntimeCatalog({
      ...f.m,
      bwrapBin: '/nonexistent/bwrap',
      sandboxExecBin: '/nonexistent/sandbox-exec',
    });
    const agyUnavailable = unavailableCatalog.runtimes.find(
      (row) => row.runtime === 'antigravity' && row.mode === 'native',
    );
    expect(agyUnavailable?.capabilities.delegation).toBe(false);
    expect(agyUnavailable?.capabilities.creation.noInference).toBe(false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('delegated Antigravity session creates without inference, blocks workspace writes in OS sandbox, interrupts, and refuses escalation', async () => {
  const verdict = await probeHostProcessSandbox();
  if (!verdict.available) {
    throw new Error(`Expected OS process sandbox on this host, got: ${verdict.reason}`);
  }
  const f = antigravityFixture();
  const workspace = realpathSync(f.workspace);
  const capturedArgsFile = join(f.dataDir, 'captured-argv.json');
  const escapedFile = join(workspace, 'escaped.txt');

  // Extend fake ACP binary to record its argv inside its writable dataDir, attempt a real
  // workspace write on TRY_WRITE_WORKSPACE, and send an ACP `session/request_permission` on ASK_PERMISSION.
  const original = readFileSync(f.binPath, 'utf8');
  const patched = original
    .replace(
      `appendFileSync(join(import.meta.dir, '..', 'acp-spawns.log'), process.argv.slice(2).join(' ') + '\\n');`,
      `appendFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    )
    .replace(
      `    if (text.includes('HOLD_FOR_CANCEL')) {`,
      `    if (text.includes('TRY_WRITE_WORKSPACE')) {
      let writeVerdict = 'WROTE_UNEXPECTEDLY';
      try {
        appendFileSync(${JSON.stringify(escapedFile)}, 'escaped-write');
      } catch (err) {
        writeVerdict = 'BLOCKED:' + (err.code || err.message);
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: writeVerdict } },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('ASK_PERMISSION')) {
      const permId = 9001;
      const permResult = await new Promise((resolve) => {
        pendingHost.set(permId, resolve);
        send({
          jsonrpc: '2.0',
          id: permId,
          method: 'session/request_permission',
          params: {
            sessionId: state.sessionId,
            toolCall: { toolCallId: 'esc-1', title: 'Write file', kind: 'edit' },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
      });
      const outcome =
        permResult?.outcome?.outcome === 'selected'
          ? permResult.outcome.optionId
          : permResult?.outcome?.outcome;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'PERM:' + outcome },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
    );
  // A replace whose anchor no longer matches is silent: the fake would run unpatched.
  expect(patched).toContain(JSON.stringify(capturedArgsFile));
  expect(patched).toContain('TRY_WRITE_WORKSPACE');
  writeFileSync(f.binPath, patched, 'utf8');
  chmodSync(f.binPath, 0o755);

  const binding = {
    applicationId: 'host-app',
    channelId: 'managed-child',
    actor: 'agent' as const,
    revision: 'r1',
  };
  const m = {
    ...f.m,
    antigravityMcpServers: [
      { name: 'host-mcp', command: '/bin/echo', args: ['hi'], env: [] },
    ],
    messageApplications: {
      'host-app': {
        revision: 'r1',
        callers: [f.m.rcPrefix],
        channels: ['managed-child'],
        actors: ['agent' as const],
        ownerNotifications: false,
      },
    },
    applicationDelegationAuthorities: [
      {
        binding,
        policy: {
          workspace,
          access: 'workspace-write' as const,
          readScope: 'host' as const,
          network: false as const,
        },
        leaseMs: 30_000,
        lifetimeMs: 300_000,
      },
    ],
  };
  const ownerPrincipal = {
    kind: 'service' as const,
    source: 'stitchmux' as const,
    machine: m.rcPrefix,
    transport: 'local' as const,
  };
  const authority = await openApplicationAuthority(m, ownerPrincipal, {
    operationId: crypto.randomUUID(),
    binding,
    conversationId: 'conv-1',
    runId: 'run-1',
    sourceMessageRef: 'msg-1',
    authorizationQuote: 'Run a read-only Antigravity child',
  });

  const parentRef = authority.parent;

  const owners: AntigravityOwner[] = [];
  try {
    // Negative control 1: workspace-write delegation is refused for Antigravity.
    await expect(
      createControlSession(
        m,
        {
          requestId: crypto.randomUUID(),
          name: 'agy-bad-write',
          workspace,
          runtime: 'antigravity',
          initialization: 'no-inference',
          modelSelection: { provider: 'antigravity', model: 'gemini-4-neon' },
          delegation: {
            parent: parentRef,
            policy: {
              workspace,
              access: 'workspace-write',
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
    ).rejects.toMatchObject({ code: 'DELEGATION_REFUSED' });

    // Negative control 2: unavailable OS sandbox fails closed with SANDBOX_UNAVAILABLE.
    await expect(
      createControlSession(
        {
          ...m,
          bwrapBin: '/nonexistent/bwrap',
          sandboxExecBin: '/nonexistent/sandbox-exec',
        },
        {
          requestId: crypto.randomUUID(),
          name: 'agy-no-sandbox',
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

    // Positive create without inference: start AntigravityOwner directly inside create hook.
    const errors: unknown[] = [];
    const receipt = await createControlSession(
      m,
      {
        requestId: crypto.randomUUID(),
        name: 'agy-child',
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
        const provisional = {
          ...f.session,
          name: input.name,
          dir: input.dir,
          uuid: input.registrationGeneration ?? crypto.randomUUID(),
          registrationGeneration: input.registrationGeneration ?? crypto.randomUUID(),
          modelSelection: input.modelSelection,
          initialization: input.initialization,
          delegation: input.delegation,
          sandbox: input.sandbox,
          resourceLimits: input.resourceLimits,
        };
        const createdOwner = new AntigravityOwner(machine, provisional, async (err) => {
          errors.push(err);
        });
        owners.push(createdOwner);
        await createdOwner.open();
        const admitted = createdOwner.identity;
        await appendSession(machine, admitted);
        return admitted;
      },
      undefined,
      undefined,
      ownerPrincipal,
    );

    const owner = owners[0];
    if (!owner) throw new Error('expected AntigravityOwner to be created');

    expect(receipt.driverCapabilities).toMatchObject({
      delegation: true,
      approval: false,
      permissionModes: false,
      input: false,
      turnSteering: false,
      creation: { noInference: true },
    });
    expect(receipt.delegation?.state).toBe('applied');
    expect(receipt.sandbox).toBe('workspace-readonly');
    const admitted = owner.identity;
    expect(admitted.sandbox).toBe('workspace-readonly');
    expect(readDelegationEvidence(m, admitted)?.state).toBe('applied');
    const admittedGen = admitted.registrationGeneration;
    if (!admittedGen) throw new Error('expected registrationGeneration');
    const initialSnap = readManagedRuntimeStatus(m, admitted).snapshot;
    if (!initialSnap) throw new Error('expected live runtime snapshot');

    // Verify native.respond fails fast with DELEGATION_REFUSED.
    await expect(
      respondControlNative(
        m,
        {
          target: managedPeer(m.rcPrefix, admitted),
          operationId: crypto.randomUUID(),
          generation: initialSnap.generation,
          requestId: 'req-1',
          kind: 'approval',
          decision: 'accept',
          answers: null,
        },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toMatchObject({ code: 'DELEGATION_REFUSED' });

    // Verify `--include-default-customizations=false` was passed to `agy acp`.
    const argvLines = readFileSync(capturedArgsFile, 'utf8').trim().split('\n');
    const argv = z.array(z.string()).parse(JSON.parse(argvLines.at(-1) ?? '[]'));
    expect(argv).toContain('--include-default-customizations=false');

    // Negative control 3: permission.mode escalation is refused at the control API.
    await expect(
      setControlPermissionMode(
        m,
        {
          target: managedPeer(m.rcPrefix, admitted),
          mode: 'bypassPermissions',
          operationId: crypto.randomUUID(),
        },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toMatchObject({ code: 'DELEGATION_REFUSED' });

    // Negative control 4: even a direct mailbox permission-mode write is refused by the owner.
    await writeRuntimeMode(m, admitted, {
      operationId: crypto.randomUUID(),
      generation: admittedGen,
      mode: 'bypassPermissions',
      phase: 'queued',
      reason: null,
    });
    await owner.tick();
    expect(readRuntimeMode(m, admitted)?.phase).toBe('failed');

    // Helper to wait for a turn to settle.
    const runTurn = async (text: string) => {
      const turnId = crypto.randomUUID();
      await writeRuntimeInput(m, admitted, {
        messageId: turnId,
        nativeId: turnId,
        text,
        phase: 'queued',
      });
      await owner.tick();
      for (let i = 0; i < 400; i++) {
        const snap = readManagedRuntimeStatus(m, admitted).snapshot;
        if (
          snap?.turn?.id === turnId &&
          snap.turn.status !== 'inProgress' &&
          snap.state === 'idle'
        ) {
          return { turnId, snap };
        }
        await Bun.sleep(25);
      }
      throw new Error(`Turn '${text}' did not settle`);
    };

    // Real OS sandbox negative control: attempting to write inside workspace MUST fail!
    const writeAttempt = await runTurn('TRY_WRITE_WORKSPACE');
    expect(writeAttempt.snap.turn?.status).toBe('completed');
    const afterWrite = readControlNative(m, managedPeer(m.rcPrefix, admitted), null);
    const writeText = afterWrite.baseline
      .filter((r) => r.turnId === writeAttempt.turnId && r.kind === 'assistant')
      .map((r) => r.text ?? '')
      .join('');
    expect(writeText).toMatch(/^BLOCKED:(EPERM|EROFS|EACCES)/);
    expect(existsSync(escapedFile)).toBe(false);

    // Negative control 5: ACP permission request is auto-denied with zero approval escalation.
    const permAttempt = await runTurn('ASK_PERMISSION');
    expect(permAttempt.snap.turn?.status).toBe('completed');
    expect(permAttempt.snap.pendingRequests).toEqual([]);
    const afterPerm = readControlNative(m, managedPeer(m.rcPrefix, admitted), null);
    const permText = afterPerm.baseline
      .filter((r) => r.turnId === permAttempt.turnId && r.kind === 'assistant')
      .map((r) => r.text ?? '')
      .join('');
    expect(permText).toMatch(/^PERM:(reject_once|cancelled)$/);

    // Positive control: interrupt active turn cleanly.
    const cancelTurnId = crypto.randomUUID();
    await writeRuntimeInput(m, admitted, {
      messageId: cancelTurnId,
      nativeId: cancelTurnId,
      text: 'HOLD_FOR_CANCEL',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(m, admitted).snapshot;
      if (snap?.turn?.id === cancelTurnId && snap.state === 'working') break;
      await Bun.sleep(25);
    }
    const snapBeforeCancel = readManagedRuntimeStatus(m, admitted).snapshot;
    if (!snapBeforeCancel) throw new Error('expected live snapshot before cancel');
    await writeRuntimeInterrupt(m, admitted, {
      generation: snapBeforeCancel.generation,
      turnId: cancelTurnId,
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(m, admitted).snapshot;
      if (snap?.turn?.id === cancelTurnId && snap.turn.status !== 'inProgress') break;
      await Bun.sleep(25);
    }
    expect(readManagedRuntimeStatus(m, admitted).snapshot?.turn?.status).toBe(
      'interrupted',
    );

    // Negative control 6: delegation stop blocks new turns from being dispatched.
    const delegationReqId = admitted.delegation?.requestId;
    if (!delegationReqId) throw new Error('expected delegation requestId');
    stopDelegationRequest(m, delegationReqId, crypto.randomUUID(), 'cancelled');
    const blockedTurnId = crypto.randomUUID();
    await writeRuntimeInput(m, admitted, {
      messageId: blockedTurnId,
      nativeId: blockedTurnId,
      text: 'MUST_NOT_RUN',
      phase: 'queued',
    });
    await owner.tick();
    expect(readManagedRuntimeStatus(m, admitted).snapshot?.turn?.id).not.toBe(
      blockedTurnId,
    );
    expect(errors).toEqual([]);

    // Non-delegated sandboxed Antigravity create receipt matches runtimeCapabilities(session)
    // (parity with session.get / native_items: sandbox alone does not flip delegation or creation).
    const sandboxedM = {
      ...m,
      launchRecipes: {
        'agy-sandbox': {
          revision: '1',
          flags: [],
          environment: [],
          sandbox: 'workspace-readonly' as const,
          capabilities: [],
        },
      },
    };
    const sandboxedReceipt = await createControlSession(
      sandboxedM,
      {
        requestId: crypto.randomUUID(),
        name: 'agy-sandboxed-non-delegated',
        workspace,
        runtime: 'antigravity',
        launchRecipe: { id: 'agy-sandbox', revision: '1' },
      },
      AbortSignal.timeout(15_000),
      async (machine, input) => {
        const nativeSessionId = crypto.randomUUID();
        const s = {
          ...f.session,
          name: input.name,
          dir: input.dir,
          uuid: input.registrationGeneration ?? crypto.randomUUID(),
          registrationGeneration: input.registrationGeneration ?? crypto.randomUUID(),
          nativeSession: {
            runtime: 'antigravity' as const,
            id: nativeSessionId,
            version: '1.5.14',
          },
          launchRecipe: input.launchRecipe,
          sandbox: input.sandbox,
        };
        await appendSession(machine, s);
        return s;
      },
    );
    expect(sandboxedReceipt.sandbox).toBe('workspace-readonly');
    expect(sandboxedReceipt.driverCapabilities).toEqual(
      runtimeCapabilities({ agent: 'antigravity', runtime: 'native' }),
    );
  } finally {
    for (const item of owners) await item.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});
