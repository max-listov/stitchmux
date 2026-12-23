import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rotateChatCredential } from '../src/chat/auth.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { chatAuthPath } from '../src/config/paths.ts';
import { archiveControlSession } from '../src/control/archive.ts';
import { createManagedSession } from '../src/session/create.ts';
import { stopSessionHost } from '../src/session/host.ts';
import { removeRegisteredSession } from '../src/session/lifecycle.ts';
import { reservePendingSession } from '../src/session/pending.ts';
import {
  clearUnownedChatCredential,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import { renameRegisteredSession } from '../src/session/rename.ts';
import { PendingSessionSchema } from '../src/session/schema.ts';
import { instance } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('failed cold native Claude create cleans up its chat-auth token file on correlation timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-chat-auth-timeout-'));
  roots.push(root);
  const work = join(root, 'work');
  const stateDir = join(root, 'state');
  const sdkDir = join(root, 'sdk');
  const markerPath = join(root, 'init-entered');
  mkdirSync(work, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sdkDir, { recursive: true });

  // Fake SDK that records proof it entered initializationResult (after grantIdentity wrote chat-auth), then hangs.
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `
import { writeFileSync } from 'node:fs';
export function query() {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() { await hold; },
    initializationResult: () => {
      writeFileSync(${JSON.stringify(markerPath)}, 'entered');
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

  const configPath = join(root, 'machine.json');
  const m = makeMachine({
    stateDir,
    pluginMode: true,
    tmuxBin: undefined,
    claudeBin: '/bin/sh',
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
    codexCorrelationTimeoutMs: 4_500,
  });
  writeFileSync(configPath, `${JSON.stringify(m)}\n`);
  const prevConfig = process.env.STITCHMUX_CONFIG;
  const prevState = process.env.STITCHMUX_STATE_DIR;
  process.env.STITCHMUX_CONFIG = configPath;
  process.env.STITCHMUX_STATE_DIR = stateDir;
  try {
    const name = 'claude-timeout-cleanup';
    let sawTokenBeforeTimeout = false;
    const createPromise = createManagedSession(m, {
      name,
      dir: work,
      agent: 'claude',
      runtime: 'native',
      flags: [],
      router: false,
      chatEnabled: true,
    });
    const observeToken = (async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (existsSync(chatAuthPath(m, name)) && existsSync(markerPath)) {
          sawTokenBeforeTimeout = true;
          return;
        }
        await Bun.sleep(25);
      }
    })();
    const [createError] = await Promise.all([
      createPromise.then(
        () => null,
        (error: unknown) => error,
      ),
      observeToken,
    ]);
    expect(createError).toBeInstanceOf(Error);
    expect(instance(createError, Error).message).toContain(
      'Native create correlation timed out',
    );
    // Falsifiability guard: proves grantIdentity genuinely wrote chat-auth before rollback deleted it.
    expect(sawTokenBeforeTimeout).toBe(true);
    expect(existsSync(chatAuthPath(m, name))).toBe(false);
  } finally {
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    if (prevState === undefined) delete process.env.STITCHMUX_STATE_DIR;
    else process.env.STITCHMUX_STATE_DIR = prevState;
  }
}, 20_000);

test('orphan _bootstrap failure cleans up its chat-auth token file even without an initiating CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-chat-auth-orphan-bootstrap-'));
  roots.push(root);
  const work = join(root, 'work');
  const stateDir = join(root, 'state');
  const sdkDir = join(root, 'sdk');
  const markerPath = join(root, 'saw-chat-auth');
  mkdirSync(work, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sdkDir, { recursive: true });

  const name = 'claude-orphan-bootstrap';
  const generation = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const configPath = join(root, 'machine.json');
  const m = makeMachine({
    stateDir,
    pluginMode: true,
    tmuxBin: undefined,
    claudeBin: '/bin/sh',
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
    codexCorrelationTimeoutMs: 10_000,
  });
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `
import { existsSync, writeFileSync } from 'node:fs';
export function query() {
  if (existsSync(${JSON.stringify(chatAuthPath(m, name))})) {
    writeFileSync(${JSON.stringify(markerPath)}, 'token-present');
  }
  throw new Error('simulated-open-failure');
}
`,
  );
  writeFileSync(configPath, `${JSON.stringify(m)}\n`);
  await reservePendingSession(
    m,
    PendingSessionSchema.parse({
      generation,
      marker: `stitchmux_${generation}`,
      operation: { kind: 'create' },
      session: { name, dir: work, agent: 'claude', runtime: 'native', flags: [] },
      createdAt: new Date().toISOString(),
      status: 'pending',
    }),
  );

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  env.STITCHMUX_CONFIG = configPath;
  env.STITCHMUX_STATE_DIR = stateDir;
  env.STITCHMUX_CACHE_DIR = join(root, 'cache');

  const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
  const proc = Bun.spawn(['bun', cli, '_bootstrap', generation], {
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(await proc.exited).toBe(1);
  // Falsifiability guard: chat-auth was created during open() before bootstrap block() removed it.
  expect(existsSync(markerPath)).toBe(true);
  expect(existsSync(chatAuthPath(m, name))).toBe(false);
}, 20_000);

test('removeRegisteredSession, archiveControlSession, and renameRegisteredSession clean up stale chat-auth tokens', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-chat-auth-lifecycle-'));
  roots.push(root);
  const m = makeMachine({ stateDir: root, pluginMode: true, tmuxBin: undefined });

  const sRemove = makeSession({ name: 'agent-remove', dir: root });
  const sArchive = makeSession({ name: 'agent-archive', dir: root });
  const sRename = makeSession({ name: 'agent-old', dir: root });
  const ghostTarget = makeSession({ name: 'agent-new', dir: root });
  await writeSessionsUnlocked(m, [sRemove, sArchive, sRename]);

  rotateChatCredential(m, sRemove);
  rotateChatCredential(m, sArchive);
  rotateChatCredential(m, sRename);
  // Pre-existing leftover token at the rename destination from a previously removed session.
  rotateChatCredential(m, ghostTarget);
  expect(existsSync(chatAuthPath(m, sRemove.name))).toBe(true);
  expect(existsSync(chatAuthPath(m, sArchive.name))).toBe(true);
  expect(existsSync(chatAuthPath(m, sRename.name))).toBe(true);
  expect(existsSync(chatAuthPath(m, ghostTarget.name))).toBe(true);

  await removeRegisteredSession(m, sRemove.name);
  expect(existsSync(chatAuthPath(m, sRemove.name))).toBe(false);

  await archiveControlSession(m, managedPeer(m.rcPrefix, sArchive));
  expect(existsSync(chatAuthPath(m, sArchive.name))).toBe(false);

  await renameRegisteredSession(m, sRename.name, ghostTarget.name);
  expect(existsSync(chatAuthPath(m, sRename.name))).toBe(false);
  expect(existsSync(chatAuthPath(m, ghostTarget.name))).toBe(false);
});

test('clearUnownedChatCredential preserves active and pending sessions and clears only unowned or archived tokens', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-chat-auth-guard-'));
  roots.push(root);
  const m = makeMachine({ stateDir: root, pluginMode: true, tmuxBin: undefined });

  const active = makeSession({ name: 'agent-active', dir: root });
  const archived = makeSession({ name: 'agent-archived', dir: root, archived: true });
  const pendingName = 'agent-pending';
  const orphanName = 'agent-orphan';
  await writeSessionsUnlocked(m, [active, archived]);
  await reservePendingSession(
    m,
    PendingSessionSchema.parse({
      generation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      marker: 'stitchmux_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      operation: { kind: 'create' },
      session: {
        name: pendingName,
        dir: root,
        agent: 'claude',
        runtime: 'native',
        flags: [],
      },
      createdAt: new Date().toISOString(),
      status: 'pending',
    }),
  );

  rotateChatCredential(m, active);
  rotateChatCredential(m, archived);
  rotateChatCredential(m, makeSession({ name: pendingName, dir: root }));
  rotateChatCredential(m, makeSession({ name: orphanName, dir: root }));

  expect(await clearUnownedChatCredential(m, active.name)).toBe(false);
  expect(existsSync(chatAuthPath(m, active.name))).toBe(true);

  expect(await clearUnownedChatCredential(m, pendingName)).toBe(false);
  expect(existsSync(chatAuthPath(m, pendingName))).toBe(true);

  expect(await clearUnownedChatCredential(m, archived.name)).toBe(true);
  expect(existsSync(chatAuthPath(m, archived.name))).toBe(false);

  expect(await clearUnownedChatCredential(m, orphanName)).toBe(true);
  expect(existsSync(chatAuthPath(m, orphanName))).toBe(false);
});

test('cold native Claude createManagedSession promotes before correlation timeout even when readUsage and mcpServerStatus hang', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-cold-create-'));
  roots.push(root);
  const work = join(root, 'work');
  const stateDir = join(root, 'state');
  const sdkDir = join(root, 'sdk');
  mkdirSync(work, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sdkDir, { recursive: true });

  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `
export function query() {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() { await hold; },
    initializationResult: async () => ({ hooks_applied: true }),
    supportedModels: async () => [{ value: 'default', displayName: 'Default', description: '' }],
    supportedCommands: async () => [{ name: 'compact', description: 'Compact' }],
    accountInfo: async () => ({ email: 'u@example.com' }),
    mcpServerStatus: () => new Promise(() => {}),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => new Promise(() => {}),
    interrupt: async () => {},
    close: () => release?.(),
  };
}
`,
  );

  const configPath = join(root, 'machine.json');
  const m = makeMachine({
    stateDir,
    pluginMode: true,
    tmuxBin: undefined,
    claudeBin: '/bin/sh',
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
    codexCorrelationTimeoutMs: 10_000,
  });
  writeFileSync(configPath, `${JSON.stringify(m)}\n`);
  const prevConfig = process.env.STITCHMUX_CONFIG;
  const prevState = process.env.STITCHMUX_STATE_DIR;
  process.env.STITCHMUX_CONFIG = configPath;
  process.env.STITCHMUX_STATE_DIR = stateDir;
  const name = 'claude-cold-fast-promote';
  try {
    const created = await createManagedSession(m, {
      name,
      dir: work,
      agent: 'claude',
      runtime: 'native',
      flags: [],
      router: false,
      chatEnabled: true,
    });
    expect(created.name).toBe(name);
    expect(created.nativeSession?.runtime).toBe('claude');
    expect(existsSync(chatAuthPath(m, name))).toBe(true);
  } finally {
    await stopSessionHost(m, name).catch(() => undefined);
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    if (prevState === undefined) delete process.env.STITCHMUX_STATE_DIR;
    else process.env.STITCHMUX_STATE_DIR = prevState;
  }
}, 20_000);
