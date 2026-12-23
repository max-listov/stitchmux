import { afterEach, expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readClaudeModels,
  validateClaudeSelection,
} from '../src/agent/claude/native/catalog.ts';
import {
  closeClaudeHostProbes,
  probeClaudeModels,
} from '../src/agent/claude/native/hostProbe.ts';
import {
  ControlModelCatalogSchema,
  ControlModelsReadSchema,
} from '../src/control/schema/model.ts';
import {
  ManagedRuntimeStatusWriter,
  managedRuntimeRoot,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { HOME } from '../src/util/home.ts';
import { instance } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

/**
 * Choosing a model happens BEFORE the session that will carry the choice exists, so "ask a running
 * session" is a circle: the list needs a session, the session needs the list. The way out is that
 * the list is not a property of a conversation — it is what the installed CLI offers, and every
 * owner on the host is handed the same one at startup.
 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const model = {
  provider: 'claude',
  id: 'sonnet',
  model: 'sonnet',
  displayName: 'Sonnet',
  description: '',
  hidden: false,
  isDefault: true,
  inputModalities: ['text', 'image'],
  serviceTiers: [],
};

/** A stdout-less stand-in for the vendor SDK: a real module, imported the way the real one is. */
const FAKE_SDK = `
export function query({ prompt, options }) {
  globalThis.__probeCalls ??= [];
  globalThis.__probeCalls.push({ cwd: options.cwd, bin: options.pathToClaudeCodeExecutable, configDir: options.env.CLAUDE_CONFIG_DIR });
  let release;
  const stopped = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() {
      await stopped;
    },
    interrupt: async () => {},
    supportedModels: async () => [
      { value: 'sonnet', displayName: 'Sonnet', description: 'd', resolvedModel: 'claude-sonnet-5' },
      { value: 'opus[1m]', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low'] },
    ],
    close: () => {
      globalThis.__probeClosed = (globalThis.__probeClosed ?? 0) + 1;
      release();
    },
  };
}
`;

async function host(options: {
  sdk: boolean;
  publish: boolean;
  live?: boolean;
  archived?: boolean;
  observedAt?: string;
  sdkSource?: string;
}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'stitchmux-host-catalog-'));
  roots.push(stateDir);
  const sdk = join(stateDir, 'sdk');
  mkdirSync(sdk, { recursive: true });
  if (options.sdk) writeFileSync(join(sdk, 'sdk.mjs'), options.sdkSource ?? 'export {};');
  const m = makeMachine({
    stateDir,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdk,
  });
  const session = makeSession({
    name: 'agent-A',
    agent: 'claude',
    runtime: 'native',
    ...(options.archived ? { archived: true } : {}),
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: '2.0.0' },
  });
  await writeSessionsUnlocked(m, [session]);
  if (options.publish) {
    const dir = managedRuntimeRoot(m, session);
    privateRuntimeDirectory(dir);
    writeFileSync(
      join(dir, 'models.json'),
      JSON.stringify({
        registrationGeneration: session.registrationGeneration,
        ...(options.observedAt === undefined ? {} : { observedAt: options.observedAt }),
        models: [model],
      }),
      { mode: 0o600 },
    );
  }
  if (options.live) {
    const now = Date.now();
    await new ManagedRuntimeStatusWriter(m, session).write({
      protocol: 1,
      provider: 'claude',
      machine: m.rcPrefix,
      session: session.name,
      threadId: session.uuid,
      registrationGeneration: session.registrationGeneration,
      generation: crypto.randomUUID(),
      sequence: 1,
      pid: process.pid,
      providerPid: process.pid,
      version: '2.0.0',
      connected: true,
      state: 'idle',
      reason: null,
      observedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5_000).toISOString(),
      turn: null,
      events: [],
      nativeSequence: 0,
      nativeItems: [],
      pendingRequests: [],
      nativeSelection: null,
      nativeSession: session.nativeSession,
    });
  }
  return { m, session };
}

const read = ControlModelsReadSchema.parse({ runtime: 'claude' });
const signal = () => new AbortController().signal;

test('host catalogs and concurrent SDK probes stay in the requested Claude profile', async () => {
  const { m } = await host({ sdk: true, publish: true, sdkSource: FAKE_SDK });
  const oldXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = m.stateDir;
  onTestFinished(() => {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldXdg;
  });
  const left = join(m.stateDir, 'left');
  const right = join(m.stateDir, 'right');
  mkdirSync(left);
  mkdirSync(right);
  m.claudeProfiles = { left, right };
  const calls = () => globalThis.__probeCalls ?? [];
  const before = calls().length;
  const get = (profile: string) =>
    readClaudeModels(m, { ...read, profile }, undefined, signal());
  const [a, b] = await Promise.all([get('left'), get('right')]);
  expect([a.source.profile, b.source.profile]).toEqual(['left', 'right']);
  expect(a.data.map((row) => row.model)).toEqual(['sonnet', 'opus[1m]']);
  expect(b.data).toEqual(a.data);
  await get('left');
  expect(
    calls()
      .slice(before)
      .map((call) => call.configDir)
      .sort(),
  ).toEqual([realpathSync(left), realpathSync(right)].sort());
});

test('a session in a terminal is answered with what its installation offers under its profile', async () => {
  const { m } = await host({ sdk: true, publish: false, sdkSource: FAKE_SDK });
  m.projectsDir = join(HOME, '.claude', 'projects');
  const session = makeSession({ name: 'agent-B', agent: 'claude' });
  await writeSessionsUnlocked(m, [session]);
  const target = {
    kind: 'managed',
    source: 'stitchmux',
    machine: m.rcPrefix,
    session: session.name,
    agent: 'claude',
    threadId: session.uuid,
  } as const;
  const input = ControlModelsReadSchema.parse({ target });
  const page = await readClaudeModels(m, input, session, signal());
  const read = ControlModelCatalogSchema.parse(page);
  expect(read.data.map((row) => row.displayName)).toEqual(['Sonnet', 'Opus']);
  expect(read.source).toMatchObject({ kind: 'session', profile: 'default' });
});

test('the default login and an explicit .claude directory have separate capability caches', async () => {
  const { m } = await host({ sdk: true, publish: false, sdkSource: FAKE_SDK });
  const home = join(HOME, '.claude');
  m.projectsDir = join(home, 'projects');
  const calls = () => globalThis.__probeCalls ?? [];
  const before = calls().length;
  const explicit = { source: 'machine', name: 'explicit', configDir: home } as const;
  await probeClaudeModels(m, signal());
  await probeClaudeModels(m, signal(), explicit);
  await probeClaudeModels(m, signal(), explicit);
  expect(
    calls()
      .slice(before)
      .map((call) => call.configDir),
  ).toEqual([undefined, home]);
});

test('a host falls back to the last stopped owner catalog as stale when the probe fails', async () => {
  const observedAt = '2026-09-01T10:00:00.000Z';
  const { m } = await host({ sdk: true, publish: true, observedAt });
  const page = await readClaudeModels(m, read, undefined, signal());
  expect(page.data.map((row) => row.model)).toEqual(['sonnet']);
  expect(page.source.kind).toBe('host');
  expect(page.source.observedAt).toBe(observedAt);
  // The publisher is not running and the direct probe failed: the list is still the best answer
  // this host has, and saying it is current would be the lie. `stale` is a description, not a failure.
  expect(page.source.freshness).toBe('stale');
});

test('a catalog written before the field existed is dated by its file, not discarded', async () => {
  const { m } = await host({ sdk: true, publish: true });
  const page = await readClaudeModels(m, read, undefined, signal());
  expect(page.data).toHaveLength(1);
  expect(page.source.observedAt).not.toBeNull();
});

test('a host that does not run this mode says so, rather than answering with nothing', async () => {
  const { m } = await host({ sdk: false, publish: true });
  // Three different answers because they call for three different actions. An empty array would
  // tell a chooser the runtime offers no models, which is a different and false statement.
  await expect(readClaudeModels(m, read, undefined, signal())).rejects.toThrow(
    'does not publish a catalog',
  );
});

test('a host that has never held it asks the installation itself, without a conversation', async () => {
  // The circle this breaks: choosing a model precedes the create that would produce the first
  // publisher, so a fresh host could only be started by a command typed on the machine. The list
  // was never a property of a conversation — the runtime answers it on a connection given no turn.
  const { m } = await host({ sdk: true, publish: false, sdkSource: FAKE_SDK });
  const page = await readClaudeModels(m, read, undefined, signal());
  expect(page.data.map((row) => row.model)).toEqual(['sonnet', 'opus[1m]']);
  expect(page.source.kind).toBe('host');
  expect(page.source.freshness).toBe('live');
  expect(page.source.observedAt).not.toBeNull();
  // Closed in a `finally`: a supervisor that leaves a runtime child behind is the orphan case this
  // project already knows, and this one is started by a read that answers in seconds.
  expect(globalThis.__probeClosed).toBeGreaterThanOrEqual(1);
});

test('a host whose runtime cannot be asked names the action, not just the state', async () => {
  const { m } = await host({ sdk: true, publish: false });
  // A sentence reporting only that nothing has been observed here is what sent people to the
  // machine to type a command nobody had told them.
  const failure = readClaudeModels(m, read, undefined, signal());
  await expect(failure).rejects.toThrow(
    'No session on this host has published its catalog',
  );
  await expect(failure).rejects.toThrow(
    'stitchmux new <name> <dir> --agent claude --runtime native',
  );
});

test('two reads of the same host start one child, not one each', async () => {
  // A chooser that opens a catalog asks more than once — pages, a refresh, a second panel — and
  // every one of those would otherwise spawn the runtime again for an answer that describes an
  // installation rather than a moment.
  const { m } = await host({ sdk: true, publish: false, sdkSource: FAKE_SDK });
  const calls = () => (globalThis.__probeCalls ?? []).length;
  const before = calls();
  const [first, second] = await Promise.all([
    readClaudeModels(m, read, undefined, signal()),
    readClaudeModels(m, read, undefined, signal()),
  ]);
  await readClaudeModels(m, read, undefined, signal());
  expect(first.data).toEqual(second.data);
  expect(calls() - before).toBe(1);
});

test('a live published catalog is preferred to a probe: the host is not asked at all', async () => {
  const { m, session } = await host({
    sdk: true,
    publish: true,
    live: true,
    sdkSource: FAKE_SDK,
  });
  expect(readManagedRuntimeStatus(m, session).status).toBe('live');
  const before = (globalThis.__probeCalls ?? []).length;
  const page = await readClaudeModels(m, read, undefined, signal());
  expect(page.data.map((row) => row.model)).toEqual(['sonnet']);
  expect(page.source.freshness).toBe('live');
  expect((globalThis.__probeCalls ?? []).length).toBe(before);
});

test('a stopped or archived Claude session triggers a fresh probe instead of returning stale cache', async () => {
  for (const archived of [false, true]) {
    const observedAt = '2026-09-01T10:00:00.000Z';
    const { m } = await host({
      sdk: true,
      publish: true,
      live: archived,
      archived,
      observedAt,
      sdkSource: FAKE_SDK,
    });
    const before = (globalThis.__probeCalls ?? []).length;
    const page = await readClaudeModels(m, read, undefined, signal());
    expect(page.data.map((row) => row.model)).toEqual(['sonnet', 'opus[1m]']);
    expect(page.source.kind).toBe('host');
    expect(page.source.freshness).toBe('live');
    expect(page.source.observedAt).not.toBe(observedAt);
    expect((globalThis.__probeCalls ?? []).length).toBe(before + 1);
  }
});

test('a create is refused for a model this host never published, and told which one', async () => {
  const { m } = await host({ sdk: true, publish: true });
  // Probe fails on the empty fake SDK, so validation falls back to the stopped session's catalog.
  await expect(
    validateClaudeSelection(m, { provider: 'claude', model: 'sonnet' }, signal()),
  ).resolves.toBeUndefined();
  await expect(
    validateClaudeSelection(
      m,
      { provider: 'claude', model: 'no-such-model[9q]' },
      signal(),
    ),
  ).rejects.toThrow("Model claude/no-such-model[9q] is absent from this host's catalog");
  await expect(
    validateClaudeSelection(m, { provider: 'openai', model: 'sonnet' }, signal()),
  ).rejects.toThrow("Model openai/sonnet is absent from this host's catalog");
});

test('validateClaudeSelection prefers live session, probes over stopped cache, ignores empty catalogs, and propagates abort', async () => {
  // Live session catalog is used without starting a probe.
  const liveHost = await host({
    sdk: true,
    publish: true,
    live: true,
    sdkSource: FAKE_SDK,
  });
  const beforeLive = (globalThis.__probeCalls ?? []).length;
  await expect(
    validateClaudeSelection(
      liveHost.m,
      { provider: 'claude', model: 'sonnet' },
      signal(),
    ),
  ).resolves.toBeUndefined();
  await expect(
    validateClaudeSelection(
      liveHost.m,
      { provider: 'claude', model: 'opus[1m]' },
      signal(),
    ),
  ).rejects.toThrow("Model claude/opus[1m] is absent from this host's catalog");
  expect((globalThis.__probeCalls ?? []).length).toBe(beforeLive);

  // Stopped session models.json only lists `sonnet`, while the live host probe offers `opus[1m]`.
  const { m } = await host({ sdk: true, publish: true, sdkSource: FAKE_SDK });
  await expect(
    validateClaudeSelection(
      m,
      { provider: 'claude', model: 'opus[1m]', effort: 'low' },
      signal(),
    ),
  ).resolves.toBeUndefined();
  await expect(
    validateClaudeSelection(
      m,
      { provider: 'claude', model: 'opus[1m]', effort: 'high' },
      signal(),
    ),
  ).rejects.toThrow('does not offer the requested effort');

  // An empty models.json on a live session is ignored and falls through to the probe.
  const emptyHost = await host({
    sdk: true,
    publish: true,
    live: true,
    sdkSource: FAKE_SDK,
  });
  writeFileSync(
    join(managedRuntimeRoot(emptyHost.m, emptyHost.session), 'models.json'),
    JSON.stringify({
      registrationGeneration: emptyHost.session.registrationGeneration,
      observedAt: new Date().toISOString(),
      models: [],
    }),
    { mode: 0o600 },
  );
  const emptyPage = await readClaudeModels(emptyHost.m, read, undefined, signal());
  expect(emptyPage.data.map((row) => row.model)).toEqual(['sonnet', 'opus[1m]']);

  // Caller abort during probe propagates instead of silently returning "cannot judge".
  const SLOW_ABORT_SDK = `
export function query() {
  let release;
  const stopped = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() { await stopped; },
    interrupt: async () => {},
    supportedModels: async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return [{ value: 'sonnet', displayName: 'Sonnet' }];
    },
    close: () => { release(); },
  };
}
`;
  const abortHost = await host({ sdk: true, publish: false, sdkSource: SLOW_ABORT_SDK });
  const abortCtrl = new AbortController();
  const pending = validateClaudeSelection(
    abortHost.m,
    { provider: 'claude', model: 'sonnet' },
    abortCtrl.signal,
  );
  abortCtrl.abort(new Error('validate-aborted'));
  await expect(pending).rejects.toThrow('validate-aborted');
});

test('a host that has published nothing cannot judge a selection, and does not pretend to', async () => {
  // Three outcomes, not two: no owner has ever asked this runtime here and the probe failed, so
  // the honest answer is "cannot tell" and the runtime refuses at admission.
  const { m } = await host({ sdk: true, publish: false });
  await expect(
    validateClaudeSelection(
      m,
      { provider: 'claude', model: 'no-such-model[9q]' },
      signal(),
    ),
  ).resolves.toBeUndefined();
});

test('caller abort propagates on both initiator and joined in-flight paths without killing a sibling probe', async () => {
  const DELAYED_SDK = `
export function query() {
  let release;
  const stopped = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() { await stopped; },
    interrupt: async () => {},
    supportedModels: async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return [{ value: 'haiku', displayName: 'Haiku' }];
    },
    close: () => { release(); },
  };
}
`;
  const { m } = await host({ sdk: true, publish: true, sdkSource: DELAYED_SDK });
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const thirdAbort = new AbortController();
  const first = readClaudeModels(m, read, undefined, firstAbort.signal).catch(
    (e: unknown) => e,
  );
  const second = readClaudeModels(m, read, undefined, secondAbort.signal).catch(
    (e: unknown) => e,
  );
  const third = readClaudeModels(m, read, undefined, thirdAbort.signal);
  firstAbort.abort(new Error('caller-1-cancelled'));
  secondAbort.abort(new Error('caller-2-cancelled'));
  const [firstErr, secondErr, page] = await Promise.all([first, second, third]);
  expect(firstErr).toBeInstanceOf(Error);
  expect(instance(firstErr, Error).message).toBe('caller-1-cancelled');
  expect(secondErr).toBeInstanceOf(Error);
  expect(instance(secondErr, Error).message).toBe('caller-2-cancelled');
  expect(page.source.freshness).toBe('live');
  expect(page.data.map((row) => row.model)).toEqual(['haiku']);
});

test('closeClaudeHostProbes aborts in-flight probes without breaking subsequent probes', async () => {
  const HANGING_ONCE_SDK = `
export function query({ options }) {
  globalThis.__hangCount = (globalThis.__hangCount ?? 0) + 1;
  const attempt = globalThis.__hangCount;
  let release;
  const stopped = new Promise((resolve) => { release = resolve; });
  return {
    async *[Symbol.asyncIterator]() { await stopped; },
    interrupt: async () => {},
    supportedModels: () => {
      if (attempt === 1) {
        globalThis.__hangEntered?.();
        return new Promise((_resolve, reject) => {
          options.abortController?.signal?.addEventListener('abort', () => reject(new Error('shutdown-aborted')), { once: true });
        });
      }
      return Promise.resolve([{ value: 'sonnet', displayName: 'Sonnet' }]);
    },
    close: () => { release(); },
  };
}
`;
  globalThis.__hangCount = 0;
  let markEntered: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  globalThis.__hangEntered = () => markEntered?.();
  onTestFinished(() => {
    globalThis.__hangCount = undefined;
    globalThis.__hangEntered = undefined;
  });
  const { m } = await host({ sdk: true, publish: false, sdkSource: HANGING_ONCE_SDK });
  const hanging = probeClaudeModels(m, signal());
  await Promise.race([
    entered,
    Bun.sleep(5_000).then(() => {
      throw new Error('timed out waiting for hanging probe to enter supportedModels');
    }),
  ]);
  closeClaudeHostProbes();
  await expect(hanging).rejects.toMatchObject({ name: 'AbortError' });
  const recovered = await probeClaudeModels(m, signal());
  expect(recovered.models.map((row) => row.model)).toEqual(['sonnet']);
  expect(globalThis.__hangCount).toBe(2);
});
