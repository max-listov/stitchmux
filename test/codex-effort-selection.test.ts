import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { z } from 'zod';
import { prepareManagedCodexTurn } from '../src/agent/codex/appServer.ts';
import { OwnedCodexConnection } from '../src/agent/codex/owned/connection.ts';
import { ownedCodexSocket } from '../src/agent/codex/owned/paths.ts';
import { OwnedCodexStatusWriter } from '../src/agent/codex/owned/status.ts';
import { stableJson } from '../src/agent/launch/launchInputs.ts';
import { appGrantPrincipal, cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import type { ModelSelection } from '../src/config/modelSelectionFlags.ts';
import { prepareNativeFork } from '../src/context/fork.ts';
import { loadCreateReceipts } from '../src/control/createReceipts.ts';
import { forkControlSession } from '../src/control/fork.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { writeMcpOverlay } from '../src/runtime/mcpOverlay.ts';
import {
  clearSelectionState,
  readSelection,
  seedNativeSelection,
} from '../src/runtime/selection.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { appendSession } from '../src/session/registry.ts';
import type { Session } from '../src/types.ts';
import { makeMachine, makeSession } from './helpers.ts';

interface MockOptions {
  sessionOverrides?: Partial<Session>;
  hostConfigEffort?: string | null;
  threadResponseEffort?: string | null;
  modelCatalog?: Array<{
    id: string;
    model?: string;
    defaultReasoningEffort?: string | null;
    supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }>;
  }>;
}

async function createFixture(opts: MockOptions = {}) {
  const codexSessionsDir = mkdtempSync(join(tmpdir(), 'stitchmux-effort-rollouts-'));
  const m = makeMachine({
    stateDir: mkdtempSync(join(tmpdir(), 'stitchmux-effort-state-')),
    codexSessionsDir,
    codexCorrelationTimeoutMs: 500,
    chatEnabled: true,
  });
  const s = makeSession({
    agent: 'codex',
    runtime: 'app-server',
    registrationGeneration: crypto.randomUUID(),
    ...opts.sessionOverrides,
  });
  await appendSession(m, s);
  const path = ownedCodexSocket(m, s.name);
  privateRuntimeDirectory(dirname(path));
  const threadStartParams: unknown[] = [];
  const threadResumeParams: unknown[] = [];
  const threadForkParams: unknown[] = [];
  const turnStartParams: unknown[] = [];
  const catalog = opts.modelCatalog ?? [
    {
      id: 'model-a',
      model: 'model-a',
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Low' },
        { reasoningEffort: 'medium', description: 'Medium' },
      ],
    },
  ];
  let client: ServerWebSocket<unknown> | null = null;
  const server = Bun.serve<unknown>({
    unix: path,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: undefined })) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        client = ws;
      },
      message(ws, raw) {
        const msg = z
          .object({
            id: z.number().optional(),
            method: z.string(),
            params: z.unknown().optional(),
          })
          .parse(JSON.parse(String(raw)));
        const respond = (result: unknown) =>
          ws.send(JSON.stringify({ id: msg.id, result }));
        if (msg.method === 'initialize') {
          respond({ userAgent: 'codex/0.174.0' });
          return;
        }
        if (msg.method === 'config/read') {
          respond({
            config: {
              model_provider: 'openai',
              ...(opts.hostConfigEffort === undefined
                ? {}
                : { model_reasoning_effort: opts.hostConfigEffort }),
              mcp_servers: {},
              plugins: {},
            },
          });
          return;
        }
        if (msg.method === 'model/list') {
          respond({
            data: catalog.map((row) => ({
              id: row.id,
              model: row.model ?? row.id,
              displayName: row.id,
              description: 'fixture',
              hidden: false,
              isDefault: true,
              inputModalities: ['text'],
              serviceTiers: [],
              ...(row.defaultReasoningEffort === undefined
                ? {}
                : { defaultReasoningEffort: row.defaultReasoningEffort }),
              ...(row.supportedReasoningEfforts === undefined
                ? {}
                : {
                    supportedReasoningEfforts: row.supportedReasoningEfforts.map(
                      (item) => ({
                        reasoningEffort: item.reasoningEffort,
                        description: item.description ?? '',
                      }),
                    ),
                  }),
            })),
            nextCursor: null,
          });
          return;
        }
        if (msg.method === 'mcpServerStatus/list') {
          respond({ data: [], nextCursor: null });
          return;
        }
        if (msg.method === 'collaborationMode/list') {
          respond({
            data: [
              { name: 'Default', mode: 'default', model: null, reasoning_effort: null },
            ],
          });
          return;
        }
        if (msg.method === 'thread/start' || msg.method === 'thread/fork') {
          if (msg.method === 'thread/start') threadStartParams.push(msg.params);
          else threadForkParams.push(msg.params);
          const dir = join(codexSessionsDir, '2026', '12', '08');
          mkdirSync(dir, { recursive: true });
          const rollout = join(dir, `rollout-2026-12-08T00-00-00-${s.uuid}.jsonl`);
          writeFileSync(
            rollout,
            `${JSON.stringify({ type: 'session_meta', payload: { id: s.uuid, originator: 'test' } })}\n`,
          );
          const params = z
            .looseObject({
              model: z.string().optional(),
              modelProvider: z.string().optional(),
            })
            .optional()
            .parse(msg.params);
          respond({
            thread: {
              id: s.uuid,
              name: null,
              source: 'cli',
              status: { type: 'idle' },
              canAcceptDirectInput: true,
            },
            model: params?.model ?? 'model-a',
            modelProvider: params?.modelProvider ?? 'openai',
            reasoningEffort: opts.threadResponseEffort ?? 'ultra',
            ...(s.delegation === undefined
              ? {}
              : {
                  approvalPolicy: 'never',
                  cwd: s.dir,
                  runtimeWorkspaceRoots: [s.dir],
                  sandbox: { type: 'readOnly', networkAccess: false },
                }),
          });
          return;
        }
        if (msg.method === 'thread/resume' || msg.method === 'thread/read') {
          if (msg.method === 'thread/resume') threadResumeParams.push(msg.params);
          const params = z
            .looseObject({
              model: z.string().optional(),
              modelProvider: z.string().optional(),
            })
            .optional()
            .parse(msg.params);
          respond({
            thread: {
              id: s.uuid,
              name: null,
              source: 'cli',
              status: { type: 'idle' },
              canAcceptDirectInput: true,
            },
            model: params?.model ?? 'model-a',
            modelProvider: params?.modelProvider ?? 'openai',
            reasoningEffort: opts.threadResponseEffort ?? 'ultra',
            ...(s.delegation === undefined
              ? {}
              : {
                  approvalPolicy: 'never',
                  cwd: s.dir,
                  runtimeWorkspaceRoots: [s.dir],
                  sandbox: { type: 'readOnly', networkAccess: false },
                }),
          });
          return;
        }
        if (msg.method === 'turn/start') {
          turnStartParams.push(msg.params);
          respond({ turn: { id: 'bootstrap-turn' } });
          return;
        }
        if (msg.method === 'thread/turns/list') {
          respond({ data: [], nextCursor: null });
          return;
        }
        if (msg.method === 'account/read') {
          respond({ account: null });
          return;
        }
        if (msg.method === 'account/rateLimits/read') {
          respond({ rateLimits: null });
          return;
        }
      },
    },
  });
  return {
    m,
    s,
    threadStartParams,
    threadResumeParams,
    threadForkParams,
    turnStartParams,
    close() {
      client?.close();
      server.stop(true);
    },
  };
}

test('Codex session.create with explicit effort preserves requested effort over host ultra default and passes message.send without options', async () => {
  const f = await createFixture({
    hostConfigEffort: 'ultra',
    threadResponseEffort: 'ultra',
    sessionOverrides: {
      modelSelection: { provider: 'openai', model: 'model-a', effort: 'low' },
    },
  });
  // Add an MCP overlay to prove `model_reasoning_effort` merges cleanly without clobbering `mcp_servers`.
  await writeMcpOverlay(f.m, f.s, [
    { name: 'local', command: 'echo', args: ['ok'], env: [] },
  ]);
  const conn = new OwnedCodexConnection(f.m, f.s, process.pid);
  try {
    await conn.open(new AbortController().signal);
    const admitted = await conn.admit(true, new AbortController().signal);
    expect(f.threadStartParams).toHaveLength(1);
    expect(f.threadStartParams[0]).toMatchObject({
      model: 'model-a',
      modelProvider: 'openai',
      config: {
        model_reasoning_effort: 'low',
        mcp_servers: { local: { command: 'echo', args: ['ok'] } },
      },
    });
    expect(f.turnStartParams).toHaveLength(0);
    expect(admitted.flags).toEqual([]);
    const seeded = readSelection(f.m, admitted);
    expect(seeded?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
      effort: 'low',
    });
    // End-to-end negative control: `model-a` only offers `low` and `medium` (NOT `ultra`).
    // Sending without `options` reads `selection.json`; seeding host `ultra` would fail with 409 UNSUPPORTED.
    const receipt = await acceptControlMessage(
      f.m,
      cliPrincipal(f.m.rcPrefix),
      {
        target: managedPeer(f.m.rcPrefix, admitted),
        communicationAuthorization: {
          basis: 'user-instruction',
          whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope:
            'Verify requested effort without explicit turn options',
          userAuthorizationQuote: 'send without options',
          sourceMessageRef: 'test-ref-1',
        },
        messageId: crypto.randomUUID(),
        registrationGeneration: admitted.registrationGeneration,
        body: 'ping without options',
      },
      new AbortController().signal,
    );
    expect(receipt.accepted).toBe(true);
    expect(receipt.turnOptions?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
      effort: 'low',
    });
  } finally {
    await conn.close('stopped');
    f.close();
  }
});

test('Codex delegated session forwards model_reasoning_effort alongside delegation policy overrides', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-effort-deleg-')));
  const policy = {
    access: 'read-only' as const,
    readScope: 'host' as const,
    workspace,
    network: false as const,
  };
  const f = await createFixture({
    hostConfigEffort: 'ultra',
    threadResponseEffort: 'ultra',
    sessionOverrides: {
      dir: workspace,
      modelSelection: { provider: 'openai', model: 'model-a', effort: 'low' },
      delegation: {
        parent: {
          target: managedPeer('host-a', makeSession({ name: 'parent-a' })),
          registrationGeneration: crypto.randomUUID(),
        },
        policy,
        requestId: crypto.randomUUID(),
        policyDigest: createHash('sha256').update(stableJson(policy)).digest('hex'),
      },
    },
  });
  const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 10000)'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const conn = new OwnedCodexConnection(f.m, f.s, child.pid);
  try {
    await conn.open(new AbortController().signal);
    const admitted = await conn.admit(true, new AbortController().signal);
    expect(f.threadStartParams[0]).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: {
        model_reasoning_effort: 'low',
        web_search: 'disabled',
      },
    });
    expect(readSelection(f.m, admitted)?.options).toMatchObject({ effort: 'low' });
  } finally {
    await conn.close('stopped');
    try {
      child.kill();
    } catch {
      // it may have exited already
    }
    f.close();
  }
});

test('Codex session.create with explicit model and omitted effort seeds model defaultReasoningEffort into selection.json and subsequent turns without options', async () => {
  const f = await createFixture({
    hostConfigEffort: 'ultra',
    threadResponseEffort: 'ultra',
    sessionOverrides: {
      modelSelection: { provider: 'openai', model: 'model-a' },
    },
  });
  const conn = new OwnedCodexConnection(f.m, f.s, process.pid);
  try {
    await conn.open(new AbortController().signal);
    const admitted = await conn.admit(true, new AbortController().signal);
    expect(f.threadStartParams[0]).toMatchObject({
      config: { model_reasoning_effort: 'medium' },
    });
    expect(f.turnStartParams).toHaveLength(0);
    const seeded = readSelection(f.m, admitted);
    expect(seeded?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
      effort: 'medium',
    });
    // Sending without options carries the seeded model default (`medium`) rather than `null` or host `ultra`.
    const receipt = await acceptControlMessage(
      f.m,
      cliPrincipal(f.m.rcPrefix),
      {
        target: managedPeer(f.m.rcPrefix, admitted),
        communicationAuthorization: {
          basis: 'user-instruction',
          whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope:
            'Verify omitted effort with explicit model',
          userAuthorizationQuote: 'send without options',
          sourceMessageRef: 'test-ref-2',
        },
        messageId: crypto.randomUUID(),
        registrationGeneration: admitted.registrationGeneration,
        body: 'ping omitted effort',
      },
      new AbortController().signal,
    );
    expect(receipt.accepted).toBe(true);
    expect(receipt.turnOptions?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
      effort: 'medium',
    });
    const followUpPolicy = await prepareManagedCodexTurn(
      {
        listSkills: async () => ({ data: [] }),
        listCollaborationModes: async () => ({
          data: [
            { name: 'Default', mode: 'default', model: null, reasoning_effort: null },
          ],
        }),
      },
      f.m,
      admitted,
      {
        thread: {
          id: admitted.uuid,
          name: null,
          source: 'cli',
          status: { type: 'idle' },
          canAcceptDirectInput: true,
          turns: [],
        },
        model: 'model-a',
        modelProvider: 'openai',
        reasoningEffort: 'ultra',
      },
      receipt.turnOptions?.options,
    );
    expect(followUpPolicy?.effort).toBe('medium');
    expect(followUpPolicy?.collaborationMode?.settings.reasoning_effort).toBe('medium');
  } finally {
    await conn.close('stopped');
    f.close();
  }
});

test('Codex session.create with explicit model and omitted effort still prefers model defaultReasoningEffort even when model supports host ultra', async () => {
  const f = await createFixture({
    hostConfigEffort: 'ultra',
    threadResponseEffort: 'ultra',
    modelCatalog: [
      {
        id: 'model-with-ultra',
        model: 'model-with-ultra',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Low' },
          { reasoningEffort: 'medium', description: 'Medium' },
          { reasoningEffort: 'ultra', description: 'Ultra' },
        ],
      },
    ],
    sessionOverrides: {
      modelSelection: { provider: 'openai', model: 'model-with-ultra' },
    },
  });
  const conn = new OwnedCodexConnection(f.m, f.s, process.pid);
  try {
    await conn.open(new AbortController().signal);
    const admitted = await conn.admit(true, new AbortController().signal);
    expect(f.threadStartParams[0]).toMatchObject({
      config: { model_reasoning_effort: 'medium' },
    });
    expect(f.turnStartParams).toHaveLength(0);
    expect(readSelection(f.m, admitted)?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-with-ultra' },
      mode: 'default',
      effort: 'medium',
    });
  } finally {
    await conn.close('stopped');
    f.close();
  }
});

test('Codex delegated session with explicit model and omitted effort seeds model defaultReasoningEffort', async () => {
  const workspace = realpathSync(
    mkdtempSync(join(tmpdir(), 'stitchmux-effort-deleg-def-')),
  );
  const policy = {
    access: 'read-only' as const,
    readScope: 'host' as const,
    workspace,
    network: false as const,
  };
  const f = await createFixture({
    hostConfigEffort: 'ultra',
    threadResponseEffort: 'ultra',
    sessionOverrides: {
      dir: workspace,
      modelSelection: { provider: 'openai', model: 'model-a' },
      delegation: {
        parent: {
          target: managedPeer('host-a', makeSession({ name: 'parent-def' })),
          registrationGeneration: crypto.randomUUID(),
        },
        policy,
        requestId: crypto.randomUUID(),
        policyDigest: createHash('sha256').update(stableJson(policy)).digest('hex'),
      },
    },
  });
  const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 10000)'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const conn = new OwnedCodexConnection(f.m, f.s, child.pid);
  try {
    await conn.open(new AbortController().signal);
    const admitted = await conn.admit(true, new AbortController().signal);
    expect(f.threadStartParams[0]).toMatchObject({
      config: { model_reasoning_effort: 'medium', web_search: 'disabled' },
    });
    expect(readSelection(f.m, admitted)?.options).toMatchObject({ effort: 'medium' });
  } finally {
    await conn.close('stopped');
    try {
      child.kill();
    } catch {
      // it may have exited already
    }
    f.close();
  }
});

test('createControlSession names duplicate session conflicts when visible and hides them for out-of-scope App Grants', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-dup-name-ws-')));
  const m = makeMachine({
    stateDir: mkdtempSync(join(tmpdir(), 'stitchmux-dup-name-state-')),
  });
  const existing = makeSession({
    name: 'taken-session',
    dir: workspace,
    uuid: crypto.randomUUID(),
    agent: 'codex',
    runtime: 'app-server',
    appNamespace: 'ns-alpha',
  });
  await appendSession(m, existing);

  const visibleGrant = await issueAppGrant(m, {
    appId: 'app-alpha',
    scope: 'owned-only',
    appNamespace: 'ns-alpha',
    allowedWorkspaces: [workspace],
    operations: ['session.create'],
  });
  const otherGrant = await issueAppGrant(m, {
    appId: 'app-beta',
    scope: 'owned-only',
    appNamespace: 'ns-beta',
    allowedWorkspaces: [workspace],
    operations: ['session.create'],
  });
  const visiblePrincipal = appGrantPrincipal(
    m.rcPrefix,
    visibleGrant.grant.grantId,
    visibleGrant.grant.appId,
    visibleGrant.grant.appNamespace,
  );
  const otherPrincipal = appGrantPrincipal(
    m.rcPrefix,
    otherGrant.grant.grantId,
    otherGrant.grant.appId,
    otherGrant.grant.appNamespace,
  );

  const failDuplicateCreate = async () => {
    throw new Error(`'${existing.name}' already exists`);
  };
  const reqVisible = crypto.randomUUID();
  await expect(
    createControlSession(
      m,
      {
        requestId: reqVisible,
        name: existing.name,
        workspace,
        runtime: 'codex',
        flags: [],
      },
      new AbortController().signal,
      failDuplicateCreate,
      async () => undefined,
      undefined,
      visiblePrincipal,
    ),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
    message: "Session 'taken-session' already exists",
  });

  // Idempotent retry of the same failed requestId also returns the visible duplicate-name reason.
  await expect(
    createControlSession(
      m,
      {
        requestId: reqVisible,
        name: existing.name,
        workspace,
        runtime: 'codex',
        flags: [],
      },
      new AbortController().signal,
      failDuplicateCreate,
      async () => undefined,
      undefined,
      visiblePrincipal,
    ),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
    message: "Session 'taken-session' already exists",
  });

  // Negative control: out-of-scope App Grant must NOT receive an existence oracle for another namespace's session.
  await expect(
    createControlSession(
      m,
      {
        requestId: crypto.randomUUID(),
        name: existing.name,
        workspace,
        runtime: 'codex',
        flags: [],
      },
      new AbortController().signal,
      failDuplicateCreate,
      async () => undefined,
      undefined,
      otherPrincipal,
    ),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
    message: 'Managed session create failed',
  });
});

test('Codex session.create without modelSelection preserves host default reasoningEffort (positive control)', async () => {
  const f = await createFixture({
    hostConfigEffort: 'ultra',
    threadResponseEffort: 'ultra',
    sessionOverrides: {},
  });
  const conn = new OwnedCodexConnection(f.m, f.s, process.pid);
  try {
    await conn.open(new AbortController().signal);
    const admitted = await conn.admit(true, new AbortController().signal);
    expect(readSelection(f.m, admitted)?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
      effort: 'ultra',
    });
  } finally {
    await conn.close('stopped');
    f.close();
  }
});

test('Codex restart after selection.set cleared effort does not fall back to create-time modelSelection.effort', async () => {
  const f = await createFixture({
    hostConfigEffort: 'medium',
    threadResponseEffort: 'medium',
    sessionOverrides: {
      modelSelection: { provider: 'openai', model: 'model-a', effort: 'high' },
    },
  });
  // Stored selection explicitly cleared `effort` (only model + mode remain).
  await seedNativeSelection(f.m, f.s, {
    runtime: 'codex',
    model: { provider: 'openai', model: 'model-a' },
    mode: 'default',
  });
  const conn = new OwnedCodexConnection(f.m, f.s, process.pid);
  try {
    await conn.open(new AbortController().signal);
    await conn.admit(false, new AbortController().signal);
    const resume = z
      .looseObject({ config: z.record(z.string(), z.unknown()).optional() })
      .optional()
      .parse(f.threadResumeParams[0]);
    expect(resume?.config?.model_reasoning_effort).toBeUndefined();
    expect(readSelection(f.m, f.s)?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
    });
  } finally {
    await conn.close('stopped');
    f.close();
  }
});

test('Codex fork preserves source selection effort over host ultra default even when session.modelSelection omits effort', async () => {
  // Deliberately omit `effort` on `sessionOverrides.modelSelection` so removing
  // `?? fork?.source.selection` from `thread.ts` or `connection.ts` turns this test red.
  const f = await createFixture({
    hostConfigEffort: 'ultra',
    threadResponseEffort: 'ultra',
    sessionOverrides: {
      modelSelection: { provider: 'openai', model: 'model-a' },
    },
  });
  const generation = f.s.registrationGeneration ?? '';
  expect(generation).not.toBe('');
  await prepareNativeFork(f.m, generation, {
    target: managedPeer(f.m.rcPrefix, makeSession({ name: 'parent-fork' })),
    registration: crypto.randomUUID(),
    generation: crypto.randomUUID(),
    nativeId: crypto.randomUUID(),
    turnId: null,
    selection: {
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
      effort: 'low',
    },
  });
  const conn = new OwnedCodexConnection(f.m, f.s, process.pid);
  try {
    await conn.open(new AbortController().signal);
    const admitted = await conn.admit(true, new AbortController().signal);
    expect(f.threadForkParams[0]).toMatchObject({
      config: { model_reasoning_effort: 'low' },
    });
    expect(readSelection(f.m, admitted)?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
      effort: 'low',
    });
  } finally {
    await conn.close('stopped');
    f.close();
  }
});

test('prepareManagedCodexTurn preserves preset effort and blocks host context.reasoningEffort leak when explicit selection or session.modelSelection omits effort', async () => {
  const m = makeMachine({
    stateDir: mkdtempSync(join(tmpdir(), 'stitchmux-turn-policy-')),
  });
  const baseContext = {
    thread: {
      id: crypto.randomUUID(),
      name: null,
      source: 'cli',
      status: { type: 'idle' as const },
      canAcceptDirectInput: true,
      turns: [],
    },
    model: 'model-a',
    modelProvider: 'openai',
    reasoningEffort: 'ultra',
  };
  const controlsWithUndefinedPreset = {
    listSkills: async () => ({ data: [] }),
    listCollaborationModes: async () => ({
      data: [
        { name: 'Default', mode: 'default', model: null },
        { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium' },
      ],
    }),
  };

  // Explicit options with omitted effort must NOT inherit host context.reasoningEffort (`ultra`).
  const explicitNoEffort = await prepareManagedCodexTurn(
    controlsWithUndefinedPreset,
    m,
    makeSession({ agent: 'codex', runtime: 'app-server' }),
    baseContext,
    {
      runtime: 'codex',
      model: { provider: 'openai', model: 'model-a' },
      mode: 'default',
    },
  );
  expect(explicitNoEffort?.collaborationMode?.settings.reasoning_effort).toBeNull();

  // Omitted per-turn `options` on a session created with `modelSelection` (and no effort) must ALSO
  // block host `context.reasoningEffort` (`ultra`), falsifying the `|| session.modelSelection !== undefined` branch.
  const sessionModelNoEffort = await prepareManagedCodexTurn(
    controlsWithUndefinedPreset,
    m,
    makeSession({
      agent: 'codex',
      runtime: 'app-server',
      modelSelection: { provider: 'openai', model: 'model-a' },
      launchRecipe: {
        id: 'default-recipe',
        revision: 'r1',
        digest: 'a'.repeat(64),
        capabilities: [],
        collaborationMode: 'default',
      },
    }),
    baseContext,
  );
  expect(sessionModelNoEffort?.collaborationMode?.settings.reasoning_effort).toBeNull();

  // Defined preset effort (`plan` -> `'medium'`) is preserved.
  const planPreset = await prepareManagedCodexTurn(
    controlsWithUndefinedPreset,
    m,
    makeSession({ agent: 'codex', runtime: 'app-server' }),
    baseContext,
    { runtime: 'codex', model: { provider: 'openai', model: 'model-a' }, mode: 'plan' },
  );
  expect(planPreset?.collaborationMode?.settings.reasoning_effort).toBe('medium');

  // Unselected session (no options, no modelSelection) still falls back to host context.reasoningEffort.
  const hostDefault = await prepareManagedCodexTurn(
    controlsWithUndefinedPreset,
    m,
    makeSession({
      agent: 'codex',
      runtime: 'app-server',
      launchRecipe: {
        id: 'default-recipe',
        revision: 'r1',
        digest: 'a'.repeat(64),
        capabilities: [],
        collaborationMode: 'default',
      },
    }),
    baseContext,
  );
  expect(hostDefault?.collaborationMode?.settings.reasoning_effort).toBe('ultra');
});

test('forkControlSession preserves source selection effort in validated modelSelection, create receipt, and destination session', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-fork-ws-')));
  const m = makeMachine({
    stateDir: mkdtempSync(join(tmpdir(), 'stitchmux-fork-state-')),
  });
  const source = makeSession({
    name: 'codex-fork-source',
    dir: workspace,
    uuid: crypto.randomUUID(),
    agent: 'codex',
    runtime: 'app-server',
    registrationGeneration: crypto.randomUUID(),
    modelSelection: { provider: 'openai', model: 'model-a', effort: 'high' },
  });
  await appendSession(m, source);
  // Active selection changed effort to `'low'` after creation; fork must carry `'low'` end-to-end.
  await seedNativeSelection(m, source, {
    runtime: 'codex',
    model: { provider: 'openai', model: 'model-a' },
    mode: 'default',
    effort: 'low',
  });
  const now = new Date();
  const statusGen = crypto.randomUUID();
  await new OwnedCodexStatusWriter(m, source.name).write({
    protocol: 1,
    provider: 'codex',
    machine: m.rcPrefix,
    session: source.name,
    threadId: source.uuid,
    generation: statusGen,
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: '0.174.0',
    connected: true,
    state: 'idle',
    reason: null,
    turn: null,
    pendingRequests: [],
    events: [],
    nativeSequence: 0,
    nativeItems: [],
    nativeSelection: null,
    observedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 5_000).toISOString(),
  });

  const validated: ModelSelection[] = [];
  const createdSelections: Array<ModelSelection | undefined> = [];
  const requestId = crypto.randomUUID();
  const sourceReg = source.registrationGeneration ?? '';
  const result = await forkControlSession(
    m,
    {
      requestId,
      target: managedPeer(m.rcPrefix, source),
      registrationGeneration: sourceReg,
      generation: statusGen,
      name: 'codex-fork-dest',
    },
    new AbortController().signal,
    undefined,
    async (machine, destination) => {
      createdSelections.push(destination.modelSelection);
      const created = makeSession({
        name: destination.name,
        dir: destination.dir,
        uuid: crypto.randomUUID(),
        agent: 'codex',
        runtime: 'app-server',
        flags: destination.flags,
        registrationGeneration: destination.registrationGeneration,
        modelSelection: destination.modelSelection,
      });
      await appendSession(machine, created);
      return created;
    },
    async (_m, _launch, _ws, selection) => {
      validated.push(selection);
    },
  );
  expect(result.target.session).toBe('codex-fork-dest');
  expect(validated).toEqual([{ provider: 'openai', model: 'model-a', effort: 'low' }]);
  expect(createdSelections).toEqual([
    { provider: 'openai', model: 'model-a', effort: 'low' },
  ]);
  const receipt = loadCreateReceipts(m).find((row) => row.requestId === requestId);
  expect(receipt?.modelSelection).toEqual({
    provider: 'openai',
    model: 'model-a',
    effort: 'low',
  });

  // Negative control: source selection WITHOUT `effort` produces a fork modelSelection omitting `effort`.
  clearSelectionState(m, source);
  await seedNativeSelection(m, source, {
    runtime: 'codex',
    model: { provider: 'openai', model: 'model-a' },
    mode: 'default',
  });
  const reqNoEffort = crypto.randomUUID();
  await forkControlSession(
    m,
    {
      requestId: reqNoEffort,
      target: managedPeer(m.rcPrefix, source),
      registrationGeneration: sourceReg,
      generation: statusGen,
      name: 'codex-fork-dest-no-effort',
    },
    new AbortController().signal,
    undefined,
    async (machine, destination) => {
      createdSelections.push(destination.modelSelection);
      const created = makeSession({
        name: destination.name,
        dir: destination.dir,
        uuid: crypto.randomUUID(),
        agent: 'codex',
        runtime: 'app-server',
        flags: destination.flags,
        registrationGeneration: destination.registrationGeneration,
        modelSelection: destination.modelSelection,
      });
      await appendSession(machine, created);
      return created;
    },
    async (_m, _launch, _ws, selection) => {
      validated.push(selection);
    },
  );
  const receiptNoEffort = loadCreateReceipts(m).find(
    (row) => row.requestId === reqNoEffort,
  );
  expect(receiptNoEffort?.modelSelection).toEqual({
    provider: 'openai',
    model: 'model-a',
  });
  expect('effort' in (receiptNoEffort?.modelSelection ?? {})).toBe(false);
});
