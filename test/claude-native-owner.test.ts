import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { adoptNativeFork } from '../src/agent/claude/native/fork.ts';
import { ClaudeNativeOwner } from '../src/agent/claude/native/owner.ts';
import { TurnPickup } from '../src/agent/claude/native/pickup.ts';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { ContentProducer } from '../src/content/producer.ts';
import { readContent } from '../src/content/read.ts';
import { ContentSnapshotSchema } from '../src/content/schema.ts';
import { contentPath } from '../src/content/store.ts';
import { controlMcpServer, readControlMcpServers } from '../src/control/command.ts';
import { readControlNative } from '../src/control/nativeFeed.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlRowSchema } from '../src/control/schema/core.ts';
import { ControlNativeSnapshotSchema } from '../src/control/schema/native.ts';
import { controlNativeStreamFrame } from '../src/control/schema/nativeStreamContract.ts';
import { ControlNativeStreamFrameSchema } from '../src/control/schema/nativeStreamWire.ts';
import { MonitoringSnapshotSchema } from '../src/monitoring/schema.ts';
import { RuntimeInputSchema, writeRuntimeInput } from '../src/runtime/input.ts';
import {
  NATIVE_RUNTIME_MAX_BYTES,
  NATIVE_RUNTIME_MAX_EVENTS,
} from '../src/runtime/projectionSchema.ts';
import {
  nativeResponseFingerprint,
  writeNativeCommand,
} from '../src/runtime/response.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import {
  ManagedRuntimeStatusWriter,
  readManagedRuntimeStatus,
  readPriorManagedRuntimeSnapshot,
} from '../src/runtime/status.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { VERSION } from '../src/util/version.ts';
import { makeMachine, makeSession } from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  globalThis.__lastPermissionDecision = undefined;
  globalThis.__openedModel = undefined;
  globalThis.__appliedFlagSettings = undefined;
  globalThis.__usageGate = undefined;
  globalThis.__mcpGate = undefined;
  globalThis.__usageCallCount = undefined;
});

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 4_000,
): Promise<void> {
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
      } else if (text === 'ask-question') {
        const decision = await options.canUseTool('AskUserQuestion', {
          questions: [
            { question: 'Which colour?', header: 'Colour', multiSelect: false,
              options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cold' }] },
            { question: 'Which sizes?', header: 'Sizes', multiSelect: true,
              options: [{ label: 'S', description: '' }, { label: 'M', description: '' }, { label: 'L', description: '' }] },
          ],
        }, { signal: new AbortController().signal, toolUseID: 'tu-2' });
        globalThis.__lastPermissionDecision = decision;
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
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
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
    if (waiting.status !== 'live' || waiting.snapshot === null)
      throw new Error('expected live');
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
    expect(completed.snapshot.nativeItems.some((item) => item.text === 'allow')).toBe(
      true,
    );
    expect(globalThis.__lastPermissionDecision).toMatchObject({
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

test('a question of the agent is asked with its options, and the runtime gets the chosen ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-owner-ask-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);
  writeFileSync(join(sdkDir, 'sdk.mjs'), FAKE_LIVE_SDK);
  const generation = '55555555-5555-4555-8555-555555555556';
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  const session = makeSession({
    name: 'agent-ask',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: '0.3.332' },
  });
  const live = () => {
    const status = readManagedRuntimeStatus(m, session);
    return status.status === 'live' ? status.snapshot : null;
  };
  const owner = new ClaudeNativeOwner(m, session, async () => undefined);
  await owner.open();
  try {
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '66666666-6666-4666-8666-666666666667',
        nativeId: 'turn-ask-1',
        text: 'ask-question',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => live()?.pendingRequests.length === 1, 'the question');
    const asked = live();
    const request = asked?.pendingRequests[0];
    if (!request) throw new Error('expected a pending question');
    expect(asked?.state).toBe('waiting-input');
    expect(request).toMatchObject({ kind: 'input', approvalKind: null, decisions: [] });
    expect(request.questions).toMatchObject([
      {
        id: '0',
        header: 'Colour',
        question: 'Which colour?',
        multiple: false,
        isOther: true,
      },
      {
        id: '1',
        multiple: true,
        options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }],
      },
    ]);

    const answer = {
      generation,
      requestId: request.requestId,
      kind: 'input' as const,
      decision: null,
      answers: { '0': ['Blue'], '1': ['S', 'an odd one'] },
    };
    await writeNativeCommand(m, session.name, {
      operationId: '77777777-7777-4777-8777-777777777778',
      fingerprint: nativeResponseFingerprint(answer),
      ...answer,
    });
    await owner.tick(true);
    await waitFor(() => live()?.turn?.status === 'completed', 'turn completion');
    expect(live()?.pendingRequests).toEqual([]);
    expect(live()?.state).toBe('idle');
    expect(globalThis.__lastPermissionDecision).toMatchObject({
      behavior: 'allow',
      updatedInput: {
        questions: [{ question: 'Which colour?' }, { question: 'Which sizes?' }],
        answers: { 'Which colour?': 'Blue', 'Which sizes?': 'S, an odd one' },
      },
    });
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
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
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
    expect(globalThis.__openedModel).toBe('sonnet');
    expect(globalThis.__appliedFlagSettings).toEqual([{ effortLevel: 'high' }]);
    const live = readManagedRuntimeStatus(m, session);
    if (live.status !== 'live' || live.snapshot === null)
      throw new Error('expected live');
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
  const globals = globalThis;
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
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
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
    if (live.status !== 'live' || live.snapshot === null)
      throw new Error('expected live snapshot');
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
      rate_limits: {
        five_hour: { utilization: 15, resets_at: '2026-12-01T00:00:00.000Z' },
      },
    });
    await waitFor(
      () => z.number().parse(globals.__usageCallCount) >= 2,
      'follow-up usage read',
    );
    resolveUsage2({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 40, resets_at: '2026-12-01T00:00:00.000Z' },
      },
    });

    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot?.planLimits?.windows[0]?.percent === 40 &&
        snap.snapshot.mcpServers?.[0]?.name === 'notes'
      );
    }, 'background planLimits follow-up and mcpServers publication');

    expect(readControlMcpServers(m, managedPeer(m.rcPrefix, session)).data).toHaveLength(
      1,
    );
    expect(errors).toEqual([]);
  } finally {
    resolveMcp([]);
    resolveUsage1({
      subscription_type: 'max',
      rate_limits_available: false,
      rate_limits: {},
    });
    resolveUsage2({
      subscription_type: 'max',
      rate_limits_available: false,
      rate_limits: {},
    });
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
  globalThis.__onInitEntered = enteredInit;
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
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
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
    const outcome = await Promise.race([
      openPromise,
      Bun.sleep(1_500).then(() => 'hung' as const),
    ]);
    expect(outcome).not.toBe('hung');
    expect(outcome).toBeInstanceOf(Error);
    expect(readManagedRuntimeStatus(m, session).status).toBe('unavailable');
    expect(errors).toEqual([]);
  } finally {
    globalThis.__onInitEntered = undefined;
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
        query: () => {
          throw new Error('unexpected query');
        },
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
    () => {
      driverCreated = true;
      throw new Error('should not construct ACP driver after abort');
    },
  );
  try {
    await expect(agyOwner.open(aborted.signal)).rejects.toThrow('fork-aborted');
    expect(driverCreated).toBe(false);
  } finally {
    await agyOwner.close();
  }
});

test('ClaudeNativeOwner surfaces synthetic rate_limit failure reason and clears it on the next completed turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-rate-limit-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);
  const limitText = "You've hit your weekly limit · resets Dec 14 at 2pm";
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
    for await (const msg of prompt) {
      const text = typeof msg.message?.content === 'string'
        ? msg.message.content
        : msg.message?.content?.find((p) => p.type === 'text')?.text ?? '';
      if (text === 'hit-limit') {
        push({
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'rejected',
            rateLimitType: 'seven_day',
            utilization: 1,
            resetsAt: 1797242400,
          },
        });
        push({
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'rate_limit',
          api_error_status: 429,
          message: {
            id: 'msg-synthetic-limit',
            model: '<synthetic>',
            role: 'assistant',
            content: [{ type: 'text', text: ${JSON.stringify(limitText)} }],
          },
        });
        push({
          type: 'result',
          subtype: 'success',
          is_error: true,
          api_error_status: 429,
          terminal_reason: 'api_error',
          result: ${JSON.stringify(limitText)},
          usage: { input_tokens: 0, output_tokens: 0 },
          modelUsage: {},
        });
      } else {
        push({
          type: 'stream_event',
          api_message_id: 'm-ok',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'recovered' } },
        });
        push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'recovered',
          total_cost_usd: 0.002,
          modelUsage: { 'claude-sonnet': { inputTokens: 8, outputTokens: 3 } },
        });
      }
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
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => [],
    getContextUsage: async () => ({ totalTokens: 0, maxTokens: 200_000, rawMaxTokens: 200_000, percentage: 0 }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: { seven_day: { utilization: 100, resets_at: '2026-12-14T10:00:00.000Z' } },
    }),
    interrupt: async () => {},
    close: () => end(),
  };
}
`,
  );

  const generation = '99999999-9999-4999-8999-999999999999';
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  const session = makeSession({
    name: 'agent-rate-limit',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: '0.3.336' },
  });

  const errors: unknown[] = [];
  const owner = new ClaudeNativeOwner(m, session, async (error) => {
    errors.push(error);
  });
  await owner.open();
  try {
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '11111111-1111-4111-8111-111111111111',
        nativeId: 'turn-limit-1',
        text: 'hit-limit',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return snap.status === 'live' && snap.snapshot?.turn?.status === 'failed';
    }, 'failed rate_limit turn');

    const failedStatus = readManagedRuntimeStatus(m, session);
    expect(failedStatus.status).toBe('live');
    if (failedStatus.status !== 'live' || failedStatus.snapshot === null)
      throw new Error('expected live snapshot');
    expect(failedStatus.snapshot.turn).toMatchObject({
      id: 'turn-limit-1',
      status: 'failed',
      error: { code: 'rate_limit', message: limitText },
    });
    expect(failedStatus.snapshot.reason).toBe(`rate_limit: ${limitText}`);
    const terminalItem = failedStatus.snapshot.nativeItems.find(
      (item) => item.kind === 'terminal' && item.turnId === 'turn-limit-1',
    );
    expect(terminalItem).toMatchObject({
      kind: 'terminal',
      status: 'failed',
      text: limitText,
      usage: null,
      error: { code: 'rate_limit', message: limitText },
    });

    const content = readContent(m, session, null);
    const terminalRecord = content.baseline.find(
      (record) => record.kind === 'terminal' && record.turnId === 'turn-limit-1',
    );
    expect(terminalRecord).toMatchObject({
      kind: 'terminal',
      status: 'failed',
      text: limitText,
      error: { code: 'rate_limit', message: limitText },
    });

    // End-to-end public control-plane projection (`native.read`, `watchNative` wire frame, and `ControlRow`).
    await writeSessionsUnlocked(m, [session]);
    const target = managedPeer(m.rcPrefix, session);
    const nativeRead = ControlNativeSnapshotSchema.parse(
      readControlNative(m, target, null),
    );
    expect(nativeRead.turn).toMatchObject({
      id: 'turn-limit-1',
      status: 'failed',
      error: { code: 'rate_limit', message: limitText },
    });
    expect(
      nativeRead.baseline.find(
        (r) => r.kind === 'terminal' && r.turnId === 'turn-limit-1',
      ),
    ).toMatchObject({
      status: 'failed',
      text: limitText,
      error: { code: 'rate_limit', message: limitText },
    });
    const wireFrame = ControlNativeStreamFrameSchema.parse(
      controlNativeStreamFrame(nativeRead),
    );
    expect(wireFrame.channel).toBe('data');

    const publisher = new ControlPublisher(m);
    const nowIso = new Date().toISOString();
    publisher.publish(
      m,
      MonitoringSnapshotSchema.parse({
        protocol: 1,
        version: VERSION,
        generation,
        sequence: 1,
        pid: process.pid,
        rcPrefix: m.rcPrefix,
        scope: 'managed',
        observedAt: nowIso,
        generatedAt: nowIso,
        refreshDurationMs: 1,
        maxAgeMs: 10_000,
        limits: { items: 256, bytes: 512 * 1024 },
        omitted: 0,
        idleSleep: {
          enabled: false,
          idleAfterMinutes: 60,
          minAwakePerProfile: 1,
          checkIntervalSeconds: 60,
        },
        sessions: [
          {
            plane: 'managed',
            name: session.name,
            agent: 'claude',
            uuid: session.uuid,
            rc: `${m.rcPrefix}-${session.name}`,
            address: `${m.rcPrefix}:${session.name}`,
            dir: session.dir,
            archived: false,
            running: true,
            state: 'idle',
            model: 'claude-sonnet',
            modelReason: null,
            contextPercent: null,
            statusLineRendersPerMinute: null,
            uptimeSeconds: 1,
            startedAt: nowIso,
            lastActivityAt: nowIso,
            turnStartedAt: null,
            step: null,
            atPrompt: null,
            waitingFor: null,
            sleeping: false,
            pinned: false,
            memoryBytes: 1024,
            registrationGeneration: session.registrationGeneration ?? null,
            boundary: null,
            profile: { name: 'default', source: 'default' },
            observedAt: nowIso,
          },
        ],
      }),
    );
    const row = ControlRowSchema.parse(publisher.read().sessions[0]);
    publisher.close();
    expect(row.turn).toMatchObject({
      id: 'turn-limit-1',
      status: 'failed',
      error: { code: 'rate_limit', message: limitText },
    });
    // `ControlRow.reason` stays availability-only (`null` on live rows); clients read `turn.error`.
    expect(row.reason).toBeNull();

    // Negative control: a subsequent normal turn clears turn.error and snapshot.reason and emits terminal text: null.
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '22222222-2222-4222-8222-222222222222',
        nativeId: 'turn-ok-2',
        text: 'after-reset',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot?.turn?.id === 'turn-ok-2' &&
        snap.snapshot.turn.status === 'completed'
      );
    }, 'subsequent completed turn');

    const okStatus = readManagedRuntimeStatus(m, session);
    if (okStatus.status !== 'live' || okStatus.snapshot === null)
      throw new Error('expected live snapshot');
    expect(okStatus.snapshot.turn?.error).toBeUndefined();
    expect(okStatus.snapshot.reason).toBeNull();
    const okContent = readContent(m, session, null);
    const okTerminal = okContent.baseline.find(
      (record) => record.kind === 'terminal' && record.turnId === 'turn-ok-2',
    );
    expect(okTerminal).toMatchObject({
      kind: 'terminal',
      status: 'completed',
      text: null,
    });
    expect(okTerminal?.error).toBeUndefined();
    expect(errors).toEqual([]);
  } finally {
    await owner.close();
  }
});

test('AntigravityProjection maps ExecutorDelta error onto turn.error and terminal content record', () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-turn-error-'));
  roots.push(root);
  const generation = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const m = makeMachine({ stateDir: root });
  const nativeSession = {
    runtime: 'antigravity' as const,
    id: generation,
    version: '1.0.0',
  };
  const session = {
    ...makeSession({
      name: 'agent-agy-err',
      uuid: generation,
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      registrationGeneration: generation,
      nativeSession,
    }),
    nativeSession,
  };
  const content = new ContentBuffer(m, session, generation);
  const projection = new AntigravityProjection(
    m,
    session,
    content,
    generation,
    process.pid,
  );
  projection.ready();
  projection.startTurn('turn-err-1', new Date().toISOString());
  projection.applyDelta({
    type: 'error',
    turnId: 'turn-err-1',
    itemId: 'failure',
    kind: 'rateLimited',
    message: 'Quota exceeded until tomorrow',
    raw: { source: 'acp', type: 'error' },
  });
  projection.applyDelta({
    type: 'turn-end',
    turnId: 'turn-err-1',
    itemId: 'end',
    outcome: 'failed',
    raw: { source: 'acp', type: 'turn-end' },
  });
  expect(projection.snapshot().turn).toMatchObject({
    id: 'turn-err-1',
    status: 'failed',
    error: { code: 'rate_limit', message: 'Quota exceeded until tomorrow' },
  });
  expect(
    content
      .snapshot()
      .baseline.find((r) => r.kind === 'terminal' && r.turnId === 'turn-err-1'),
  ).toMatchObject({
    status: 'failed',
    text: 'Quota exceeded until tomorrow',
    error: { code: 'rate_limit', message: 'Quota exceeded until tomorrow' },
  });
  // Negative control: starting next turn clears previous failure reason.
  projection.startTurn('turn-ok-2', new Date().toISOString());
  expect(projection.snapshot().reason).toBeNull();
  expect(projection.snapshot().turn?.error).toBeUndefined();

  // Negative control: interrupted failTurn keeps terminal.text null and omits error.
  projection.failTurn('turn-ok-2', 'interrupted', 'owner-restarted');
  expect(projection.snapshot().turn?.error).toBeUndefined();
  const interruptedTerm = content
    .snapshot()
    .baseline.find((r) => r.kind === 'terminal' && r.turnId === 'turn-ok-2');
  expect(interruptedTerm).toMatchObject({ status: 'interrupted', text: null });
  expect(interruptedTerm?.error).toBeUndefined();

  // Negative control: an error delta followed by completed turn-end clears snapshot.reason.
  projection.startTurn('turn-ok-3', new Date().toISOString());
  projection.applyDelta({
    type: 'error',
    turnId: 'turn-ok-3',
    itemId: 'transient',
    kind: 'rateLimited',
    message: 'transient 429',
    raw: { source: 'acp', type: 'error' },
  });
  projection.applyDelta({
    type: 'turn-end',
    turnId: 'turn-ok-3',
    itemId: 'end',
    outcome: 'completed',
    raw: { source: 'acp', type: 'turn-end' },
  });
  expect(projection.snapshot().reason).toBeNull();
  expect(projection.snapshot().turn?.error).toBeUndefined();

  // Explicit quota code on failTurn preserves rate_limit code, and autonomous turn clears reason.
  projection.startTurn('turn-quota-4', new Date().toISOString());
  projection.failTurn('turn-quota-4', 'failed', 'Quota limit reached', 'rate_limit');
  expect(projection.snapshot().turn?.error).toEqual({
    code: 'rate_limit',
    message: 'Quota limit reached',
  });
  projection.applyPostSettleDelta({
    type: 'text',
    turnId: 'bg',
    itemId: 'bg-1',
    text: 'background note',
    raw: { source: 'acp', type: 'text' },
  });
  expect(projection.snapshot().reason).toBeNull();
  // An error delta during an autonomous turn must not linger after finalizeAutonomousTurn().
  projection.applyPostSettleDelta({
    type: 'error',
    turnId: 'bg',
    itemId: 'bg-err',
    kind: 'rateLimited',
    message: 'transient bg 429',
    raw: { source: 'acp', type: 'error' },
  });
  projection.finalizeAutonomousTurn();
  expect(projection.snapshot().reason).toBeNull();
  expect(projection.snapshot().turn?.error).toBeUndefined();
});

test('AntigravityProjection keeps 128 idle ticks under NATIVE_RUNTIME_MAX_BYTES with max-size multi-byte turn.error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-byte-budget-'));
  roots.push(root);
  const generation = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const m = makeMachine({ stateDir: root });
  const nativeSession = {
    runtime: 'antigravity' as const,
    id: generation,
    version: '1.0.0',
  };
  const session = {
    ...makeSession({
      name: 'agent-agy-budget',
      uuid: generation,
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      registrationGeneration: generation,
      nativeSession,
    }),
    nativeSession,
  };
  const content = new ContentBuffer(m, session, generation);
  const projection = new AntigravityProjection(
    m,
    session,
    content,
    generation,
    process.pid,
  );
  projection.ready();
  projection.startTurn('turn-huge-err', new Date().toISOString());
  projection.applyDelta({
    type: 'error',
    turnId: 'turn-huge-err',
    itemId: 'failure',
    kind: 'rateLimited',
    message: '🚀'.repeat(400),
    raw: { source: 'acp', type: 'error' },
  });
  projection.applyDelta({
    type: 'turn-end',
    turnId: 'turn-huge-err',
    itemId: 'end',
    outcome: 'failed',
    raw: { source: 'acp', type: 'turn-end' },
  });

  // Simulate 128 consecutive idle heartbeats — events[] must omit turn.error so status.json stays bounded.
  for (let i = 0; i < NATIVE_RUNTIME_MAX_EVENTS; i++) {
    projection.touch();
  }
  const snap = projection.snapshot();
  expect(snap.events).toHaveLength(NATIVE_RUNTIME_MAX_EVENTS);
  expect(snap.turn?.error?.code).toBe('rate_limit');
  for (const ev of snap.events) {
    expect(ev.turn !== null && 'error' in ev.turn).toBe(false);
  }
  expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThan(NATIVE_RUNTIME_MAX_BYTES);
  const statusWriter = new ManagedRuntimeStatusWriter(m, session);
  await statusWriter.write(snap);
  const readBack = readManagedRuntimeStatus(m, session);
  expect(readBack.status).toBe('live');
  expect(readBack.snapshot?.turn?.error?.code).toBe('rate_limit');
});

test('ClaudeNativeOwner fails active turn cleanly on silent EOF and TurnPickup fails on pre-startTurn exception', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-eof-pickup-'));
  roots.push(root);
  const sdkDir = join(root, 'fake-sdk');
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `export function query({ prompt }) {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const _msg of prompt) {
        // Close turn stream silently without yielding a result/turn-end event.
        return;
      }
    },
    initializationResult: async () => ({ hooks_applied: true }),
    supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet', description: '' }],
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => [],
    getContextUsage: async () => ({ totalTokens: 0, maxTokens: 200_000, rawMaxTokens: 200_000, percentage: 0 }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
    interrupt: async () => {},
    close: () => {},
  };
}
`,
  );

  const generation = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  const session = makeSession({
    name: 'agent-eof',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: '0.3.336' },
  });

  const owner = new ClaudeNativeOwner(m, session, async () => {});
  await owner.open();
  try {
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '33333333-3333-4333-8333-333333333333',
        nativeId: 'turn-eof-1',
        text: 'hello',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const prior = readPriorManagedRuntimeSnapshot(m, session);
      return prior?.turn?.status === 'failed';
    }, 'silent EOF failed turn');
    const priorSnap = readPriorManagedRuntimeSnapshot(m, session);
    expect(priorSnap?.turn).toMatchObject({
      id: 'turn-eof-1',
      status: 'failed',
      error: { code: 'runtime_error' },
    });
    const diskContent = ContentSnapshotSchema.parse(
      JSON.parse(readFileSync(contentPath(m, session), 'utf8')),
    );
    expect(
      diskContent.baseline.find(
        (r) => r.kind === 'terminal' && r.turnId === 'turn-eof-1',
      ),
    ).toMatchObject({ status: 'failed', error: { code: 'runtime_error' } });
  } finally {
    await owner.close();
  }

  // TurnPickup pre-startTurn exception: never leaves turn stuck in inProgress, redacts secrets/paths.
  const pickupSession = makeSession({
    name: 'agent-pickup-fail',
    uuid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    nativeSession: {
      runtime: 'claude',
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      version: '0.3.336',
    },
  });
  const projection = new ClaudeNativeProjection();
  projection.connected = true;
  projection.content = new ContentProducer(
    m,
    pickupSession,
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  );
  let published = 0;
  await writeRuntimeInput(
    m,
    pickupSession,
    RuntimeInputSchema.parse({
      messageId: '44444444-4444-4444-8444-444444444444',
      nativeId: 'turn-pickup-err',
      text: 'go',
      phase: 'queued',
    }),
  );
  const pickup = new TurnPickup();
  try {
    await expect(
      pickup.run({
        m,
        session: pickupSession,
        projection,
        sdkSession: null,
        selectModel: async () => {},
        setResolvedFiles: () => {},
        startTurn: async () => {
          throw new Error(
            'Cannot read /Users/user/secret.key with Bearer sk-ant-api03-abcdef01234567890',
          );
        },
        publish: async () => {
          published += 1;
        },
      }),
    ).rejects.toThrow();
    expect(projection.turn.status).toBe('failed');
    expect(projection.turn.error?.code).toBe('runtime_error');
    expect(projection.turn.error?.message).not.toContain('/Users/user');
    expect(projection.turn.error?.message).not.toContain('sk-ant-api03-');
    expect(published).toBe(1);
    const termRec = projection.content.buffer
      .snapshot()
      .baseline.find((r) => r.kind === 'terminal' && r.turnId === 'turn-pickup-err');
    expect(termRec).toMatchObject({ status: 'failed', error: { code: 'runtime_error' } });
  } finally {
    await projection.content.close();
  }
});

test('ClaudeNativeOwner.compactTurn fails turn cleanly instead of stranding inProgress on startTurn throw', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-compact-fail-'));
  roots.push(root);
  const sdkDir = join(root, 'fake-sdk');
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `export function query() {
  let closed = false;
  return {
    async *[Symbol.asyncIterator]() {
      while (!closed) await new Promise((r) => setTimeout(r, 50));
    },
    initializationResult: async () => ({ hooks_applied: true }),
    supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet', description: '' }],
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => [],
    getContextUsage: async () => ({ totalTokens: 0, maxTokens: 200_000, rawMaxTokens: 200_000, percentage: 0 }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
    interrupt: async () => {},
    close: () => { closed = true; },
  };
}
`,
  );

  const generation = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  const session = makeSession({
    name: 'agent-compact-fail',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: '0.3.336' },
  });

  const owner = new ClaudeNativeOwner(m, session, async () => {});
  await owner.open();
  try {
    // Force startTurn to throw inside compactTurn by clearing sdkSession.
    Reflect.set(owner, 'sdkSession', null);
    await expect(
      Reflect.apply(Reflect.get(owner, 'compactTurn'), owner, [
        new AbortController().signal,
      ]),
    ).rejects.toThrow('Native Claude session is not open');
    const live = readManagedRuntimeStatus(m, session);
    expect(live.status).toBe('live');
    expect(live.snapshot?.turn?.status).toBe('failed');
    expect(live.snapshot?.turn?.error).toEqual({
      code: 'runtime_error',
      message: 'Native Claude session is not open',
    });
    const content = readContent(m, session, null);
    expect(
      content.baseline.some((r) => r.kind === 'terminal' && r.status === 'failed'),
    ).toBe(true);
  } finally {
    await owner.close();
  }
});

test('ClaudeNativeOwner preserves synthetic assistant error and result.errors fallbacks via stitchkit/agent-executor/claude-sdk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-fallback-err-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);
  const limitText = "You've hit your weekly limit · resets Dec 14 at 2pm";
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
    for await (const msg of prompt) {
      const text = typeof msg.message?.content === 'string'
        ? msg.message.content
        : msg.message?.content?.find((p) => p.type === 'text')?.text ?? '';
      if (text === 'synthetic-no-status') {
        push({
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'rate_limit',
          message: {
            id: 'msg-syn-limit',
            model: '<synthetic>',
            role: 'assistant',
            content: [{ type: 'text', text: ${JSON.stringify(limitText)} }],
          },
        });
        push({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          usage: { input_tokens: 0, output_tokens: 0 },
          modelUsage: {},
        });
      } else if (text === 'auth-400-errors-array') {
        push({
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'account_on_hold',
          api_error_status: 400,
          message: {
            id: 'msg-syn-auth',
            model: '<synthetic>',
            role: 'assistant',
            content: [{ type: 'text', text: 'Synthetic text superseded by errors[]' }],
          },
        });
        push({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          api_error_status: 400,
          errors: ['Account on hold', 'Contact billing'],
          usage: { input_tokens: 0, output_tokens: 0 },
          modelUsage: {},
        });
      } else {
        push({
          type: 'assistant',
          parent_tool_use_id: 'sub-tool-1',
          isApiErrorMessage: true,
          error: 'rate_limit',
          message: {
            id: 'msg-subagent-err',
            model: '<synthetic>',
            role: 'assistant',
            content: [{ type: 'text', text: 'Subagent error must stay isolated' }],
          },
        });
        push({
          type: 'stream_event',
          api_message_id: 'm-ok',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'clean' } },
        });
        push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'clean',
          total_cost_usd: 0.001,
          modelUsage: { 'claude-sonnet': { inputTokens: 6, outputTokens: 2 } },
        });
      }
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
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: async () => [],
    getContextUsage: async () => ({ totalTokens: 0, maxTokens: 200_000, rawMaxTokens: 200_000, percentage: 0 }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
    interrupt: async () => {},
    close: () => end(),
  };
}
`,
  );

  const generation = '12121212-1212-4121-8121-121212121212';
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  const session = makeSession({
    name: 'agent-fallback-err',
    uuid: generation,
    dir: root,
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: generation,
    nativeSession: { runtime: 'claude', id: generation, version: '0.3.337' },
  });

  const errors: unknown[] = [];
  const owner = new ClaudeNativeOwner(m, session, async (error) => {
    errors.push(error);
  });
  await owner.open();
  try {
    // 1. Synthetic assistant rate_limit without api_error_status or result.result falls back cleanly.
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '31313131-3131-4313-8313-313131313131',
        nativeId: 'turn-fallback-1',
        text: 'synthetic-no-status',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot?.turn?.id === 'turn-fallback-1' &&
        snap.snapshot.turn.status === 'failed'
      );
    }, 'synthetic fallback rate_limit turn');

    const first = readManagedRuntimeStatus(m, session);
    if (first.status !== 'live' || first.snapshot === null)
      throw new Error('expected live');
    expect(first.snapshot.turn?.error).toEqual({
      code: 'rate_limit',
      message: limitText,
    });
    expect(first.snapshot.nativeSelection?.model.model).not.toBe('<synthetic>');
    expect(
      readContent(m, session, null).baseline.find(
        (r) => r.kind === 'terminal' && r.turnId === 'turn-fallback-1',
      ),
    ).toMatchObject({
      status: 'failed',
      text: limitText,
      error: { code: 'rate_limit', message: limitText },
    });

    // 2. HTTP 400 + account_on_hold + result.errors[] surfaces auth_required with joined errors[].
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '32323232-3232-4323-8323-323232323232',
        nativeId: 'turn-fallback-2',
        text: 'auth-400-errors-array',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot?.turn?.id === 'turn-fallback-2' &&
        snap.snapshot.turn.status === 'failed'
      );
    }, 'auth_required errors[] fallback turn');

    const second = readManagedRuntimeStatus(m, session);
    if (second.status !== 'live' || second.snapshot === null)
      throw new Error('expected live');
    expect(second.snapshot.turn?.error).toEqual({
      code: 'auth_required',
      message: 'Account on hold; Contact billing',
    });
    expect(
      readContent(m, session, null).baseline.find(
        (r) => r.kind === 'terminal' && r.turnId === 'turn-fallback-2',
      ),
    ).toMatchObject({
      status: 'failed',
      text: 'Account on hold; Contact billing',
      error: { code: 'auth_required', message: 'Account on hold; Contact billing' },
    });

    // 3. Negative control: subagent synthetic error does not taint the parent turn.
    await writeRuntimeInput(
      m,
      session,
      RuntimeInputSchema.parse({
        messageId: '33333333-3333-4333-8333-333333333333',
        nativeId: 'turn-fallback-3',
        text: 'subagent-isolated',
        phase: 'queued',
      }),
    );
    await owner.tick(true);
    await waitFor(() => {
      const snap = readManagedRuntimeStatus(m, session);
      return (
        snap.status === 'live' &&
        snap.snapshot?.turn?.id === 'turn-fallback-3' &&
        snap.snapshot.turn.status === 'completed'
      );
    }, 'isolated subagent completed turn');

    const third = readManagedRuntimeStatus(m, session);
    if (third.status !== 'live' || third.snapshot === null)
      throw new Error('expected live');
    expect(third.snapshot.turn?.error).toBeUndefined();
    expect(third.snapshot.reason).toBeNull();
    expect(
      readContent(m, session, null).baseline.find(
        (r) => r.kind === 'terminal' && r.turnId === 'turn-fallback-3',
      ),
    ).toMatchObject({
      status: 'completed',
      text: null,
    });
    expect(errors).toEqual([]);
  } finally {
    await owner.close();
  }
});
