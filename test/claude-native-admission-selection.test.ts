import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { buildClaudeArgv } from '../src/agent/claude/launch.ts';
import { writeClaudeCatalog } from '../src/agent/claude/native/catalog.ts';
import { type Discovery, loadCatalog } from '../src/agent/claude/native/discovery.ts';
import {
  type AgentSdk,
  claudeSdkDriverConfig,
} from '../src/agent/claude/native/driver.ts';
import { claudeModels } from '../src/agent/claude/native/models.ts';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import { buildEnvelope } from '../src/chat/compose.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import {
  currentSelection,
  readControlSelection,
  updateControlSelection,
} from '../src/control/selection.ts';
import { nativeDriver } from '../src/runtime/driver.ts';
import { readSelection, seedNativeSelection } from '../src/runtime/selection.ts';
import { ManagedRuntimeStatusWriter, managedRuntimeRoot } from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { createManagedSession } from '../src/session/create.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { offTheWire, standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

/**
 * What a caller cannot check for itself.
 *
 * A create passes a model NAME and gets a receipt back; nothing in that exchange shows what the
 * runtime did with the name. The durable selection written at admission is the evidence — every
 * other runtime already writes one, and this one did not, so a consumer verifying delivery had to
 * either trust the receipt or refuse the runtime.
 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const supported: readonly ModelInfo[] = [
  { value: 'default', displayName: 'Default', description: '' },
  { value: 'sonnet', displayName: 'Sonnet', description: '' },
];

async function discover(
  requested?: string,
  initialization?: 'no-inference',
  catalog: readonly ModelInfo[] = supported,
): Promise<Discovery> {
  const stateDir = mkdtempSync(join(tmpdir(), 'stitchmux-admission-selection-'));
  roots.push(stateDir);
  const m = makeMachine({ stateDir, rcPrefix: 'host-a', claudeNativeRuntime: true });
  const gen = '33333333-3333-4333-8333-333333333333';
  const session = makeSession({
    name: 'agent-a',
    uuid: gen,
    runtime: 'native',
    chatEnabled: true,
    initialization,
    // A native Claude session cannot open without one; the owner refuses first.
    registrationGeneration: gen,
    nativeSession: {
      runtime: 'claude',
      id: gen,
      version: 'claude-agent-sdk',
    },
    ...(requested === undefined
      ? {}
      : { modelSelection: { provider: 'claude', model: requested } }),
  });
  await writeSessionsUnlocked(m, [session]);
  const d: Discovery = {
    m,
    session,
    sdkSession: standIn({ supportedModels: async () => [...catalog] }),
    projection: new ClaudeNativeProjection(),
    report: async (error: unknown) => {
      throw error;
    },
  };
  await loadCatalog(d);
  d.projection.connected = true;
  await new ManagedRuntimeStatusWriter(m, session).write({
    ...d.projection.snapshot(
      {
        machine: m.rcPrefix,
        session: session.name,
        threadId: session.nativeSession?.id ?? session.uuid,
        generation: session.registrationGeneration ?? session.uuid,
        pid: process.pid,
        providerPid: process.pid,
        version: 'claude-agent-sdk',
      },
      [],
      false,
    ),
    registrationGeneration: session.registrationGeneration,
    nativeSession: session.nativeSession,
  });
  return d;
}

test('a chosen model is published as admission evidence, not only inside the receipt', async () => {
  const d = await discover('sonnet');
  const selection = readSelection(d.m, d.session);
  expect(selection?.options).toEqual({
    runtime: 'claude',
    model: { provider: 'claude', model: 'sonnet' },
  });
  // Revision zero: admission, not a turn that changed the model afterwards.
  expect(selection?.revision).toBe(0);
});

test('a model the runtime does not offer is never published as accepted', async () => {
  // Publishing it would turn a name that will fail at the first turn into evidence that it arrived,
  // and must never fall back to the runtime's default alias when an explicit model was requested.
  const d = await discover('a-model-that-does-not-exist');
  expect(readSelection(d.m, d.session)).toBeNull();
});

test('a session opened without an explicit model seeds the runtime-offered default alias and works for selection.* and messaging', async () => {
  const reversedCatalog: readonly ModelInfo[] = [
    { value: 'sonnet', displayName: 'Sonnet', description: '' },
    { value: 'default', displayName: 'Default', description: '' },
  ];
  const d = await discover(undefined, undefined, reversedCatalog);
  const selection = readSelection(d.m, d.session);
  if (selection === null) throw new Error('expected seeded default selection');
  expect(selection).toEqual({
    revision: 0,
    options: {
      runtime: 'claude',
      model: { provider: 'claude', model: 'default' },
    },
  });
  expect(d.projection.selection?.model).toEqual({ provider: 'claude', model: 'default' });
  expect(await currentSelection(d.m, d.session, new AbortController().signal)).toEqual(
    selection,
  );

  const target = managedPeer(d.m.rcPrefix, d.session);
  const registrationGeneration = d.session.registrationGeneration ?? '';
  const signal = new AbortController().signal;

  // `selection.read` succeeds at revision 0.
  const readResult = await readControlSelection(
    d.m,
    { target, registrationGeneration },
    signal,
  );
  expect(readResult.current).toEqual(selection);

  // Both message paths (`message.send` and `stitchmux msg` -> `appendMessage`) succeed on seeded default.
  const controlReceipt = await acceptControlMessage(
    d.m,
    cliPrincipal(d.m.rcPrefix),
    {
      target,
      registrationGeneration,
      messageId: crypto.randomUUID(),
      body: 'hello via control',
      defer: false,
      notBefore: null,
      task: null,
      images: [],
      communicationAuthorization,
    },
    signal,
  );
  expect(controlReceipt.accepted).toBe(true);
  expect(controlReceipt.turnOptions).toEqual(selection);

  const cliEnvelope = buildEnvelope(
    cliPrincipal(d.m.rcPrefix),
    target,
    'hello via cli msg',
    {
      defer: false,
      notBefore: null,
      task: null,
      communicationAuthorization,
    },
  );
  appendMessage(d.m, cliEnvelope);
  const stored = loadLedger(d.m).find((row) => row?.id === cliEnvelope.id);
  expect(stored?.turnOptions).toEqual(selection);

  // `selection.update` on a clean idle session opened without modelSelection advances revision 0 -> 1.
  const fresh = await discover(undefined, undefined, reversedCatalog);
  const updated = await updateControlSelection(
    fresh.m,
    {
      target: managedPeer(fresh.m.rcPrefix, fresh.session),
      registrationGeneration: fresh.session.registrationGeneration ?? '',
      operationId: crypto.randomUUID(),
      expectedRevision: 0,
      options: { runtime: 'claude', model: { provider: 'claude', model: 'sonnet' } },
    },
    signal,
  );
  expect(updated.current).toEqual({
    revision: 1,
    options: { runtime: 'claude', model: { provider: 'claude', model: 'sonnet' } },
  });
});

test('a session without an explicit model never invents an arbitrary catalog entry when default is absent', async () => {
  const withoutDefault: readonly ModelInfo[] = [
    { value: 'sonnet', displayName: 'Sonnet', description: '' },
    { value: 'opus', displayName: 'Opus', description: '' },
  ];
  const d = await discover(undefined, undefined, withoutDefault);
  const target = managedPeer(d.m.rcPrefix, d.session);
  const registrationGeneration = d.session.registrationGeneration ?? '';
  const signal = new AbortController().signal;

  expect(readSelection(d.m, d.session)).toBeNull();
  await expect(currentSelection(d.m, d.session, signal)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'Initial native selection has not been observed',
  });
  await expect(
    readControlSelection(d.m, { target, registrationGeneration }, signal),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'Initial native selection has not been observed',
  });
  await expect(
    acceptControlMessage(
      d.m,
      cliPrincipal(d.m.rcPrefix),
      {
        target,
        registrationGeneration,
        messageId: crypto.randomUUID(),
        body: 'must refuse without selection',
        defer: false,
        notBefore: null,
        task: null,
        images: [],
        communicationAuthorization,
      },
      signal,
    ),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'Initial native selection has not been observed',
  });
  const cliEnvelope = buildEnvelope(
    cliPrincipal(d.m.rcPrefix),
    target,
    'cli must refuse',
    {
      defer: false,
      notBefore: null,
      task: null,
      communicationAuthorization,
    },
  );
  expect(() => appendMessage(d.m, cliEnvelope)).toThrow(
    'Native selection is unavailable before message acceptance',
  );
});

test('inference-free admission fails closed when the runtime cannot verify the requested model', async () => {
  await expect(discover(undefined, 'no-inference')).rejects.toThrow(
    'verify the explicit model',
  );
  await expect(discover('unknown-model', 'no-inference')).rejects.toThrow(
    'verify the explicit model',
  );
  const selected = await discover('haiku');
  selected.session.initialization = 'no-inference';
  selected.session.modelSelection = { provider: 'claude', model: 'sonnet' };
  selected.sdkSession = standIn({ supportedModels: async () => offTheWire(undefined) });
  await expect(loadCatalog(selected)).rejects.toThrow(
    'requires the runtime model catalog',
  );
  const valid = await discover('sonnet', 'no-inference');
  expect(readSelection(valid.m, valid.session)?.options.model).toEqual({
    provider: 'claude',
    model: 'sonnet',
  });
});

test('stopped selection.update + restart prefers stored selection.json over retired create-time modelSelection', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'stitchmux-claude-restart-sel-'));
  roots.push(stateDir);
  const sdkDir = join(stateDir, 'sdk');
  mkdirSync(sdkDir);
  writeFileSync(join(sdkDir, 'sdk.mjs'), 'export function query() {}\n');
  const m = makeMachine({
    stateDir,
    rcPrefix: 'host-a',
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  const gen = '44444444-4444-4444-8444-444444444444';
  const siblingGen = '55555555-5555-4555-8555-555555555555';
  const session = makeSession({
    name: 'agent-retired',
    uuid: gen,
    runtime: 'native',
    initialization: 'no-inference',
    registrationGeneration: gen,
    nativeSession: { runtime: 'claude', id: gen, version: 'claude-agent-sdk' },
    modelSelection: { provider: 'claude', model: 'retired-model', effort: 'low' },
  });
  const sibling = makeSession({
    name: 'agent-catalog-host',
    uuid: siblingGen,
    runtime: 'native',
    registrationGeneration: siblingGen,
    nativeSession: { runtime: 'claude', id: siblingGen, version: 'claude-agent-sdk' },
  });
  await writeSessionsUnlocked(m, [session, sibling]);

  const catalogWithEffort: ModelInfo[] = [
    { value: 'default', displayName: 'Default', description: '' },
    {
      value: 'sonnet',
      displayName: 'Sonnet',
      description: '',
      supportedEffortLevels: ['low', 'high'],
    },
  ];
  await writeClaudeCatalog(m, sibling, claudeModels(catalogWithEffort, null));

  const fakeSdk: AgentSdk = { query: () => standIn({}) };
  // Negative control: before selection.json exists, driver config uses create-time modelSelection.
  expect(claudeSdkDriverConfig({ m, session, sdk: fakeSdk }).model).toBe('retired-model');

  const signal = new AbortController().signal;
  const target = managedPeer(m.rcPrefix, session);

  // Update stopped session via real `updateControlSelection` (`STOPPED_SELECTION_RUNTIMES`) — dropping `effort`.
  await updateControlSelection(
    m,
    {
      target,
      registrationGeneration: gen,
      operationId: crypto.randomUUID(),
      expectedRevision: 0,
      options: { runtime: 'claude', model: { provider: 'claude', model: 'sonnet' } },
    },
    signal,
  );
  expect(claudeSdkDriverConfig({ m, session, sdk: fakeSdk }).model).toBe('sonnet');

  // `loadCatalog` succeeds under `no-inference` even though `retired-model` is absent, drops old `effort: 'low'`,
  // and marks `sonnet` as `isDefault` in persisted `models.json`.
  const dCleared: Discovery = {
    m,
    session,
    sdkSession: standIn({ supportedModels: async () => catalogWithEffort }),
    projection: new ClaudeNativeProjection(),
    report: async (error: unknown) => {
      throw error;
    },
  };
  await loadCatalog(dCleared);
  expect(dCleared.projection.selection).toEqual({
    model: { provider: 'claude', model: 'sonnet' },
    options: { runtime: 'claude', model: { provider: 'claude', model: 'sonnet' } },
    source: 'admission',
    turnId: null,
  });
  const persistedModels = z
    .looseObject({
      models: z.array(z.looseObject({ id: z.string(), isDefault: z.boolean() })),
    })
    .parse(
      JSON.parse(
        readFileSync(join(managedRuntimeRoot(m, session), 'models.json'), 'utf8'),
      ),
    );
  expect(persistedModels.models.find((row) => row.id === 'sonnet')?.isDefault).toBe(true);
  expect(persistedModels.models.find((row) => row.id === 'default')?.isDefault).toBe(
    false,
  );

  // Second stopped `updateControlSelection` adds `effort: 'high'`, and `loadCatalog` reflects it.
  await updateControlSelection(
    m,
    {
      target,
      registrationGeneration: gen,
      operationId: crypto.randomUUID(),
      expectedRevision: 1,
      options: {
        runtime: 'claude',
        model: { provider: 'claude', model: 'sonnet' },
        effort: 'high',
      },
    },
    signal,
  );
  const dEffort: Discovery = {
    m,
    session,
    sdkSession: standIn({ supportedModels: async () => catalogWithEffort }),
    projection: new ClaudeNativeProjection(),
    report: async (error: unknown) => {
      throw error;
    },
  };
  await loadCatalog(dEffort);
  expect(dEffort.projection.selection).toEqual({
    model: { provider: 'claude', model: 'sonnet' },
    options: {
      runtime: 'claude',
      model: { provider: 'claude', model: 'sonnet' },
      effort: 'high',
    },
    source: 'admission',
    turnId: null,
  });

  // Session created without `modelSelection` but with stored `selection.json` still reports `source: 'admission'`.
  const noInitialSession = makeSession({
    name: 'agent-no-initial',
    uuid: '77777777-7777-4777-8777-777777777777',
    runtime: 'native',
    registrationGeneration: '77777777-7777-4777-8777-777777777777',
    nativeSession: {
      runtime: 'claude',
      id: '77777777-7777-4777-8777-777777777777',
      version: 'claude-agent-sdk',
    },
  });
  await seedNativeSelection(m, noInitialSession, {
    runtime: 'claude',
    model: { provider: 'claude', model: 'sonnet' },
  });
  const dNoInitial: Discovery = {
    m,
    session: noInitialSession,
    sdkSession: standIn({ supportedModels: async () => catalogWithEffort }),
    projection: new ClaudeNativeProjection(),
    report: async (error: unknown) => {
      throw error;
    },
  };
  await loadCatalog(dNoInitial);
  expect(dNoInitial.projection.selection?.source).toBe('admission');
  expect(dNoInitial.projection.selection?.model).toEqual({
    provider: 'claude',
    model: 'sonnet',
  });

  // Negative control: corrupt selection.json fails closed in `claudeSdkDriverConfig`.
  privateRuntimeDirectory(managedRuntimeRoot(m, session));
  writeFileSync(join(managedRuntimeRoot(m, session), 'selection.json'), '{not-json', {
    mode: 0o600,
  });
  expect(() => claudeSdkDriverConfig({ m, session, sdk: fakeSdk })).toThrow(
    'Session selection is unavailable',
  );
});

test('native Claude preflight and createManagedSession refuse caller flags before SDK resolution while interactive Claude keeps them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-claude-flags-'));
  roots.push(root);
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir);
  writeFileSync(join(sdkDir, 'sdk.mjs'), 'export function query() {}\n');
  const m = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });
  const mMissingSdk = makeMachine({
    stateDir: root,
    claudeNativeRuntime: true,
    claudeNativeSdk: join(root, 'does-not-exist'),
  });

  const driver = nativeDriver({ agent: 'claude', runtime: 'native' });
  if (driver === null) throw new Error('expected native Claude driver');
  const expectedFlagsError =
    'Claude native launch accepts typed configuration (modelSelection / selection.update), not caller flags after --';
  // Flags are rejected BEFORE checking SDK availability.
  expect(() => driver.preflight(mMissingSdk, ['--model', 'haiku'])).toThrow(
    expectedFlagsError,
  );
  expect(() => driver.preflight(m, [])).not.toThrow();

  // Real create path (`createManagedSession` -> `nativeDriver.preflight`) rejects non-empty flags too.
  await expect(
    createManagedSession(m, {
      name: 'bad-native-flags',
      dir: root,
      agent: 'claude',
      runtime: 'native',
      flags: ['--model', 'haiku'],
      router: false,
    }),
  ).rejects.toThrow(expectedFlagsError);

  // Interactive Claude does not use `nativeDriver` and still forwards `--` flags into its argv.
  expect(nativeDriver({ agent: 'claude', runtime: undefined })).toBeNull();
  const tuiSession = makeSession({
    name: 'tui-claude',
    agent: 'claude',
    flags: ['--model', 'haiku'],
  });
  const argv = buildClaudeArgv(tuiSession, m, 'stitchmux', false);
  expect(argv).toContain('--model');
  expect(argv).toContain('haiku');
});
