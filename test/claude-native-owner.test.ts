import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { adoptNativeFork } from '../src/agent/claude/native/fork.ts';
import { ClaudeNativeOwner } from '../src/agent/claude/native/owner.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { controlMcpServer, readControlMcpServers } from '../src/control/command.ts';
import { RuntimeInputSchema, writeRuntimeInput } from '../src/runtime/input.ts';
import { nativeResponseFingerprint, writeNativeCommand } from '../src/runtime/response.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { makeMachine, makeSession } from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  const globals = globalThis as Record<string, unknown>;
  delete globals.__lastPermissionDecision;
  delete globals.__openedModel;
  delete globals.__appliedFlagSettings;
  delete globals.__usageGate;
  delete globals.__mcpGate;
  delete globals.__usageCallCount;
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const FAKE_LIVE_SDK = `
export function query({ prompt, options }) {
  const queue = [];
  let wake = null;
  let closed = false;
  const push = (item) => {
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve({ value: item, done: false });
    } else {
      queue.push(item);
    }
  };
  const end = () => {
    closed = true;
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve({ value: undefined, done: true });
    }
  };
  (async () => {
    for await (const msg of prompt) {
      const text = typeof msg.message?.content === 'string'
        ? msg.message.content
        : msg.message?.content?.find((p) => p.type === 'text')?.text ?? '';
      if (text === 'ask-tool') {
        const decision = await options.canUseTool('Bash', { command: 'echo ok' }, {
          signal: new AbortController().signal,
          toolUseID: 'tu-1',
        });
        globalThis.__lastPermissionDecision = decision;
        push({
          type: 'stream_event',
          api_message_id: 'm1',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: decision.behavior } },
        });
      } else {
        push({
          type: 'stream_event',
          api_message_id: 'm1',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'reply:' + text } },
        });
      }
      push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0.01,
        modelUsage: {
          'claude-sonnet': {
            inputTokens: 12,
            outputTokens: 6,
            cacheReadInputTokens: 3,
            cacheCreationInputTokens: 2,
          },
        },
      });
    }
  })().catch(() => {});
  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (closed) return;
        const next = await new Promise((resolve) => { wake = resolve; });
        if (next.done) return;
        yield next.value;
      }
    },
    initializationResult: async () => ({ hooks_applied: true }),
    supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet', description: '' }],
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => [],
    getContextUsage: async () => ({
      totalTokens: 100,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 0.05,
    }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 25, resets_at: '2026-12-01T00:00:00.000Z' } },
    }),
    interrupt: async () => {},
    close: () => end(),
  };
}
`;

test('ClaudeNativeOwner runs turns, session-scoped approvals, usage and planLimits through stitchkit/agent-executor/claude-sdk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-owner-e2e-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);
  writeFileSync(join(sdkDir, 'sdk.mjs'), FAKE_LIVE_SDK);
  const generation = '55555555-5555-4555-8555-555555555555';
  const m = makeMachine({ stateDir: root, claudeNativeRuntime: true, claudeNativeSdk: sdkDir });
  const session = makeSession({
    name: 'agent-e2e',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: '0.3.332' },
  });

  const errors: unknown[] = [];
  const owner = new ClaudeNativeOwner(m, session, async (err) => {
    errors.push(err);
  });
  await owner.open();
  try {
    const initial = readManagedRuntimeStatus(m, session);
    expect(initial.status).toBe('live');
    if (initial.status !== 'live' || initial.snapshot === null)
      throw new Error('expected live snapshot');
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return snap.status === 'live' && snap.snapshot?.planLimits?.answer === 'known';
    }, 'background initial planLimits');
    const withLimits = readManagedRuntimeStatus(m, session);
    if (withLimits.status !== 'live' || withLimits.snapshot === null)
      throw new Error('expected live snapshot with planLimits');
    expect(withLimits.snapshot.planLimits?.answer).toBe('known');
    expect(withLimits.snapshot.planLimits?.windows[0]?.percent).toBe(25);

    // Run a turn that asks for Bash permission, answer acceptForSession, and verify SDK received session rule.
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '66666666-6666-4666-8666-666666666666',
        nativeId: 'turn-perm-1',
        text: 'ask-tool',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot !== null &&
        snap.snapshot.pendingRequests.length === 1
      );
    }, 'pending approval');

    const waiting = readManagedRuntimeStatus(m, session);
    if (waiting.status !== 'live' || waiting.snapshot === null) throw new Error('expected live');
    const pending = waiting.snapshot.pendingRequests[0];
    if (!pending) throw new Error('expected pending request');
    expect(waiting.snapshot.state).toBe('waiting-approval');
    expect(pending.reason).toContain('Bash: echo ok');

    await writeNativeCommand(m, session.name, {
      operationId: '77777777-7777-4777-8777-777777777777',
      generation,
      requestId: pending.requestId,
      fingerprint: nativeResponseFingerprint({
        generation,
        requestId: pending.requestId,
        kind: 'approval',
        decision: 'acceptForSession',
        answers: null,
      }),
      kind: 'approval',
      decision: 'acceptForSession',
      answers: null,
    });
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot !== null &&
        snap.snapshot.turn?.status === 'completed'
      );
    }, 'turn completion');

    const completed = readManagedRuntimeStatus(m, session);
    if (completed.status !== 'live' || completed.snapshot === null)
      throw new Error('expected live');
    expect(completed.snapshot.state).toBe('idle');
    expect(completed.snapshot.spend?.totalCostUsd).toBe(0.01);
    expect(completed.snapshot.nativeItems.some((item) => item.text === 'allow')).toBe(true);
    expect(
      (globalThis as { __lastPermissionDecision?: unknown }).__lastPermissionDecision,
    ).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
      ],
    });
    expect(errors).toEqual([]);
  } finally {
    await owner.close();
  }
});

test('ClaudeNativeOwner.open opens with stored selection.json model and applies its effort via applyFlagSettings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-owner-effort-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `
export function query({ options }) {
  globalThis.__openedModel = options?.model ?? null;
  globalThis.__appliedFlagSettings = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() {
      await hold;
    },
    initializationResult: async () => ({ hooks_applied: true }),
    supportedModels: async () => [
      { value: 'sonnet', displayName: 'Sonnet', description: '', supportedEffortLevels: ['low', 'high'] },
    ],
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => [],
    applyFlagSettings: async (settings) => {
      globalThis.__appliedFlagSettings.push(settings);
    },
    interrupt: async () => {},
    close: () => release?.(),
  };
}
`,
  );
  const generation = '66666666-6666-4666-8666-666666666666';
  const m = makeMachine({ stateDir: root, claudeNativeRuntime: true, claudeNativeSdk: sdkDir });
  const session = makeSession({
    name: 'agent-restart',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: 'claude-agent-sdk' },
    modelSelection: { provider: 'claude', model: 'retired-model', effort: 'low' },
  });
  await seedNativeSelection(m, session, {
    runtime: 'claude',
    model: { provider: 'claude', model: 'sonnet' },
    effort: 'high',
  });

  const errors: unknown[] = [];
  const owner = new ClaudeNativeOwner(m, session, async (error) => {
    errors.push(error);
  });
  try {
    await owner.open();
    expect((globalThis as { __openedModel?: unknown }).__openedModel).toBe('sonnet');
    expect((globalThis as { __appliedFlagSettings?: unknown[] }).__appliedFlagSettings).toEqual([
      { effortLevel: 'high' },
    ]);
    const live = readManagedRuntimeStatus(m, session);
    if (live.status !== 'live' || live.snapshot === null) throw new Error('expected live');
    expect(live.snapshot.nativeSelection).toEqual({
      model: { provider: 'claude', model: 'sonnet' },
      options: {
        runtime: 'claude',
        model: { provider: 'claude', model: 'sonnet' },
        effort: 'high',
      },
      source: 'admission',
      turnId: null,
    });
    expect(errors).toEqual([]);
  } finally {
    await owner.close();
  }
});

test('ClaudeNativeOwner.open does not block on slow refreshPlanLimits or refreshMcpServers and runs follow-up after turn completion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-nonblocking-init-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);

  let resolveUsage1!: (value: unknown) => void;
  let resolveUsage2!: (value: unknown) => void;
  let resolveMcp!: (value: unknown) => void;
  const usage1 = new Promise((resolve) => {
    resolveUsage1 = resolve;
  });
  const usage2 = new Promise((resolve) => {
    resolveUsage2 = resolve;
  });
  const mcpGate = new Promise((resolve) => {
    resolveMcp = resolve;
  });
  const globals = globalThis as Record<string, unknown>;
  globals.__usageGate = [usage1, usage2];
  globals.__mcpGate = mcpGate;
  globals.__usageCallCount = 0;

  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `
export function query({ prompt }) {
  const queue = [];
  let wake = null;
  let closed = false;
  const push = (item) => {
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve({ value: item, done: false });
    } else {
      queue.push(item);
    }
  };
  const end = () => {
    closed = true;
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve({ value: undefined, done: true });
    }
  };
  (async () => {
    for await (const _msg of prompt) {
      push({
        type: 'stream_event',
        api_message_id: 'm1',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      });
      push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0.005,
        modelUsage: { 'claude-sonnet': { inputTokens: 5, outputTokens: 2 } },
      });
    }
  })().catch(() => {});
  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) { yield queue.shift(); continue; }
        if (closed) return;
        const next = await new Promise((resolve) => { wake = resolve; });
        if (next.done) return;
        yield next.value;
      }
    },
    initializationResult: async () => ({ hooks_applied: true }),
    supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet', description: '' }],
    supportedCommands: async () => [{ name: 'compact', description: 'Compact' }],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => globalThis.__mcpGate,
    getContextUsage: async () => ({ totalTokens: 10, maxTokens: 200_000, rawMaxTokens: 200_000, percentage: 0.01 }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
      const idx = globalThis.__usageCallCount++;
      return globalThis.__usageGate[idx] ?? globalThis.__usageGate.at(-1);
    },
    interrupt: async () => {},
    close: () => end(),
  };
}
`,
  );

  const generation = '88888888-8888-4888-8888-888888888888';
  const m = makeMachine({ stateDir: root, claudeNativeRuntime: true, claudeNativeSdk: sdkDir });
  const session = makeSession({
    name: 'agent-fast-init',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: 'claude-agent-sdk' },
  });
  await writeSessionsUnlocked(m, [session]);

  const errors: unknown[] = [];
  const owner = new ClaudeNativeOwner(m, session, async (error) => {
    errors.push(error);
  });
  try {
    const openOutcome = await Promise.race([
      owner.open().then(() => 'opened' as const),
      Bun.sleep(1_500).then(() => 'blocked' as const),
    ]);
    expect(openOutcome).toBe('opened');

    // Immediately after open(): live status, account, commands are available even while planLimits & mcpServers are still pending.
    const live = readManagedRuntimeStatus(m, session);
    expect(live.status).toBe('live');
    if (live.status !== 'live' || live.snapshot === null) throw new Error('expected live snapshot');
    expect(live.snapshot.account?.label).toBe('u@example.com');
    expect(live.snapshot.planLimits).toBeUndefined();
    expect(live.snapshot.mcpServers).toBeUndefined();

    // mcp.list and mcp.control must report UNAVAILABLE (transient) before first MCP snapshot, never permanent UNSUPPORTED.
    const mcpBefore = (() => {
      try {
        readControlMcpServers(m, managedPeer(m.rcPrefix, session));
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect(mcpBefore).toMatchObject({ code: 'UNAVAILABLE' });
    const mcpControlBefore = await controlMcpServer(
      m,
      {
        target: managedPeer(m.rcPrefix, session),
        server: 'notes',
        action: 'reconnect',
        operationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      },
      AbortSignal.timeout(2_000),
    ).catch((error: unknown) => error);
    expect(mcpControlBefore).toMatchObject({ code: 'UNAVAILABLE' });

    // Completing a turn while startup usage read is still hanging publishes turn completion immediately.
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '99999999-9999-4999-8999-999999999999',
        nativeId: 'turn-fast-1',
        text: 'hello',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return snap.status === 'live' && snap.snapshot?.turn?.status === 'completed';
    }, 'non-blocking turn completion');

    // Resolve MCP + first usage read; follow-up post-turn usage read must automatically fire and update to 40%.
    resolveMcp([{ name: 'notes', status: 'connected', scope: 'user', tools: [{}] }]);
    resolveUsage1({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 15, resets_at: '2026-12-01T00:00:00.000Z' } },
    });
    await waitFor(() => (globals.__usageCallCount as number) >= 2, 'follow-up usage read');
    resolveUsage2({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 40, resets_at: '2026-12-01T00:00:00.000Z' } },
    });

    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot?.planLimits?.windows[0]?.percent === 40 &&
        snap.snapshot.mcpServers?.[0]?.name === 'notes'
      );
    }, 'background planLimits follow-up and mcpServers publication');

    expect(readControlMcpServers(m, managedPeer(m.rcPrefix, session)).data).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    resolveMcp([]);
    resolveUsage1({ subscription_type: 'max', rate_limits_available: false, rate_limits: {} });
    resolveUsage2({ subscription_type: 'max', rate_limits_available: false, rate_limits: {} });
    await owner.close();
  }
});

test('ClaudeNativeOwner.open cancels immediately on external AbortSignal without reporting spurious diagnostics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-open-abort-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);
  let enteredInit!: () => void;
  const initEntered = new Promise<void>((resolve) => {
    enteredInit = resolve;
  });
  (globalThis as Record<string, unknown>).__onInitEntered = enteredInit;
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `
export function query() {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() { await hold; },
    initializationResult: () => {
      globalThis.__onInitEntered?.();
      return new Promise(() => {});
    },
    supportedModels: async () => [],
    supportedCommands: async () => [],
    accountInfo: async () => ({}),
    mcpServerStatus: async () => [],
    interrupt: async () => {},
    close: () => release?.(),
  };
}
`,
  );
  const generation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const m = makeMachine({ stateDir: root, claudeNativeRuntime: true, claudeNativeSdk: sdkDir });
  const session = makeSession({
    name: 'agent-open-abort',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: 'claude-agent-sdk' },
  });
  const errors: unknown[] = [];
  const owner = new ClaudeNativeOwner(m, session, async (error) => {
    errors.push(error);
  });
  const controller = new AbortController();
  try {
    const openPromise = owner.open(controller.signal).catch((error: unknown) => error);
    await initEntered;
    controller.abort(new Error('sigterm-cancel'));
    const outcome = await Promise.race([openPromise, Bun.sleep(1_500).then(() => 'hung' as const)]);
    expect(outcome).not.toBe('hung');
    expect(outcome).toBeInstanceOf(Error);
    expect(readManagedRuntimeStatus(m, session).status).toBe('unavailable');
    expect(errors).toEqual([]);
  } finally {
    delete (globalThis as Record<string, unknown>).__onInitEntered;
    await owner.close();
  }
});

test('adoptNativeFork and AntigravityOwner.open honor external AbortSignal cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-open-signal-neighbors-'));
  roots.push(root);
  const m = makeMachine({ stateDir: root, claudeNativeRuntime: true });
  const generation = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  // 1. adoptNativeFork rejects immediately on pre-aborted signal without invoking forkSession.
  let forkCalled = false;
  const aborted = new AbortController();
  aborted.abort(new Error('fork-aborted'));
  await expect(
    adoptNativeFork(
      m,
      makeSession({
        name: 'agent-fork-abort',
        uuid: generation,
        dir: root,
        agent: 'claude',
        runtime: 'native',
        registrationGeneration: generation,
      }),
      {
        query: (() => {
          throw new Error('unexpected query');
        }) as never,
        forkSession: async () => {
          forkCalled = true;
          return { sessionId: generation };
        },
      },
      aborted.signal,
    ),
  ).rejects.toThrow('fork-aborted');
  expect(forkCalled).toBe(false);

  // 2. AntigravityOwner.open rejects immediately on pre-aborted signal before driverFactory is invoked.
  let driverCreated = false;
  const agyOwner = new AntigravityOwner(
    m,
    makeSession({
      name: 'agent-agy-abort',
      uuid: generation,
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      registrationGeneration: generation,
    }),
    async () => {},
    (() => {
      driverCreated = true;
      throw new Error('should not construct ACP driver after abort');
    }) as never,
  );
  try {
    await expect(agyOwner.open(aborted.signal)).rejects.toThrow('fork-aborted');
    expect(driverCreated).toBe(false);
  } finally {
    await agyOwner.close();
  }
});
