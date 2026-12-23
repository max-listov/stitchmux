import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { antigravitySummariesDbPath } from '../src/agent/antigravity/subagentDb.ts';
import {
  antigravityChildTranscriptPath,
  checkAntigravitySleepChildren,
} from '../src/agent/antigravity/subagents.ts';
import { antigravityTranscriptPath } from '../src/agent/antigravity/transcript.ts';
import { claudeSdkDriverConfig } from '../src/agent/claude/native/driver.ts';
import { encodeDir } from '../src/agent/claude/resume.ts';
import { computeStamp } from '../src/agent/launch/launchStamp.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { sessionsPath } from '../src/config/paths.ts';
import { createReceiptsPath } from '../src/control/createReceipts.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import { DelegationSchema } from '../src/delegation/schema.ts';
import { discoverAntigravity } from '../src/external/antigravity.ts';
import {
  readExternalContent,
  readExternalContentCapabilities,
} from '../src/external/content.ts';
import { discoverExternal, discoverOne } from '../src/external/discover.ts';
import { ExternalSessionSchema } from '../src/external/sessionSchema.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import {
  applyOpenCodeMcpOverlayEnv,
  buildCodexMcpOverlay,
  mcpOverlayPath,
  mergeMcpServers,
  migrateMcpOverlay,
  readMcpOverlay,
  writeMcpOverlay,
} from '../src/runtime/mcpOverlay.ts';
import { SessionMcpServersSchema } from '../src/runtime/mcpOverlaySchema.ts';
import { readRuntimeOwnership } from '../src/runtime/ownership.ts';
import {
  ManagedRuntimeStatusWriter,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { stopSessionHost } from '../src/session/host.ts';
import { appendSession, writeSessionsUnlocked } from '../src/session/registry.ts';
import {
  computeIdleAnchorMs,
  sleepIdleSessions,
} from '../src/session/sleep/autoSleep.ts';
import { loadDeclaredMcpSpecs } from '../src/session/sleep/mcpSpecs.ts';
import { sleepSession } from '../src/session/sleep/operations.ts';
import { idleProof } from '../src/session/sleep/proof.ts';
import { readSleep, sleepBlocksStart, writeSleep } from '../src/session/sleep/store.ts';
import { wakeSession } from '../src/session/sleep/wake.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { makeMachine, makeSession } from './helpers.ts';

const dirs: string[] = [];
const children: { pid: number; kill: () => void; exited: Promise<number | null> }[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(`/tmp/${prefix}`));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited.catch(() => undefined);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSummariesTable(db: Database): void {
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL DEFAULT "",
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      not_fully_idle numeric NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT 0
    );
  `);
}

function patchFixtureToRecordMcp(binPath: string, logPath: string): void {
  const original = readFileSync(binPath, 'utf8');
  const patched = original
    .replace(
      `  if (method === 'session/new') {`,
      `  if (method === 'session/new') {
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method, sessionId: state.sessionId, mcpServers: params.mcpServers ?? [] }) + '\\n');`,
    )
    .replace(
      `  if (method === 'session/resume' || method === 'session/load') {`,
      `  if (method === 'session/resume' || method === 'session/load') {
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method, sessionId: params.sessionId, mcpServers: params.mcpServers ?? [] }) + '\\n');`,
    );
  writeFileSync(binPath, patched, 'utf8');
  chmodSync(binPath, 0o755);
}

describe('Part 1: per-session MCP overlay (0o600, isolation, zero leakage, delegation refusal, wake rotation)', () => {
  test('schema bounds, duplicate rejection, 0o600 storage, merge precedence, and security guards', async () => {
    const root = tempDir('stitchmux-mcp-overlay-unit-');
    const m = makeMachine({ stateDir: join(root, 'state'), rcPrefix: 'host-a' });
    const s = makeSession({
      name: 'agy-overlay',
      agent: 'antigravity',
      runtime: 'native',
      dir: root,
      registrationGeneration: crypto.randomUUID(),
    });

    // Reject duplicate names and non-http(s) URLs.
    expect(
      SessionMcpServersSchema.safeParse([
        { type: 'http', name: 'dup', url: 'https://example.invalid/a' },
        { type: 'sse', name: 'dup', url: 'https://example.invalid/b' },
      ]).success,
    ).toBe(false);
    expect(
      SessionMcpServersSchema.safeParse([
        { type: 'http', name: 'bad-scheme', url: 'file:///etc/passwd' },
      ]).success,
    ).toBe(false);

    // Write overlay atomically with 0o600 permissions.
    const written = await writeMcpOverlay(m, s, [
      {
        type: 'http',
        name: 'shared',
        url: 'https://space-a.example.invalid/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer token-alpha-1' }],
      },
      {
        name: 'local-stdio',
        command: '/usr/local/bin/space-mcp',
        args: ['--stdio'],
        env: [{ name: 'API_KEY', value: 'stdio-secret-1' }],
      },
    ]);
    expect(written).toHaveLength(2);
    const file = mcpOverlayPath(m, s);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readMcpOverlay(m, s)).toEqual(written);

    // Merge host defaults + overlay by name (overlay wins on conflict; host defaults preserved).
    const merged = mergeMcpServers(
      [
        {
          type: 'http',
          name: 'shared',
          url: 'https://host-default.example.invalid/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer host-token' }],
        },
        {
          type: 'http',
          name: 'host-only',
          url: 'https://host-only.example.invalid/mcp',
          headers: [],
        },
      ],
      written,
    );
    expect(merged.map((entry) => entry.name)).toEqual([
      'shared',
      'host-only',
      'local-stdio',
    ]);
    expect(merged[0]).toMatchObject({
      type: 'http',
      name: 'shared',
      url: 'https://space-a.example.invalid/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer token-alpha-1' }],
    });

    // Wrong registrationGeneration is refused with IDENTITY_MISMATCH.
    expect(() =>
      readMcpOverlay(m, { ...s, registrationGeneration: crypto.randomUUID() }),
    ).toThrow(/another registration/i);

    // Permissive mode (0o644) is refused fail-closed.
    chmodSync(file, 0o644);
    expect(() => readMcpOverlay(m, s)).toThrow();
    chmodSync(file, 0o600);

    // Symlinked overlay is refused fail-closed.
    const target = join(root, 'outside.json');
    writeFileSync(target, readFileSync(file, 'utf8'), { mode: 0o600 });
    rmSync(file);
    symlinkSync(target, file);
    expect(() => readMcpOverlay(m, s)).toThrow();
  });

  test('two sessions get isolated mcp-overlay.json with zero secret leakage into registry, receipts, stamp or status', async () => {
    const f = antigravityFixture();
    dirs.push(f.dir);
    const mcpLog = join(f.dir, 'mcp-received.jsonl');
    patchFixtureToRecordMcp(f.binPath, mcpLog);

    const m: MachineConfig = {
      ...f.m,
      antigravityMcpServers: [
        {
          type: 'http',
          name: 'host-base',
          url: 'https://host-base.example.invalid/mcp',
          headers: [],
        },
        {
          type: 'http',
          name: 'space-mcp',
          url: 'https://host-override-target.example.invalid/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer host-default-token' }],
        },
      ],
    };

    const tokenA = 'SECRET_SPACE_TOKEN_ALPHA_9001';
    const tokenB = 'SECRET_SPACE_TOKEN_BETA_9002';
    const urlA = 'https://space-alpha.example.invalid/mcp';
    const urlB = 'https://space-beta.example.invalid/mcp';

    const makeMockCreate =
      () =>
      async (
        machine: MachineConfig,
        input: Parameters<typeof createControlSession>[3] extends
          | ((...a: infer P) => unknown)
          | undefined
          ? P[1]
          : never,
      ) => {
        const created = makeSession({
          name: input.name,
          dir: input.dir,
          agent: input.agent,
          runtime: input.runtime ?? 'native',
          uuid: input.registrationGeneration ?? crypto.randomUUID(),
          registrationGeneration: input.registrationGeneration,
          nativeSession: {
            runtime: 'antigravity',
            id:
              input.name === 'space-a'
                ? '11111111-1111-4111-8111-111111111111'
                : '22222222-2222-4222-8222-222222222222',
            version: '1.5.14',
          },
        });
        await appendSession(machine, created);
        return created;
      };

    const reqA = crypto.randomUUID();
    const receiptA = await createControlSession(
      m,
      {
        runtime: 'antigravity',
        requestId: reqA,
        name: 'space-a',
        workspace: f.workspace,
        flags: [],
        mcpServers: [
          {
            type: 'http',
            name: 'space-mcp',
            url: urlA,
            headers: [{ name: 'Authorization', value: `Bearer ${tokenA}` }],
          },
        ],
      },
      new AbortController().signal,
      makeMockCreate(),
    );

    const reqB = crypto.randomUUID();
    const receiptB = await createControlSession(
      m,
      {
        runtime: 'antigravity',
        requestId: reqB,
        name: 'space-b',
        workspace: f.workspace,
        flags: [],
        mcpServers: [
          {
            type: 'sse',
            name: 'space-mcp',
            url: urlB,
            headers: [{ name: 'Authorization', value: `Bearer ${tokenB}` }],
          },
        ],
      },
      new AbortController().signal,
      makeMockCreate(),
    );

    // Retry with identical mcpServers succeeds as duplicate; changing token with same requestId conflicts!
    const retryA = await createControlSession(
      m,
      {
        runtime: 'antigravity',
        requestId: reqA,
        name: 'space-a',
        workspace: f.workspace,
        flags: [],
        mcpServers: [
          {
            type: 'http',
            name: 'space-mcp',
            url: urlA,
            headers: [{ name: 'Authorization', value: `Bearer ${tokenA}` }],
          },
        ],
      },
      new AbortController().signal,
      makeMockCreate(),
    );
    expect(retryA.duplicate).toBe(true);

    await expect(
      createControlSession(
        m,
        {
          runtime: 'antigravity',
          requestId: reqA,
          name: 'space-a',
          workspace: f.workspace,
          flags: [],
          mcpServers: [
            {
              type: 'http',
              name: 'space-mcp',
              url: urlA,
              headers: [{ name: 'Authorization', value: 'Bearer DIFFERENT_TOKEN' }],
            },
          ],
        },
        new AbortController().signal,
        makeMockCreate(),
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // Load both sessions and launch two AntigravityOwner instances against the fake ACP script.
    const sessionA = makeSession({
      name: 'space-a',
      dir: f.workspace,
      agent: 'antigravity',
      runtime: 'native',
      uuid: receiptA.target.threadId,
      registrationGeneration: receiptA.registrationGeneration,
    });
    const sessionB = makeSession({
      name: 'space-b',
      dir: f.workspace,
      agent: 'antigravity',
      runtime: 'native',
      uuid: receiptB.target.threadId,
      registrationGeneration: receiptB.registrationGeneration,
    });

    expect(statSync(mcpOverlayPath(m, sessionA)).mode & 0o777).toBe(0o600);
    expect(statSync(mcpOverlayPath(m, sessionB)).mode & 0o777).toBe(0o600);

    const ownerA = new AntigravityOwner(m, sessionA, async () => {});
    const ownerB = new AntigravityOwner(m, sessionB, async () => {});
    try {
      await ownerA.open();
      await ownerB.open();
    } finally {
      await ownerA.close();
      await ownerB.close();
    }

    const received = readFileSync(mcpLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) =>
        z
          .looseObject({
            mcpServers: z.array(
              z.looseObject({
                name: z.string(),
                url: z.string().optional(),
                headers: z
                  .array(z.looseObject({ name: z.string(), value: z.string() }))
                  .optional(),
              }),
            ),
          })
          .parse(JSON.parse(line)),
      );
    expect(received).toHaveLength(2);
    expect(received[0]?.mcpServers.map((s) => s.name)).toEqual([
      'host-base',
      'space-mcp',
    ]);
    expect(received[0]?.mcpServers[1]).toMatchObject({
      name: 'space-mcp',
      url: urlA,
      headers: [{ name: 'Authorization', value: `Bearer ${tokenA}` }],
    });
    expect(received[1]?.mcpServers.map((s) => s.name)).toEqual([
      'host-base',
      'space-mcp',
    ]);
    expect(received[1]?.mcpServers[1]).toMatchObject({
      name: 'space-mcp',
      url: urlB,
      headers: [{ name: 'Authorization', value: `Bearer ${tokenB}` }],
    });

    // Zero secret leakage in sessions.jsonl, create-requests.json, receipts, launch stamp, or acp argv!
    const sessionsBlob = readFileSync(sessionsPath(m), 'utf8');
    const receiptsBlob = readFileSync(createReceiptsPath(m), 'utf8');
    const argvBlob = readFileSync(join(f.dir, 'acp-spawns.log'), 'utf8');
    const stampA = JSON.stringify(computeStamp(sessionA, m, '/usr/local/bin/stitchmux'));
    const statusA = JSON.stringify(readManagedRuntimeStatus(m, ownerA.identity));
    const publicOutputs = [
      sessionsBlob,
      receiptsBlob,
      argvBlob,
      stampA,
      statusA,
      JSON.stringify(receiptA),
      JSON.stringify(receiptB),
    ].join('\n');
    for (const secret of [tokenA, tokenB, urlA, urlB]) {
      expect(publicOutputs).not.toContain(secret);
    }
  });

  test('delegated sessions refuse caller-supplied mcpServers on create and wake; non-native runtimes refuse UNSUPPORTED', async () => {
    const root = tempDir('stitchmux-mcp-refusal-');
    const m = makeMachine({ stateDir: join(root, 'state'), rcPrefix: 'host-a' });
    const parent = makeSession({
      name: 'parent',
      dir: root,
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [parent]);

    // 1. Delegated create refuses with FORBIDDEN.
    await expect(
      createControlSession(
        m,
        {
          runtime: 'claude',
          mode: 'native',
          requestId: crypto.randomUUID(),
          name: 'delegated-child',
          workspace: root,
          flags: [],
          delegation: {
            parent: {
              target: managedPeer(m.rcPrefix, parent),
              registrationGeneration: parent.registrationGeneration ?? '',
            },
            policy: {
              access: 'read-only',
              readScope: 'host',
              workspace: root,
              network: false,
            },
          },
          mcpServers: [
            { type: 'http', name: 'forbidden', url: 'https://example.invalid/mcp' },
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 2. Non-native TUI create refuses with UNSUPPORTED.
    await expect(
      createControlSession(
        m,
        {
          runtime: 'claude',
          mode: 'tui',
          requestId: crypto.randomUUID(),
          name: 'tui-claude',
          workspace: root,
          flags: [],
          mcpServers: [{ type: 'http', name: 'bad', url: 'https://example.invalid/mcp' }],
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    // 3. Delegated wake refuses with FORBIDDEN.
    const delegation = DelegationSchema.parse({
      parent: {
        target: managedPeer(m.rcPrefix, parent),
        registrationGeneration: parent.registrationGeneration ?? '',
      },
      policy: { access: 'read-only', readScope: 'host', workspace: root, network: false },
      requestId: crypto.randomUUID(),
      policyDigest: 'a'.repeat(64),
    });
    const delegatedChild = makeSession({
      name: 'delegated-sleep',
      dir: root,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: crypto.randomUUID(),
      delegation,
    });
    await appendSession(m, delegatedChild);
    await expect(
      wakeSession(
        m,
        {
          target: managedPeer(m.rcPrefix, delegatedChild),
          registrationGeneration: delegatedChild.registrationGeneration ?? '',
          operationId: crypto.randomUUID(),
          mcpServers: [
            { type: 'http', name: 'forbidden', url: 'https://example.invalid/mcp' },
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('Claude native, Codex (env-only bearer/header vars + migrate), and OpenCode wire mcp-overlay.json cleanly', async () => {
    const root = tempDir('stitchmux-mcp-runtimes-');
    const m = makeMachine({ stateDir: join(root, 'state'), rcPrefix: 'host-a' });
    const gen = crypto.randomUUID();
    const claudeSession = makeSession({
      name: 'claude-native-mcp',
      dir: root,
      agent: 'claude',
      runtime: 'native',
      registrationGeneration: gen,
      nativeSession: { runtime: 'claude', id: gen, version: '2.0.0' },
    });
    const overlayServers = await writeMcpOverlay(m, claudeSession, [
      {
        type: 'http',
        name: 'space-http',
        url: 'https://mcp.example.invalid/rpc',
        headers: [
          { name: 'Authorization', value: 'Bearer bearer-tok-secret' },
          { name: 'X-Space-Id', value: 'space-42-secret' },
        ],
      },
      {
        name: 'space-stdio',
        command: '/usr/local/bin/tool-mcp',
        args: ['--flag'],
        env: [{ name: 'TOOL_KEY', value: 'tool-secret' }],
      },
    ]);

    // Claude native driver config receives merged overlay servers when non-delegated.
    const cfg = claudeSdkDriverConfig({
      m,
      session: claudeSession,
      sdk: {
        query: () => {
          throw new Error('unused');
        },
      },
    });
    expect(cfg.mcpServers).toEqual({
      'space-http': {
        type: 'http',
        url: 'https://mcp.example.invalid/rpc',
        headers: {
          Authorization: 'Bearer bearer-tok-secret',
          'X-Space-Id': 'space-42-secret',
        },
      },
      'space-stdio': {
        type: 'stdio',
        command: '/usr/local/bin/tool-mcp',
        args: ['--flag'],
        env: { TOOL_KEY: 'tool-secret' },
      },
    });

    // Codex adapter injects bearer, custom headers, AND non-colliding stdio env vars via process env,
    // never writing raw credentials into config.mcp_servers!
    const codex = buildCodexMcpOverlay(overlayServers);
    const configJson = JSON.stringify(codex.mcpServers);
    expect(configJson).not.toContain('bearer-tok-secret');
    expect(configJson).not.toContain('space-42-secret');
    expect(configJson).not.toContain('tool-secret');
    expect(codex.mcpServers['space-http']).toEqual({
      url: 'https://mcp.example.invalid/rpc',
      enabled: true,
      bearer_token_env_var: 'STITCHMUX_MCP_BEARER_0',
      env_http_headers: { 'X-Space-Id': 'STITCHMUX_MCP_HEADER_0_1' },
    });
    expect(codex.mcpServers['space-stdio']).toEqual({
      command: '/usr/local/bin/tool-mcp',
      args: ['--flag'],
      enabled: true,
      env_vars: ['TOOL_KEY'],
    });
    expect(codex.env).toEqual({
      STITCHMUX_MCP_BEARER_0: 'bearer-tok-secret',
      STITCHMUX_MCP_HEADER_0_1: 'space-42-secret',
      TOOL_KEY: 'tool-secret',
    });

    // Codex provisional-to-promoted UUID migration moves mcp-overlay.json atomically and removes provisional.
    const provisional = makeSession({
      name: 'codex-migrate',
      dir: root,
      agent: 'codex',
      runtime: 'app-server',
      uuid: gen,
      registrationGeneration: gen,
    });
    const promoted = { ...provisional, uuid: crypto.randomUUID() };
    await writeMcpOverlay(m, provisional, overlayServers);
    expect(await migrateMcpOverlay(m, provisional, promoted)).toBe(true);
    expect(existsSync(mcpOverlayPath(m, provisional))).toBe(false);
    expect(readMcpOverlay(m, promoted)).toEqual(overlayServers);

    // OpenCode adapter merges into OPENCODE_CONFIG_CONTENT preserving existing keys.
    const ocEnv: Record<string, string> = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        theme: 'dark',
        mcp: { existing: { type: 'remote', url: 'https://old.example.invalid' } },
      }),
    };
    applyOpenCodeMcpOverlayEnv(ocEnv, overlayServers);
    const parsedOc = z
      .looseObject({ theme: z.string(), mcp: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(ocEnv.OPENCODE_CONFIG_CONTENT ?? '{}'));
    expect(parsedOc.theme).toBe('dark');
    expect(parsedOc.mcp.existing).toEqual({
      type: 'remote',
      url: 'https://old.example.invalid',
    });
    expect(parsedOc.mcp['space-http']).toEqual({
      type: 'remote',
      url: 'https://mcp.example.invalid/rpc',
      headers: {
        Authorization: 'Bearer bearer-tok-secret',
        'X-Space-Id': 'space-42-secret',
      },
      oauth: false,
      enabled: true,
    });
    expect(parsedOc.mcp['space-stdio']).toEqual({
      type: 'local',
      command: ['/usr/local/bin/tool-mcp', '--flag'],
      environment: { TOOL_KEY: 'tool-secret' },
      enabled: true,
    });
  });
});

describe('Part 2: Antigravity sleep/wake without tmux, owned-children fail-closed guard, and idle anchor', () => {
  test('Antigravity advertises sleep, records real providerPid + ownership, enforces WAL not_fully_idle/running/corrupt guards, sleeps cleanly, and rotates MCP on wake', async () => {
    expect(runtimeCapabilities({ agent: 'antigravity', runtime: 'native' }).sleep).toBe(
      true,
    );

    const f = antigravityFixture();
    dirs.push(f.dir);
    const mcpLog = join(f.dir, 'mcp-wake.jsonl');
    patchFixtureToRecordMcp(f.binPath, mcpLog);

    const nativeId = '11111111-1111-4111-8111-111111111111';
    const childSubagentId = '22222222-2222-4222-8222-222222222222';
    const session: Session = {
      ...f.session,
      nativeSession: { runtime: 'antigravity', id: nativeId, version: '1.5.14' },
    };
    const m: MachineConfig = {
      ...f.m,
      antigravityMcpServers: [
        {
          name: 'host-stdio',
          command: '/usr/local/bin/host-mcp',
          args: ['--host'],
          env: [],
        },
      ],
    };
    await writeSessionsUnlocked(m, [session]);
    await writeMcpOverlay(m, session, [
      {
        type: 'http',
        name: 'space-mcp',
        url: 'https://v1.example.invalid/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer v1-token' }],
      },
      {
        name: 'overlay-stdio',
        command: '/usr/local/bin/overlay-mcp',
        args: ['--overlay'],
      },
    ]);

    // loadDeclaredMcpSpecs includes BOTH antigravityMcpServers AND mcp-overlay.json stdio specs!
    const declaredSpecs = loadDeclaredMcpSpecs(session, m);
    expect(declaredSpecs).toContainEqual({
      name: 'host-stdio',
      command: '/usr/local/bin/host-mcp',
      args: ['--host'],
    });
    expect(declaredSpecs).toContainEqual({
      name: 'overlay-stdio',
      command: '/usr/local/bin/overlay-mcp',
      args: ['--overlay'],
    });

    // Spawn a real Antigravity owner process (NO tmux!) running `runAntigravityProcess`.
    const runnerScript = join(f.dir, 'run-agy-owner.ts');
    writeFileSync(
      runnerScript,
      `import { readFileSync } from 'node:fs';
import { runAntigravityProcess } from ${JSON.stringify(join(import.meta.dir, '../src/agent/antigravity/process.ts'))};
const { m, session } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
await runAntigravityProcess(m, session);
`,
    );
    const inputJson = join(f.dir, 'owner-input.json');
    writeFileSync(inputJson, JSON.stringify({ m, session }), { mode: 0o600 });
    // Spawn in its own process group (`detached: true`, matching DirectSessionHost) so
    // `idleProof`'s pgid scan never sweeps unrelated test-runner / `ps` children in this shard.
    const rawOwner: ChildProcess = nodeSpawn(
      process.execPath,
      [runnerScript, inputJson],
      {
        cwd: f.workspace,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const ownerExited = new Promise<number | null>((resolve) => {
      rawOwner.once('exit', (code) => resolve(code));
    });
    const ownerProc = {
      pid: rawOwner.pid ?? -1,
      exited: ownerExited,
      kill: () => {
        if (rawOwner.exitCode !== null || rawOwner.pid === undefined) return;
        try {
          process.kill(-rawOwner.pid, 'SIGTERM');
        } catch {
          rawOwner.kill('SIGTERM');
        }
      },
    };
    children.push(ownerProc);

    // Wait for live snapshot + real providerPid + ownership file.
    const readyDeadline = Date.now() + 10_000;
    while (Date.now() < readyDeadline) {
      const read = readManagedRuntimeStatus(m, session);
      if (
        read.status === 'live' &&
        read.snapshot?.state === 'idle' &&
        readRuntimeOwnership(m, session) !== null
      ) {
        break;
      }
      await Bun.sleep(50);
    }
    const liveRead = readManagedRuntimeStatus(m, session);
    expect(liveRead.status).toBe('live');
    expect(liveRead.snapshot?.pid).toBe(ownerProc.pid);
    expect(liveRead.snapshot?.providerPid).toBeDefined();
    expect(liveRead.snapshot?.providerPid).not.toBe(ownerProc.pid);
    const ownership = readRuntimeOwnership(m, session);
    expect(ownership?.owner.pid).toBe(ownerProc.pid);
    expect(ownership?.provider.pid).toBe(liveRead.snapshot?.providerPid);

    // Create WAL-mode conversation_summaries.db and test all 3 fail-closed subagent guards!
    const dbPath = antigravitySummariesDbPath(f.dataDir);
    const db = new Database(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    createSummariesTable(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const upsertRow = db.query(`
      INSERT OR REPLACE INTO conversation_summaries (
        conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, killed, last_modified_time
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    `);

    // 1. Negative control: parent `not_fully_idle = 1` in active WAL -> refuses with `owned-children`!
    upsertRow.run(
      nativeId,
      '',
      0,
      'CASCADE_RUN_STATUS_IDLE',
      1,
      0,
      '2026-11-28T04:00:00Z',
    );
    const proofNotIdle = await idleProof(m, session);
    expect(proofNotIdle.eligible).toBe(false);
    expect(proofNotIdle.reason).toBe('owned-children');

    // 2. Negative control: parent idle (`not_fully_idle = 0`) but child subagent RUNNING -> refuses with `owned-children`!
    upsertRow.run(
      nativeId,
      '',
      0,
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      '2026-11-28T04:00:01Z',
    );
    upsertRow.run(
      childSubagentId,
      nativeId,
      1,
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      '2026-11-28T04:00:02Z',
    );
    const proofRunningChild = await idleProof(m, session);
    expect(proofRunningChild.eligible).toBe(false);
    expect(proofRunningChild.reason).toBe('owned-children');

    // 3. Mark child idle -> idleProof succeeds (`eligible: true`) and revision changes, even if the
    // owner's cached status snapshot still carries a stale `working` row for that same child!
    upsertRow.run(
      childSubagentId,
      nativeId,
      1,
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      '2026-11-28T04:00:03Z',
    );
    expect(
      checkAntigravitySleepChildren(m, session, [
        {
          conversationId: childSubagentId,
          parentSessionId: nativeId,
          role: 'worker',
          typeName: 'self',
          agentName: 'worker',
          state: 'working',
          stepCount: 1,
          nestingDepth: 1,
          directInput: false,
        },
      ]),
    ).toMatchObject({ blocked: false, count: 0 });
    expect(
      checkAntigravitySleepChildren(m, session, [
        {
          conversationId: '33333333-3333-4333-8333-333333333333',
          parentSessionId: nativeId,
          role: 'unflushed',
          typeName: 'self',
          agentName: 'unflushed',
          state: 'working',
          stepCount: 1,
          nestingDepth: 1,
          directInput: false,
        },
      ]),
    ).toMatchObject({ blocked: true, count: 1 });
    const proofClean = await idleProof(m, session);
    expect(proofClean.eligible).toBe(true);
    expect(proofClean.reason).toBeNull();
    expect(proofClean.revision).not.toBe(proofRunningChild.revision);
    db.close();

    // 4. Negative control: corrupt existing DB on disk -> fails closed with `owned-children`!
    const dbBackup = readFileSync(dbPath);
    writeFileSync(dbPath, 'not-a-valid-sqlite-database');
    const proofCorruptDb = await idleProof(m, session);
    expect(proofCorruptDb.eligible).toBe(false);
    expect(proofCorruptDb.reason).toBe('owned-children');
    expect(proofCorruptDb.children).toBeNull();
    writeFileSync(dbPath, dbBackup);

    // 5. Real sleepSession (forcePolicy: true, ZERO tmux!) -> ownerShouldSleep exits 0 cleanly!
    const proofBeforeSleep = await idleProof(m, session);
    expect(proofBeforeSleep.eligible).toBe(true);
    const sleepReceipt = await sleepSession(
      m,
      {
        target: managedPeer(m.rcPrefix, session),
        registrationGeneration: session.registrationGeneration ?? '',
        operationId: crypto.randomUUID(),
        revision: proofBeforeSleep.revision,
        forcePolicy: true,
      },
      new AbortController().signal,
    );
    expect(sleepReceipt).toMatchObject({
      state: 'sleeping',
      release: 'processReleased',
      nativeId,
      duplicate: false,
    });
    expect(await ownerProc.exited).toBe(0);
    expect(readSleep(m, session)?.phase).toBe('sleeping');
    expect(sleepBlocksStart(m, session)).toBe(true);

    // 6. Verify sleepBlocksStart blocks input dispatch even if an owner runs while sleep is active,
    // and verify wakeSession rotates mcp-overlay.json BEFORE startSession runs!
    const rotatedOverlay = [
      {
        type: 'http' as const,
        name: 'space-mcp',
        url: 'https://v2-rotated.example.invalid/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer v2-rotated-token' }],
      },
    ];
    // Run wakeSession against an isolated fixture config whose antigravityBin is missing so
    // the detached `_run` exits immediately AFTER mcp-overlay.json was written inside
    // withNativeAdmission — never touching a host-installed `agy` binary or real auth directory.
    const wakeOpId = crypto.randomUUID();
    const isolatedConfigPath = join(f.dir, 'wake-fail-machine.json');
    writeFileSync(
      isolatedConfigPath,
      JSON.stringify({
        ...m,
        antigravityBin: '/nonexistent/agy',
        antigravityDataDir: f.dataDir,
      }),
    );
    const prevConfig = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = isolatedConfigPath;
    try {
      await expect(
        wakeSession(
          m,
          {
            target: managedPeer(m.rcPrefix, session),
            registrationGeneration: session.registrationGeneration ?? '',
            operationId: wakeOpId,
            mcpServers: rotatedOverlay,
          },
          AbortSignal.timeout(15_000),
        ),
      ).rejects.toMatchObject({ code: 'SESSION_BLOCKED' });
    } finally {
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
      await stopSessionHost(m, session.name).catch(() => undefined);
    }

    // Retrying the same wake operationId with DIFFERENT mcpServers MUST fail with IDEMPOTENCY_CONFLICT!
    await expect(
      wakeSession(
        m,
        {
          target: managedPeer(m.rcPrefix, session),
          registrationGeneration: session.registrationGeneration ?? '',
          operationId: wakeOpId,
          mcpServers: [
            {
              type: 'http',
              name: 'space-mcp',
              url: 'https://v3-conflicting.example.invalid/mcp',
              headers: [{ name: 'Authorization', value: 'Bearer v3-token' }],
            },
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // mcp-overlay.json was rotated BEFORE startSession was attempted!
    expect(readMcpOverlay(m, session)).toEqual(rotatedOverlay);
    expect(statSync(mcpOverlayPath(m, session)).mode & 0o777).toBe(0o600);

    // Clear sleep record to awake and verify wakeSession with mcpServers refuses NOT_SLEEPING!
    const currentSleep = readSleep(m, session);
    if (currentSleep !== null) {
      await writeSleep(m, session, { ...currentSleep, phase: 'awake' });
    }
    await expect(
      wakeSession(
        m,
        {
          target: managedPeer(m.rcPrefix, session),
          registrationGeneration: session.registrationGeneration ?? '',
          operationId: crypto.randomUUID(),
          mcpServers: rotatedOverlay,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'NOT_SLEEPING' });
    const resumedOwner = new AntigravityOwner(m, session, async () => {});
    try {
      await resumedOwner.open();
      expect(resumedOwner.identity.nativeSession?.id).toBe(nativeId);

      // Verify sleepBlocksStart blocks applyInput when sleep is requested.
      if (currentSleep !== null) {
        await writeSleep(m, session, { ...currentSleep, phase: 'requested' });
      }
      const blockedTurnId = crypto.randomUUID();
      await writeRuntimeInput(m, session, {
        messageId: blockedTurnId,
        nativeId: blockedTurnId,
        text: 'SHOULD_NOT_DISPATCH_WHILE_SLEEPING',
        phase: 'queued',
      });
      await resumedOwner.tick();
      expect(readManagedRuntimeStatus(m, session).snapshot?.turn).toBeNull();
    } finally {
      await resumedOwner.close();
    }

    const mcpEvents = readFileSync(mcpLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) =>
        z
          .looseObject({
            method: z.string(),
            sessionId: z.string(),
            mcpServers: z.array(
              z.looseObject({
                name: z.string(),
                url: z.string().optional(),
                headers: z
                  .array(z.looseObject({ name: z.string(), value: z.string() }))
                  .optional(),
              }),
            ),
          })
          .parse(JSON.parse(line)),
      );
    const resumeEvent = mcpEvents.at(-1);
    expect(resumeEvent?.method).toMatch(/^session\/(?:resume|load)$/);
    expect(resumeEvent?.sessionId).toBe(nativeId);
    expect(
      resumeEvent?.mcpServers.find((entry) => entry.name === 'space-mcp'),
    ).toMatchObject({
      url: 'https://v2-rotated.example.invalid/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer v2-rotated-token' }],
    });
  });

  test('computeIdleAnchorMs and sleepIdleSessions honor Antigravity activity.atMs and transcript mtime with zero tmux', async () => {
    const root = tempDir('stitchmux-agy-autosleep-');
    const dataDir = join(root, 'agy-data');
    mkdirSync(dataDir, { recursive: true });
    const now = Date.now();
    const twoHoursAgo = now - 2 * 60 * 60_000;
    const twoMinutesAgo = now - 2 * 60_000;

    // Unit check: nativeActivityMs participates in computeIdleAnchorMs.
    expect(
      computeIdleAnchorMs({
        lastActivityMs: null,
        transcriptMtimeMs: null,
        nativeActivityMs: twoMinutesAgo,
        startedAtMs: null,
        awakeAtMs: null,
        paneWorkingMs: null,
        lifecycleTs: null,
        clientActivityMs: null,
      }),
    ).toBe(twoMinutesAgo);

    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityDataDir: dataDir,
      tmuxBin: '/nonexistent/tmux-must-not-be-called',
      idleSleep: {
        enabled: true,
        idleAfterMinutes: 30,
        minAwakePerProfile: 0,
        checkIntervalSeconds: 60,
      },
    });
    const nativeId = '33333333-3333-4333-8333-333333333333';
    const gen = crypto.randomUUID();
    const s = makeSession({
      name: 'agy-idle-check',
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      registrationGeneration: gen,
      nativeSession: { runtime: 'antigravity', id: nativeId, version: '1.5.18' },
    });
    await writeSessionsUnlocked(m, [s]);

    const writer = new ManagedRuntimeStatusWriter(m, s);
    const writeStatus = async (itemAtIso: string | null) => {
      await writer.write({
        protocol: 1,
        provider: 'antigravity',
        machine: m.rcPrefix,
        session: s.name,
        threadId: s.uuid,
        generation: gen,
        registrationGeneration: gen,
        nativeSession: s.nativeSession,
        nativeSelection: null,
        permissionMode: 'default',
        sequence: 1,
        pid: process.pid,
        providerPid: process.pid,
        version: '1.5.18',
        connected: true,
        state: 'idle',
        reason: null,
        observedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 5_000).toISOString(),
        turn: null,
        events: [],
        nativeSequence: itemAtIso === null ? 0 : 1,
        nativeItems:
          itemAtIso === null
            ? []
            : [
                {
                  sequence: 1,
                  at: itemAtIso,
                  kind: 'assistant',
                  stage: 'updated',
                  nativeId: 'item-1',
                  turnId: 'turn-1',
                  requestId: null,
                  status: null,
                  text: 'recent reply',
                  tool: null,
                  usage: null,
                },
              ],
        pendingRequests: [],
      });
    };

    // Case 1: Fresh activity.atMs (2 min ago) -> NOT selected for sleep (idleAfter = 30 min).
    await writeStatus(new Date(twoMinutesAgo).toISOString());
    const freshLiveReceipts = await sleepIdleSessions(m, {
      idleAfterMs: 30 * 60_000,
      dryRun: true,
      now,
    });
    expect(freshLiveReceipts).toEqual([]);

    // Case 2: No live items, fresh transcript.jsonl mtime (2 min ago) -> STILL protected!
    await writeStatus(null);
    const transcriptFile = antigravityTranscriptPath(s, m);
    if (transcriptFile === null) throw new Error('expected transcript path');
    mkdirSync(join(dataDir, 'brain', nativeId, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(
      transcriptFile,
      `${JSON.stringify({ type: 'USER_INPUT', content: 'hi' })}\n`,
      {
        mode: 0o600,
      },
    );
    utimesSync(transcriptFile, new Date(twoMinutesAgo), new Date(twoMinutesAgo));
    const freshTranscriptReceipts = await sleepIdleSessions(m, {
      idleAfterMs: 30 * 60_000,
      dryRun: true,
      now,
    });
    expect(freshTranscriptReceipts).toEqual([]);

    // Case 3: Old activity.atMs AND old transcript mtime (2 hours ago) -> enters dryRun candidates!
    await writeStatus(new Date(twoHoursAgo).toISOString());
    utimesSync(transcriptFile, new Date(twoHoursAgo), new Date(twoHoursAgo));
    const staleReceipts = await sleepIdleSessions(m, {
      idleAfterMs: 30 * 60_000,
      dryRun: true,
      now,
    });
    expect(staleReceipts).toHaveLength(1);
    expect(staleReceipts[0]?.target.session).toBe(s.name);
  });
});

describe('Part 3: Antigravity read-only external discovery, external.history, and authorizeExternalRead security fix', () => {
  test('discovers external chats across default + named profiles, enforces superRefine + read-only caps, reads transcript history, and refuses managed nativeSession.id', async () => {
    const root = tempDir('stitchmux-agy-external-');
    const defaultDataDir = join(root, 'agy-default');
    const workDataDir = join(root, 'agy-work');
    const claudeProjectsDir = join(root, 'claude-projects');
    const workspaceA = join(root, 'workspace-a');
    const workspaceB = join(root, 'workspace-b');
    mkdirSync(defaultDataDir, { recursive: true });
    mkdirSync(workDataDir, { recursive: true });
    mkdirSync(claudeProjectsDir, { recursive: true });
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });

    const EXT_DEFAULT = 'aaaa1111-1111-4111-8111-111111111111';
    const EXT_MISSING = 'aaaa2222-2222-4222-8222-222222222222';
    const EXT_WORK = 'bbbb1111-1111-4111-8111-111111111111';
    const MANAGED_UUID = 'cccc1111-1111-4111-8111-111111111111';
    const MANAGED_NATIVE_ID = 'cccc2222-2222-4222-8222-222222222222';
    const MANAGED_SUBAGENT_ID = 'cccc3333-3333-4333-8333-333333333333';

    // Default profile WAL DB with uncheckpointed rows!
    const defaultDb = new Database(antigravitySummariesDbPath(defaultDataDir));
    defaultDb.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    createSummariesTable(defaultDb);
    defaultDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const insDefault = defaultDb.query(`
      INSERT INTO conversation_summaries (
        conversation_id, parent_conversation_id, nesting_depth, workspace_uris, status, source, last_modified_time
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    `);
    insDefault.run(
      EXT_DEFAULT,
      '',
      0,
      JSON.stringify([`file://${workspaceA}`]),
      'CASCADE_RUN_STATUS_IDLE',
      'desktop',
      '2026-11-28 04:10:00+00:00',
    );
    // Missing transcript WITH workspace_uris in DB -> MUST emit storage: 'missing', dir: null, path: null!
    insDefault.run(
      EXT_MISSING,
      '',
      0,
      JSON.stringify([`file://${workspaceA}`]),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      '2026-11-28 04:05:00+00:00',
    );
    // Managed session's nativeSession.id + its child subagent -> MUST be excluded!
    insDefault.run(
      MANAGED_NATIVE_ID,
      '',
      0,
      JSON.stringify([`file://${workspaceA}`]),
      'CASCADE_RUN_STATUS_IDLE',
      'cli',
      '2026-11-28 04:12:00+00:00',
    );
    insDefault.run(
      MANAGED_SUBAGENT_ID,
      MANAGED_NATIVE_ID,
      1,
      JSON.stringify([`file://${workspaceA}`]),
      'CASCADE_RUN_STATUS_IDLE',
      'cli',
      '2026-11-28 04:13:00+00:00',
    );

    // Named profile DB!
    const workDb = new Database(antigravitySummariesDbPath(workDataDir));
    workDb.exec('PRAGMA journal_mode = WAL;');
    createSummariesTable(workDb);
    workDb
      .query(`
        INSERT INTO conversation_summaries (
          conversation_id, parent_conversation_id, nesting_depth, workspace_uris, status, source, last_modified_time
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      `)
      .run(
        EXT_WORK,
        '',
        0,
        JSON.stringify([`file://${workspaceB}`]),
        'CASCADE_RUN_STATUS_IDLE',
        'vscode',
        '2026-11-28 04:15:00+00:00',
      );

    const writeAgyTranscript = (dataDir: string, id: string, records: unknown[]) => {
      const file = antigravityChildTranscriptPath(dataDir, id);
      mkdirSync(join(dataDir, 'brain', id, '.system_generated', 'logs'), {
        recursive: true,
      });
      writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, {
        mode: 0o600,
      });
      return file;
    };

    writeAgyTranscript(defaultDataDir, EXT_DEFAULT, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-28T04:10:00.000Z',
        content: 'Explain the module boundary',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T04:10:02.000Z',
        thinking: 'SECRET_INTERNAL_THINKING',
        tool_calls: [{ name: 'read_file', args: { Path: '/secret/path' } }],
        content: 'Each domain owns its schema and persistence.',
        input_tokens: 120,
        output_tokens: 45,
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-28T04:10:03.000Z',
        content: 'SECRET_TOOL_OUTPUT',
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-28T04:10:04.000Z',
        content: 'SECRET_SYSTEM_FRAME',
      },
    ]);
    writeAgyTranscript(workDataDir, EXT_WORK, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-28T04:15:00.000Z',
        content: 'Named profile prompt',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T04:15:01.000Z',
        content: 'Named profile answer',
      },
    ]);
    writeAgyTranscript(defaultDataDir, MANAGED_NATIVE_ID, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-28T04:12:00.000Z',
        content: 'MANAGED_ONLY_SECRET_CONVERSATION',
      },
    ]);
    writeAgyTranscript(defaultDataDir, MANAGED_SUBAGENT_ID, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-28T04:13:00.000Z',
        content: 'MANAGED_SUBAGENT_SECRET_CONVERSATION',
      },
    ]);

    // Also set up a managed native Claude session whose nativeSession.id !== uuid!
    const CLAUDE_UUID = 'dddd1111-1111-4111-8111-111111111111';
    const CLAUDE_NATIVE_ID = 'dddd2222-2222-4222-8222-222222222222';
    const claudeProjPath = join(claudeProjectsDir, encodeDir(workspaceA));
    mkdirSync(claudeProjPath, { recursive: true });
    writeFileSync(
      join(claudeProjPath, `${CLAUDE_NATIVE_ID}.jsonl`),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: CLAUDE_NATIVE_ID,
        message: { role: 'assistant', content: 'MANAGED_CLAUDE_NATIVE_SECRET' },
      })}\n`,
      { mode: 0o600 },
    );

    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityDataDir: defaultDataDir,
      antigravityProfiles: { work: { dataDir: workDataDir } },
      projectsDir: claudeProjectsDir,
      externalInventory: true,
    });
    await writeSessionsUnlocked(m, [
      makeSession({
        name: 'managed-agy',
        dir: workspaceA,
        uuid: MANAGED_UUID,
        agent: 'antigravity',
        runtime: 'native',
        registrationGeneration: MANAGED_UUID,
        nativeSession: {
          runtime: 'antigravity',
          id: MANAGED_NATIVE_ID,
          version: '1.5.18',
        },
      }),
      makeSession({
        name: 'managed-claude-native',
        dir: workspaceA,
        uuid: CLAUDE_UUID,
        agent: 'claude',
        runtime: 'native',
        registrationGeneration: CLAUDE_UUID,
        nativeSession: { runtime: 'claude', id: CLAUDE_NATIVE_ID, version: '2.0.0' },
      }),
    ]);

    try {
      // 1. Discovery spans default + named profiles and excludes managed nativeSession.id + its child.
      const discovered = discoverAntigravity(m);
      expect(discovered.map((row) => row.threadId)).toEqual([
        EXT_DEFAULT,
        EXT_MISSING,
        EXT_WORK,
      ]);
      expect(discoverExternal(m).filter((r) => r.provider === 'antigravity')).toEqual(
        discovered,
      );
      expect(discoverOne(m, 'antigravity', EXT_WORK)?.dir).toBe(workspaceB);
      expect(discoverOne(m, 'antigravity', MANAGED_NATIVE_ID)).toBeNull();
      expect(discoverOne(m, 'antigravity', MANAGED_SUBAGENT_ID)).toBeNull();

      // Strict schema validation & superRefine check (`storage: 'missing'` => `dir: null`, `path: null`).
      for (const row of discovered) {
        expect(() => ExternalSessionSchema.parse(row)).not.toThrow();
        expect(row.writerEvidence).toBe('none-observed');
        expect(row.capabilities.fork).toBe(false);
        expect(row.capabilities.terminateAndAdopt).toBe(false);
        expect(row.capabilities.releaseAtSource).toBe(false);
        expect(row.turnState.state).toBe('unknown');
      }
      const defaultRow = discovered.find((r) => r.threadId === EXT_DEFAULT);
      expect(defaultRow).toMatchObject({
        profile: 'default',
        storage: 'stored',
        dir: workspaceA,
        origin: 'desktop',
        writerEvidence: 'none-observed',
        usedTokens: 165,
        capabilities: { inspect: true, attemptAdopt: true, fork: false },
      });
      expect(defaultRow?.lastMessage?.text).toBe(
        'Each domain owns its schema and persistence.',
      );

      const workRow = discovered.find((r) => r.threadId === EXT_WORK);
      expect(workRow).toMatchObject({
        profile: 'work',
        storage: 'stored',
        dir: workspaceB,
        writerEvidence: 'none-observed',
        capabilities: { inspect: true, attemptAdopt: true, fork: false },
      });

      const missingRow = discovered.find((r) => r.threadId === EXT_MISSING);
      expect(missingRow).toMatchObject({
        profile: 'default',
        storage: 'missing',
        dir: null,
        path: null,
        writerEvidence: 'none-observed',
        capabilities: { inspect: false, attemptAdopt: false, fork: false },
      });

      // 2. external.history reads authored text only from both default and named profiles!
      const historyDefault = await readExternalContent(
        m,
        {
          target: { provider: 'antigravity', machine: 'host-a', threadId: EXT_DEFAULT },
          cursor: null,
          limit: 32,
        },
        new AbortController().signal,
      );
      expect(historyDefault.outcome).toBe('available');
      expect(historyDefault.entries.map((e) => ({ role: e.role, text: e.text }))).toEqual(
        [
          { role: 'user', text: 'Explain the module boundary' },
          { role: 'assistant', text: 'Each domain owns its schema and persistence.' },
        ],
      );
      const serialized = JSON.stringify(historyDefault);
      expect(serialized).not.toContain('SECRET_INTERNAL_THINKING');
      expect(serialized).not.toContain('SECRET_TOOL_OUTPUT');
      expect(serialized).not.toContain('SECRET_SYSTEM_FRAME');

      const historyWork = await readExternalContent(
        m,
        {
          target: { provider: 'antigravity', machine: 'host-a', threadId: EXT_WORK },
          cursor: null,
          limit: 32,
        },
        new AbortController().signal,
      );
      expect(historyWork.outcome).toBe('available');
      expect(historyWork.entries.map((e) => e.text)).toEqual([
        'Named profile prompt',
        'Named profile answer',
      ]);

      const caps = await readExternalContentCapabilities(
        m,
        { provider: 'antigravity', machine: 'host-a', threadId: EXT_DEFAULT },
        new AbortController().signal,
      );
      expect(caps.history.outcome).toBe('available');
      expect(Object.values(caps.control).every((c) => c.supported === false)).toBe(true);

      // 3. Missing transcript returns `history-absent`.
      const absent = await readExternalContent(
        m,
        {
          target: { provider: 'antigravity', machine: 'host-a', threadId: EXT_MISSING },
          cursor: null,
          limit: 32,
        },
        new AbortController().signal,
      );
      expect(absent.outcome).toBe('history-absent');

      // 4. CRITICAL SECURITY NEGATIVE CONTROLS: authorizeExternalRead refuses managed nativeSession.id
      // (case-insensitively), managed Antigravity subagent descendants, AND managed native Claude sessions!
      for (const forbiddenAgyId of [
        MANAGED_NATIVE_ID,
        MANAGED_NATIVE_ID.toUpperCase(),
        MANAGED_SUBAGENT_ID,
      ]) {
        await expect(
          readExternalContent(
            m,
            {
              target: {
                provider: 'antigravity',
                machine: 'host-a',
                threadId: forbiddenAgyId,
              },
              cursor: null,
              limit: 32,
            },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
      }

      await expect(
        readExternalContent(
          m,
          {
            target: { provider: 'claude', machine: 'host-a', threadId: CLAUDE_NATIVE_ID },
            cursor: null,
            limit: 32,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
    } finally {
      defaultDb.close();
      workDb.close();
    }
  });
});
