import { describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeDir } from '../src/agent/claude/resume.ts';
import { OwnedCodexProjection } from '../src/agent/codex/owned/projection.ts';
import { OwnedCodexStatusWriter } from '../src/agent/codex/owned/status.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { sessionsPath } from '../src/config/paths.ts';
import { buildControlHandoff } from '../src/context/handoff.ts';
import {
  ControlHandoffReadSchema,
  ControlHandoffResultSchema,
} from '../src/context/handoffSchema.ts';
import { boundedHistoryPage } from '../src/context/history.ts';
import { applyContextCommands, type NativeContextApi } from '../src/context/pump.ts';
import { readControlHandoff } from '../src/control/context.ts';
import { forkControlSession } from '../src/control/fork.ts';
import {
  DEFAULT_APP_GRANT_OPERATIONS,
  issueAppGrant,
} from '../src/control/grants/store.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { readMcpOverlay } from '../src/runtime/mcpOverlay.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { ManagedRuntimeStatusWriter, managedRuntimeRoot } from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import type { ChatPrincipal, Session } from '../src/types.ts';
import { makeMachine, makeSession } from './helpers.ts';

function setupEnv() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-handoff-fork-')));
  const allowedRoot = join(root, 'allowed');
  const outsideRoot = join(root, 'outside');
  const wsA = join(allowedRoot, 'repo-a');
  const wsB = join(allowedRoot, 'worktree-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  const projectsDir = join(root, 'projects');
  mkdirSync(projectsDir, { recursive: true });
  const m = makeMachine({ stateDir: root, projectsDir, rcPrefix: 'host-a' });
  return {
    root,
    allowedRoot,
    outsideRoot,
    wsA,
    wsB,
    projectsDir,
    m,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function writeSessions(m: ReturnType<typeof makeMachine>, list: Session[]) {
  writeFileSync(
    sessionsPath(m),
    `${list.map((row) => JSON.stringify(row)).join('\n')}\n`,
  );
}

describe('RuntimeCapabilities handoffExport & forkWorkspace', () => {
  test('declares handoffExport for all native history runtimes and forkWorkspace for codex only', () => {
    expect(runtimeCapabilities({ agent: 'codex', runtime: 'app-server' })).toMatchObject({
      handoffExport: true,
      fork: true,
      forkWorkspace: true,
    });
    expect(runtimeCapabilities({ agent: 'claude', runtime: 'native' })).toMatchObject({
      handoffExport: true,
      fork: true,
      forkWorkspace: false,
    });
    expect(runtimeCapabilities({ agent: 'opencode', runtime: 'native' })).toMatchObject({
      handoffExport: true,
      fork: true,
      forkWorkspace: false,
    });
    expect(runtimeCapabilities({ agent: 'custom', runtime: 'native' })).toMatchObject({
      handoffExport: true,
      fork: false,
      forkWorkspace: false,
    });
    expect(
      runtimeCapabilities({ agent: 'antigravity', runtime: 'native' }),
    ).toMatchObject({
      handoffExport: true,
      fork: false,
      forkWorkspace: false,
    });
    expect(runtimeCapabilities({ agent: 'claude', runtime: 'tui' })).toMatchObject({
      handoffExport: false,
      fork: false,
      forkWorkspace: false,
    });
    expect(
      runtimeCapabilities({
        agent: 'opencode',
        runtime: 'native',
        sandbox: 'workspace-strict',
      }),
    ).toMatchObject({
      fork: false,
      forkWorkspace: false,
    });
  });

  test('includes context.handoff in DEFAULT_APP_GRANT_OPERATIONS and enforces strict/non-strict schema split', () => {
    expect(DEFAULT_APP_GRANT_OPERATIONS).toContain('context.handoff');
    const target = {
      kind: 'managed' as const,
      source: 'stitchmux' as const,
      machine: 'host-a',
      agent: 'codex' as const,
      session: 'agent-a',
      threadId: crypto.randomUUID(),
    };
    const reg = crypto.randomUUID();
    expect(() =>
      ControlHandoffReadSchema.parse({
        target,
        registrationGeneration: reg,
        unknownField: true,
      }),
    ).toThrow();
    const parsedOutput = ControlHandoffResultSchema.parse({
      target,
      registrationGeneration: reg,
      sourceRuntime: 'codex',
      sourceModel: 'openai/gpt-6',
      workspace: '/tmp/ws',
      messages: [],
      truncatedMessages: 0,
      omittedBytes: 0,
      notTransferred: ['attachments', 'hiddenReasoning', 'internalToolState'],
      exportedAt: new Date().toISOString(),
      futureAdditiveField: 'ignored-safely',
    });
    expect(parsedOutput.sourceRuntime).toBe('codex');
  });
});

describe('context.handoff', () => {
  test('exports Claude tail in chronological order, strips envelopes, excludes thinking/tools, and caps bytes/count', async () => {
    const env = setupEnv();
    try {
      const nativeId = crypto.randomUUID();
      const reg = crypto.randomUUID();
      const s = makeSession({
        name: 'claude-src',
        agent: 'claude',
        runtime: 'native',
        dir: env.wsA,
        uuid: nativeId,
        nativeSession: { runtime: 'claude', id: nativeId, version: '1' },
        registrationGeneration: reg,
        modelSelection: { provider: 'anthropic', model: 'claude-sonnet-5' },
      });
      writeSessions(env.m, [s]);
      const projDir = join(env.projectsDir, encodeDir(env.wsA));
      mkdirSync(projDir, { recursive: true });
      const lines = [
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          timestamp: '2026-12-20T01:00:00.000Z',
          message: {
            role: 'user',
            content: `[application input via host-a:app · application: demo · channel: chat · attributed author: human · id: ${crypto.randomUUID()}] First user question`,
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-1',
          timestamp: '2026-12-20T01:00:01.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'SECRET_HIDDEN_REASONING' },
              {
                type: 'tool_use',
                id: 'tool-1',
                name: 'Bash',
                input: { command: 'cat /secret/env' },
              },
              { type: 'text', text: 'First assistant answer' },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-2',
          timestamp: '2026-12-20T01:00:02.000Z',
          message: { role: 'user', content: 'Second user question' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-2',
          timestamp: '2026-12-20T01:00:03.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Second assistant answer' }],
          },
        }),
      ];
      writeFileSync(join(projDir, `${nativeId}.jsonl`), `${lines.join('\n')}\n`);

      const result = await readControlHandoff(
        env.m,
        {
          target: managedPeer(env.m.rcPrefix, s),
          registrationGeneration: reg,
          maxMessages: 3,
        },
        AbortSignal.timeout(5_000),
      );

      expect(result.sourceRuntime).toBe('claude');
      expect(result.sourceModel).toBe('anthropic/claude-sonnet-5');
      expect(result.workspace).toBe(env.wsA);
      expect(result.notTransferred).toEqual([
        'attachments',
        'hiddenReasoning',
        'internalToolState',
      ]);
      expect(result.truncatedMessages).toBe(1);
      expect(result.messages.map((msg) => [msg.role, msg.text])).toEqual([
        ['assistant', 'First assistant answer'],
        ['user', 'Second user question'],
        ['assistant', 'Second assistant answer'],
      ]);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('SECRET_HIDDEN_REASONING');
      expect(serialized).not.toContain('/secret/env');
      expect(serialized).not.toContain('application input via');
    } finally {
      env.cleanup();
    }
  });

  test('normalizes Codex descending pages into chronological order and refuses TUI sessions', async () => {
    const env = setupEnv();
    try {
      const reg = crypto.randomUUID();
      const s = makeSession({
        name: 'codex-src',
        agent: 'codex',
        runtime: 'app-server',
        dir: env.wsA,
        registrationGeneration: reg,
      });
      privateRuntimeDirectory(managedRuntimeRoot(env.m, s));
      const projection = new OwnedCodexProjection(env.m, s, process.pid);
      projection.reconcile({ type: 'idle' }, 0);
      await new OwnedCodexStatusWriter(env.m, s.name).write(projection.snapshot());
      await seedNativeSelection(env.m, s, {
        runtime: 'codex',
        model: { provider: 'openai', model: 'gpt-6.2-sol' },
        mode: 'default',
      });

      const api: NativeContextApi = {
        async history(query) {
          if (!query.cursor) {
            // Codex newest-first page 1
            return boundedHistoryPage(
              env.m,
              s,
              [
                {
                  turnId: 't2',
                  itemId: 'i4',
                  kind: 'assistant',
                  text: 'Answer 2',
                  omittedBytes: 0,
                  images: [],
                  omittedImages: 0,
                  status: 'completed',
                  tool: null,
                },
                {
                  turnId: 't2',
                  itemId: 'i3',
                  kind: 'user',
                  text: 'Question 2',
                  omittedBytes: 0,
                  images: [],
                  omittedImages: 0,
                  status: 'completed',
                  tool: null,
                },
              ],
              'page-2',
              'more',
            );
          }
          return boundedHistoryPage(
            env.m,
            s,
            [
              {
                turnId: 't1',
                itemId: 'i2',
                kind: 'assistant',
                text: 'Answer 1',
                omittedBytes: 0,
                images: [],
                omittedImages: 0,
                status: 'completed',
                tool: null,
              },
              {
                turnId: 't1',
                itemId: 'i1',
                kind: 'user',
                text: 'Question 1',
                omittedBytes: 0,
                images: [],
                omittedImages: 0,
                status: 'completed',
                tool: null,
              },
            ],
            null,
            'complete',
          );
        },
        compactionMarker: async () => null,
        compact: async () => {},
      };
      const pumpStop = new AbortController();
      const pumpLoop = (async () => {
        while (!pumpStop.signal.aborted) {
          await applyContextCommands(
            env.m,
            s,
            projection.snapshot().generation,
            api,
            pumpStop.signal,
          ).catch(() => {
            // the operation under test reports its own failure
          });
          await Bun.sleep(10);
        }
      })();
      try {
        const result = await buildControlHandoff(
          env.m,
          s,
          {
            target: managedPeer(env.m.rcPrefix, s),
            registrationGeneration: reg,
            maxMessages: 10,
          },
          AbortSignal.timeout(5_000),
        );
        expect(result.sourceModel).toBe('openai/gpt-6.2-sol');
        expect(result.messages.map((msg) => msg.text)).toEqual([
          'Question 1',
          'Answer 1',
          'Question 2',
          'Answer 2',
        ]);
        expect(result.truncatedMessages).toBe(0);
      } finally {
        pumpStop.abort();
        await pumpLoop;
      }

      const tui = makeSession({
        name: 'claude-tui',
        agent: 'claude',
        runtime: 'tui',
        dir: env.wsA,
        registrationGeneration: reg,
      });
      await expect(
        buildControlHandoff(
          env.m,
          tui,
          {
            target: managedPeer(env.m.rcPrefix, tui),
            registrationGeneration: reg,
          },
          AbortSignal.timeout(5_000),
        ),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    } finally {
      env.cleanup();
    }
  });
});

describe('session.fork target workspace & mcpServers', () => {
  async function seedIdleSession(
    env: ReturnType<typeof setupEnv>,
    agent: 'codex' | 'claude' | 'opencode',
    name: string,
  ) {
    const reg = crypto.randomUUID();
    const uuid = crypto.randomUUID();
    const s = makeSession({
      name,
      agent,
      runtime: agent === 'codex' ? 'app-server' : 'native',
      dir: env.wsA,
      uuid,
      ...(agent === 'claude' || agent === 'opencode'
        ? { nativeSession: { runtime: agent, id: uuid, version: '1' } }
        : {}),
      appNamespace: 'demo-app',
      registrationGeneration: reg,
      modelSelection:
        agent === 'codex'
          ? { provider: 'openai', model: 'gpt-6.2-sol' }
          : agent === 'opencode'
            ? { provider: 'openrouter', model: 'anthropic/claude-sonnet-5' }
            : { provider: 'anthropic', model: 'claude-sonnet-5' },
    });
    privateRuntimeDirectory(managedRuntimeRoot(env.m, s));
    const projection = new OwnedCodexProjection(env.m, s, process.pid);
    projection.reconcile({ type: 'idle' }, 0);
    const snap = projection.snapshot();
    if (agent === 'codex') {
      await new OwnedCodexStatusWriter(env.m, s.name).write(snap);
    } else {
      await new ManagedRuntimeStatusWriter(env.m, s).write({
        ...snap,
        provider: agent,
        registrationGeneration: reg,
        nativeSession: s.nativeSession,
      });
    }
    const generation = snap.generation;
    await seedNativeSelection(
      env.m,
      s,
      agent === 'codex'
        ? {
            runtime: 'codex',
            model: { provider: 'openai', model: 'gpt-6.2-sol' },
            mode: 'default',
          }
        : agent === 'opencode'
          ? {
              runtime: 'opencode',
              model: { provider: 'openrouter', model: 'anthropic/claude-sonnet-5' },
            }
          : {
              runtime: 'claude',
              model: { provider: 'anthropic', model: 'claude-sonnet-5' },
            },
    );
    return { session: s, generation, reg };
  }

  test('allows Codex fork into another allowed workspace with mcpServers, enforces idempotency conflict, refuses Claude/OpenCode and symlink escape', async () => {
    const env = setupEnv();
    try {
      const codex = await seedIdleSession(env, 'codex', 'codex-parent');
      const claude = await seedIdleSession(env, 'claude', 'claude-parent');
      const opencode = await seedIdleSession(env, 'opencode', 'opencode-parent');
      writeSessions(env.m, [codex.session, claude.session, opencode.session]);

      const issued = await issueAppGrant(env.m, {
        appId: 'demo-app',
        appNamespace: 'demo-app',
        scope: 'owned-only',
        allowedWorkspaces: [env.allowedRoot],
      });
      const principal: ChatPrincipal = {
        kind: 'app-grant',
        source: 'stitchmux',
        machine: env.m.rcPrefix,
        grantId: issued.grant.grantId,
        appId: issued.grant.appId,
        appNamespace: issued.grant.appNamespace,
      };

      const createdSessions: Session[] = [];
      const fakeCreate: Parameters<typeof forkControlSession>[4] = async (_m, dest) => {
        const created = makeSession({
          name: dest.name,
          agent: dest.agent,
          runtime: dest.runtime,
          dir: dest.dir,
          uuid: crypto.randomUUID(),
          flags: dest.flags,
          modelSelection: dest.modelSelection,
          appNamespace: dest.appNamespace,
          registrationGeneration: dest.registrationGeneration,
        });
        createdSessions.push(created);
        writeSessions(env.m, [codex.session, claude.session, opencode.session, created]);
        return created;
      };

      const requestId = crypto.randomUUID();
      const mcpServers = [
        {
          name: 'demo-mcp',
          type: 'http' as const,
          url: 'http://127.0.0.1:41234/mcp',
          headers: [],
        },
      ];
      const receipt = await forkControlSession(
        env.m,
        {
          target: managedPeer(env.m.rcPrefix, codex.session),
          registrationGeneration: codex.reg,
          generation: codex.generation,
          requestId,
          name: 'codex-worktree-child',
          workspace: env.wsB,
          mcpServers,
        },
        AbortSignal.timeout(10_000),
        principal,
        fakeCreate,
        async () => {},
      );
      expect(receipt.workspace).toBe(env.wsB);
      expect(createdSessions).toHaveLength(1);
      const created = createdSessions[0];
      expect(created?.dir).toBe(env.wsB);
      if (created) {
        expect(readMcpOverlay(env.m, created)).toEqual(mcpServers);
      }

      // OpenCode fork into another workspace must also fail closed with UNSUPPORTED.
      await expect(
        forkControlSession(
          env.m,
          {
            target: managedPeer(env.m.rcPrefix, opencode.session),
            registrationGeneration: opencode.reg,
            generation: opencode.generation,
            requestId: crypto.randomUUID(),
            name: 'opencode-worktree-child',
            workspace: env.wsB,
          },
          AbortSignal.timeout(10_000),
          principal,
          fakeCreate,
          async () => {},
        ),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

      // Reusing requestId with a different workspace must fail with IDEMPOTENCY_CONFLICT.
      await expect(
        forkControlSession(
          env.m,
          {
            target: managedPeer(env.m.rcPrefix, codex.session),
            registrationGeneration: codex.reg,
            generation: codex.generation,
            requestId,
            name: 'codex-worktree-child',
            workspace: env.wsA,
            mcpServers,
          },
          AbortSignal.timeout(10_000),
          principal,
          fakeCreate,
          async () => {},
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

      // Claude fork into another workspace must fail closed with UNSUPPORTED.
      await expect(
        forkControlSession(
          env.m,
          {
            target: managedPeer(env.m.rcPrefix, claude.session),
            registrationGeneration: claude.reg,
            generation: claude.generation,
            requestId: crypto.randomUUID(),
            name: 'claude-worktree-child',
            workspace: env.wsB,
          },
          AbortSignal.timeout(10_000),
          principal,
          fakeCreate,
          async () => {},
        ),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

      // Symlink inside allowedRoot escaping to outsideRoot must fail with FORBIDDEN.
      const escapeLink = join(env.allowedRoot, 'escape-link');
      symlinkSync(env.outsideRoot, escapeLink);
      await expect(
        forkControlSession(
          env.m,
          {
            target: managedPeer(env.m.rcPrefix, codex.session),
            registrationGeneration: codex.reg,
            generation: codex.generation,
            requestId: crypto.randomUUID(),
            name: 'codex-escape-child',
            workspace: escapeLink,
          },
          AbortSignal.timeout(10_000),
          principal,
          fakeCreate,
          async () => {},
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Non-existent workspace fails with INVALID_WORKSPACE.
      await expect(
        forkControlSession(
          env.m,
          {
            target: managedPeer(env.m.rcPrefix, codex.session),
            registrationGeneration: codex.reg,
            generation: codex.generation,
            requestId: crypto.randomUUID(),
            name: 'codex-missing-child',
            workspace: join(env.allowedRoot, 'does-not-exist'),
          },
          AbortSignal.timeout(10_000),
          principal,
          fakeCreate,
          async () => {},
        ),
      ).rejects.toMatchObject({ code: 'INVALID_WORKSPACE' });
    } finally {
      env.cleanup();
    }
  });
});
