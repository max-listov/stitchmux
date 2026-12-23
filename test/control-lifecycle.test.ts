import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managedPeer } from '../src/chat/identity.ts';
import { archiveControlSession } from '../src/control/archive.ts';
import {
  CREATE_RECEIPT_TTL_MS,
  createReceiptsPath,
  fingerprint,
  loadCreateReceipts,
  MAX_CREATE_RECEIPTS,
  normalizeWorkspace,
  pruneStoredCreateReceipts,
  settledCreateRequest,
} from '../src/control/createReceipts.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import type { CreateManagedInput } from '../src/session/create.ts';
import { removeRegisteredSession } from '../src/session/lifecycle.ts';
import { loadSessions, writeSessionsUnlocked } from '../src/session/registry.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

test('control create request is durable and idempotent across a lost reply', async () => {
  const stateDir = shortTempDir('stitchmux-control-lifecycle-');
  const workspace = shortTempDir('stitchmux-control-workspace-');
  const m = makeMachine({ stateDir, rcPrefix: 'host-a' });
  const requestId = crypto.randomUUID();
  let calls = 0;
  const create = async (_machine: typeof m, input: CreateManagedInput) => {
    calls++;
    await Bun.sleep(10);
    const session = makeSession({
      name: input.name,
      dir: input.dir,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: input.registrationGeneration,
      chatEnabled: true,
    });
    await writeSessionsUnlocked(m, [session]);
    return session;
  };
  const [first, duplicate] = await Promise.all([
    createControlSession(
      m,
      { requestId, name: 'worker', workspace, flags: [] },
      new AbortController().signal,
      create,
    ),
    createControlSession(
      m,
      { requestId, name: 'worker', workspace, flags: [] },
      new AbortController().signal,
      create,
    ),
  ]);
  expect(calls).toBe(1);
  expect(first.target).toEqual(duplicate.target);
  expect([first.duplicate, duplicate.duplicate].sort()).toEqual([false, true]);
  expect(first.driverCapabilities).toMatchObject({ runtime: 'codex', delegation: true });
  expect(duplicate.driverCapabilities).toEqual(first.driverCapabilities);
  // Retrying an omitted-runtime Codex create with explicit `runtime: 'codex'` hits the same
  // idempotency fingerprint and returns the same driverCapabilities.
  const explicitRetry = await createControlSession(
    m,
    { requestId, runtime: 'codex', name: 'worker', workspace, flags: [] },
    new AbortController().signal,
    create,
  );
  expect(calls).toBe(1);
  expect(explicitRetry.duplicate).toBe(true);
  expect(explicitRetry.driverCapabilities).toEqual(first.driverCapabilities);
  // Pre-existing Codex create-requests.json rows saved without `runtime` also return
  // driverCapabilities on duplicate replay.
  const preExistingState = makeMachine({
    ...m,
    stateDir: shortTempDir('stitchmux-control-preexisting-'),
  });
  const preExistingId = crypto.randomUUID();
  const preExistingGen = crypto.randomUUID();
  const normalizedWorkspace = normalizeWorkspace(workspace);
  const preExistingSession = makeSession({
    name: 'preexisting',
    dir: normalizedWorkspace,
    uuid: crypto.randomUUID(),
    agent: 'codex',
    runtime: 'app-server',
    registrationGeneration: preExistingGen,
    chatEnabled: true,
  });
  await writeSessionsUnlocked(preExistingState, [preExistingSession]);
  mkdirSync(join(preExistingState.stateDir, 'control'), { recursive: true, mode: 0o700 });
  const preCanonical = { name: 'preexisting', workspace: normalizedWorkspace, flags: [] };
  writeFileSync(
    join(preExistingState.stateDir, 'control', 'create-requests.json'),
    JSON.stringify([
      {
        requestId: preExistingId,
        fingerprint: fingerprint(preCanonical),
        generation: preExistingGen,
        ...preCanonical,
        status: 'complete',
        threadId: preExistingSession.uuid,
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]),
    { mode: 0o600 },
  );
  const replayed = await createControlSession(
    preExistingState,
    {
      requestId: preExistingId,
      runtime: 'codex',
      name: 'preexisting',
      workspace,
      flags: [],
    },
    new AbortController().signal,
    create,
  );
  expect(replayed.duplicate).toBe(true);
  expect(replayed.driverCapabilities).toMatchObject({
    runtime: 'codex',
    delegation: true,
  });
  expect(loadSessions(m)).toHaveLength(1);
  await expect(
    createControlSession(
      m,
      { requestId, name: 'other', workspace, flags: [] },
      new AbortController().signal,
      create,
    ),
  ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

  const secondState = makeMachine({
    ...m,
    stateDir: shortTempDir('stitchmux-control-lost-'),
  });
  const lostId = crypto.randomUUID();
  const lost = async (_machine: typeof m, input: CreateManagedInput) => {
    const session = makeSession({
      name: input.name,
      dir: input.dir,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: input.registrationGeneration,
    });
    await writeSessionsUnlocked(secondState, [session]);
    throw new Error('reply lost after promotion');
  };
  const reconciled = await createControlSession(
    secondState,
    { requestId: lostId, name: 'lost', workspace, flags: [] },
    new AbortController().signal,
    lost,
  );
  const registered = loadSessions(secondState)[0];
  assert(registered);
  expect(reconciled.target.threadId).toBe(registered.uuid);
});

test('archive is exact, idempotent and keeps the canonical registry identity', async () => {
  const tmuxBin = Bun.which('tmux');
  assert(tmuxBin, 'tmux must be installed for lifecycle tests');
  const m = makeMachine({
    stateDir: shortTempDir('stitchmux-control-archive-'),
    rcPrefix: 'host-a',
    tmuxBin,
  });
  const session = makeSession({
    name: `test-${crypto.randomUUID()}`,
    agent: 'codex',
    runtime: 'app-server',
  });
  await writeSessionsUnlocked(m, [session]);
  const target = managedPeer(m.rcPrefix, session);
  expect(await archiveControlSession(m, target)).toMatchObject({
    archived: true,
    duplicate: false,
    stopped: false,
  });
  expect(loadSessions(m)[0]).toMatchObject({ uuid: session.uuid, archived: true });
  expect(await archiveControlSession(m, target)).toMatchObject({
    archived: true,
    duplicate: true,
    stopped: false,
  });
  await expect(
    archiveControlSession(m, { ...target, threadId: crypto.randomUUID() }),
  ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
});

test('a retry of a create that already finished is answered, not refused as busy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-create-receipt-'));
  try {
    const m = makeMachine({ stateDir: root });
    const requestId = '55555555-5555-4555-8555-555555555555';
    const generation = '77777777-7777-4777-8777-777777777777';
    const liveSession = makeSession({
      name: 'agent-a',
      dir: '/src/agent-a',
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: generation,
    });
    await writeSessionsUnlocked(m, [liveSession]);
    mkdirSync(join(root, 'control'), { recursive: true, mode: 0o700 });
    const row = {
      requestId,
      fingerprint: 'f'.repeat(64),
      generation,
      name: 'agent-a',
      workspace: '/src/agent-a',
      flags: [],
      threadId: liveSession.uuid,
      error: null,
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const path = join(root, 'control', 'create-requests.json');
    // Still running: two runs of one create are a race, so a retry must still queue behind it.
    writeFileSync(path, JSON.stringify([row]), { mode: 0o600 });
    expect(settledCreateRequest(m, requestId)).toBe(false);
    // Finished for an existing session within TTL: the receipt is durable evidence, and answering
    // from it does no work — which is what lets the retry skip an admission slot instead of being
    // told BUSY about a session that exists.
    writeFileSync(path, JSON.stringify([{ ...row, status: 'complete' }]), {
      mode: 0o600,
    });
    expect(settledCreateRequest(m, requestId)).toBe(true);
    expect(settledCreateRequest(m, '66666666-6666-4666-8666-666666666666')).toBe(false);
    // Expired receipt is no longer settled (a retry will re-enter normal admission).
    const expiredAt = new Date(Date.now() - CREATE_RECEIPT_TTL_MS - 1_000).toISOString();
    writeFileSync(
      path,
      JSON.stringify([
        { ...row, status: 'complete', createdAt: expiredAt, updatedAt: expiredAt },
      ]),
      { mode: 0o600 },
    );
    expect(settledCreateRequest(m, requestId)).toBe(false);
    // Receipt whose session was removed is no longer settled either.
    writeFileSync(path, JSON.stringify([{ ...row, status: 'complete' }]), {
      mode: 0o600,
    });
    await writeSessionsUnlocked(m, []);
    expect(settledCreateRequest(m, requestId)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeStoredReceipt(
  overrides: {
    requestId?: string | undefined;
    generation?: string | undefined;
    name?: string | undefined;
    workspace?: string | undefined;
    status?: 'pending' | 'complete' | 'failed' | undefined;
    threadId?: string | null | undefined;
    error?: string | null | undefined;
    createdAt?: string | undefined;
    updatedAt?: string | undefined;
  } = {},
) {
  const now = new Date().toISOString();
  const name = overrides.name ?? `worker-${crypto.randomUUID().slice(0, 8)}`;
  const workspace = overrides.workspace ?? '/tmp/workspace';
  const status = overrides.status ?? 'complete';
  return {
    requestId: overrides.requestId ?? crypto.randomUUID(),
    fingerprint: fingerprint({ name, workspace, flags: [] }),
    generation: overrides.generation ?? crypto.randomUUID(),
    name,
    workspace,
    flags: [],
    status,
    threadId: overrides.threadId ?? (status === 'complete' ? crypto.randomUUID() : null),
    error: overrides.error ?? (status === 'failed' ? 'boom' : null),
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

test('257th create succeeds after older sessions are removed or receipts expire while live retries stay idempotent', async () => {
  const workspace = shortTempDir('stitchmux-create-prune-ws-');
  const normalizedWorkspace = normalizeWorkspace(workspace);
  const makeStubCreate = (machine: ReturnType<typeof makeMachine>) => {
    let calls = 0;
    const create = async (_m: typeof machine, input: CreateManagedInput) => {
      calls++;
      const session = makeSession({
        name: input.name,
        dir: input.dir,
        uuid: crypto.randomUUID(),
        agent: 'codex',
        runtime: 'app-server',
        registrationGeneration: input.registrationGeneration,
        chatEnabled: true,
      });
      await writeSessionsUnlocked(machine, [...loadSessions(machine), session]);
      return session;
    };
    return { create, getCalls: () => calls };
  };

  // Case 1: 256 complete receipts on disk whose sessions were already removed.
  const removedState = makeMachine({
    stateDir: shortTempDir('stitchmux-create-prune-removed-'),
    rcPrefix: 'host-a',
  });
  mkdirSync(join(removedState.stateDir, 'control'), { recursive: true, mode: 0o700 });
  const orphanedRows = Array.from({ length: MAX_CREATE_RECEIPTS }, (_, i) =>
    makeStoredReceipt({ name: `gone-${i}`, workspace: normalizedWorkspace }),
  );
  writeFileSync(createReceiptsPath(removedState), JSON.stringify(orphanedRows), {
    mode: 0o600,
  });
  const stub1 = makeStubCreate(removedState);
  const freshRequestId = crypto.randomUUID();
  const created = await createControlSession(
    removedState,
    { requestId: freshRequestId, name: 'fresh-257', workspace, flags: [] },
    new AbortController().signal,
    stub1.create,
  );
  expect(created.duplicate).toBe(false);
  expect(stub1.getCalls()).toBe(1);
  // Persisted file was compacted to just the new live receipt.
  const onDiskAfterRemoved = JSON.parse(
    readFileSync(createReceiptsPath(removedState), 'utf8'),
  );
  expect(onDiskAfterRemoved).toHaveLength(1);
  expect(onDiskAfterRemoved[0].requestId).toBe(freshRequestId);
  // Retrying the same requestId within TTL still returns the same receipt without creating again.
  const retry = await createControlSession(
    removedState,
    { requestId: freshRequestId, name: 'fresh-257', workspace, flags: [] },
    new AbortController().signal,
    stub1.create,
  );
  expect(retry.duplicate).toBe(true);
  expect(retry.target).toEqual(created.target);
  expect(stub1.getCalls()).toBe(1);

  // Case 2: 256 complete receipts whose sessions still exist, but receipts are past TTL.
  const expiredState = makeMachine({
    stateDir: shortTempDir('stitchmux-create-prune-expired-'),
    rcPrefix: 'host-a',
  });
  mkdirSync(join(expiredState.stateDir, 'control'), { recursive: true, mode: 0o700 });
  const expiredAt = new Date(Date.now() - CREATE_RECEIPT_TTL_MS - 60_000).toISOString();
  const expiredSessions = Array.from({ length: MAX_CREATE_RECEIPTS }, (_, i) =>
    makeSession({
      name: `old-${i}`,
      dir: normalizedWorkspace,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: crypto.randomUUID(),
    }),
  );
  await writeSessionsUnlocked(expiredState, expiredSessions);
  const expiredRows = expiredSessions.map((s) =>
    makeStoredReceipt({
      name: s.name,
      generation: s.registrationGeneration,
      workspace: normalizedWorkspace,
      threadId: s.uuid,
      createdAt: expiredAt,
      updatedAt: expiredAt,
    }),
  );
  writeFileSync(createReceiptsPath(expiredState), JSON.stringify(expiredRows), {
    mode: 0o600,
  });
  const stub2 = makeStubCreate(expiredState);
  const afterExpiry = await createControlSession(
    expiredState,
    { requestId: crypto.randomUUID(), name: 'after-ttl-257', workspace, flags: [] },
    new AbortController().signal,
    stub2.create,
  );
  expect(afterExpiry.duplicate).toBe(false);
  expect(stub2.getCalls()).toBe(1);
  expect(JSON.parse(readFileSync(createReceiptsPath(expiredState), 'utf8'))).toHaveLength(
    1,
  );
});

test('removing a registered session prunes its create receipt and capacity still guards 256 live receipts', async () => {
  const tmuxBin = Bun.which('tmux');
  assert(tmuxBin, 'tmux must be installed for lifecycle tests');
  const workspace = shortTempDir('stitchmux-create-remove-ws-');
  const normalizedWorkspace = normalizeWorkspace(workspace);

  // 1. removeRegisteredSession clears the removed session's receipt from create-requests.json.
  const rmState = makeMachine({
    stateDir: shortTempDir('stitchmux-create-remove-'),
    rcPrefix: 'host-a',
    tmuxBin,
  });
  const createInto = async (_m: typeof rmState, input: CreateManagedInput) => {
    const session = makeSession({
      name: input.name,
      dir: input.dir,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: input.registrationGeneration,
      chatEnabled: true,
    });
    await writeSessionsUnlocked(rmState, [...loadSessions(rmState), session]);
    return session;
  };
  await createControlSession(
    rmState,
    { requestId: crypto.randomUUID(), name: 'keep-me', workspace, flags: [] },
    new AbortController().signal,
    createInto,
  );
  await createControlSession(
    rmState,
    { requestId: crypto.randomUUID(), name: 'drop-me', workspace, flags: [] },
    new AbortController().signal,
    createInto,
  );
  expect(loadCreateReceipts(rmState).map((r) => r.name)).toEqual(['keep-me', 'drop-me']);
  expect(await removeRegisteredSession(rmState, 'drop-me')).not.toBeNull();
  const afterRmOnDisk = JSON.parse(readFileSync(createReceiptsPath(rmState), 'utf8'));
  expect(afterRmOnDisk.map((r: { name: string }) => r.name)).toEqual(['keep-me']);

  // 2. pruneStoredCreateReceipts compacts a full 256-row store on startup without waiting for a create.
  const startupState = makeMachine({
    stateDir: shortTempDir('stitchmux-create-startup-prune-'),
    rcPrefix: 'host-a',
  });
  mkdirSync(join(startupState.stateDir, 'control'), { recursive: true, mode: 0o700 });
  const liveSession = makeSession({
    name: 'still-here',
    dir: normalizedWorkspace,
    uuid: crypto.randomUUID(),
    agent: 'codex',
    runtime: 'app-server',
    registrationGeneration: crypto.randomUUID(),
  });
  await writeSessionsUnlocked(startupState, [liveSession]);
  const oldIso = new Date(Date.now() - CREATE_RECEIPT_TTL_MS - 10_000).toISOString();
  const mixed = [
    ...Array.from({ length: 230 }, (_, i) =>
      makeStoredReceipt({ name: `deleted-${i}`, workspace: normalizedWorkspace }),
    ),
    ...Array.from({ length: 23 }, (_, i) =>
      makeStoredReceipt({
        name: `failed-old-${i}`,
        workspace: normalizedWorkspace,
        status: 'failed',
        createdAt: oldIso,
        updatedAt: oldIso,
      }),
    ),
    makeStoredReceipt({
      name: 'stale-pending',
      workspace: normalizedWorkspace,
      status: 'pending',
      createdAt: oldIso,
      updatedAt: oldIso,
    }),
    makeStoredReceipt({
      name: liveSession.name,
      generation: liveSession.registrationGeneration,
      workspace: normalizedWorkspace,
      threadId: liveSession.uuid,
    }),
    makeStoredReceipt({
      name: 'in-flight-pending',
      workspace: normalizedWorkspace,
      status: 'pending',
    }),
  ];
  expect(mixed).toHaveLength(MAX_CREATE_RECEIPTS);
  writeFileSync(createReceiptsPath(startupState), JSON.stringify(mixed), {
    mode: 0o600,
  });
  expect(await pruneStoredCreateReceipts(startupState)).toBe(254);
  const keptOnDisk = JSON.parse(readFileSync(createReceiptsPath(startupState), 'utf8'));
  expect(keptOnDisk.map((r: { name: string }) => r.name)).toEqual([
    'still-here',
    'in-flight-pending',
  ]);

  // 3. Negative control: 256 live non-expired receipts still enforce CREATE_CAPACITY.
  const fullLiveState = makeMachine({
    stateDir: shortTempDir('stitchmux-create-full-live-'),
    rcPrefix: 'host-a',
  });
  mkdirSync(join(fullLiveState.stateDir, 'control'), { recursive: true, mode: 0o700 });
  const liveSessions = Array.from({ length: MAX_CREATE_RECEIPTS }, (_, i) =>
    makeSession({
      name: `live-${i}`,
      dir: normalizedWorkspace,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: crypto.randomUUID(),
    }),
  );
  await writeSessionsUnlocked(fullLiveState, liveSessions);
  const liveRows = liveSessions.map((s) =>
    makeStoredReceipt({
      name: s.name,
      generation: s.registrationGeneration,
      workspace: normalizedWorkspace,
      threadId: s.uuid,
    }),
  );
  writeFileSync(createReceiptsPath(fullLiveState), JSON.stringify(liveRows), {
    mode: 0o600,
  });
  await expect(
    createControlSession(
      fullLiveState,
      { requestId: crypto.randomUUID(), name: 'overflow-257', workspace, flags: [] },
      new AbortController().signal,
      async () => {
        throw new Error('must not be called at live capacity');
      },
    ),
  ).rejects.toMatchObject({ code: 'CREATE_CAPACITY' });

  // 4. Failed receipts do not starve live session creation when the store reaches 256.
  const failedAt = new Date(Date.now() - 5_000).toISOString();
  const withOneFailed = [
    ...liveRows.slice(0, MAX_CREATE_RECEIPTS - 1),
    makeStoredReceipt({
      name: 'failed-recent',
      workspace: normalizedWorkspace,
      status: 'failed',
      createdAt: failedAt,
      updatedAt: failedAt,
    }),
  ];
  writeFileSync(createReceiptsPath(fullLiveState), JSON.stringify(withOneFailed), {
    mode: 0o600,
  });
  const evictedCreated = await createControlSession(
    fullLiveState,
    { requestId: crypto.randomUUID(), name: 'evicts-failed', workspace, flags: [] },
    new AbortController().signal,
    async (_m, input) => {
      const session = makeSession({
        name: input.name,
        dir: input.dir,
        uuid: crypto.randomUUID(),
        agent: 'codex',
        runtime: 'app-server',
        registrationGeneration: input.registrationGeneration,
        chatEnabled: true,
      });
      await writeSessionsUnlocked(fullLiveState, [
        ...loadSessions(fullLiveState),
        session,
      ]);
      return session;
    },
  );
  expect(evictedCreated.duplicate).toBe(false);
  expect(loadCreateReceipts(fullLiveState)).toHaveLength(MAX_CREATE_RECEIPTS);
  expect(loadCreateReceipts(fullLiveState).some((r) => r.name === 'failed-recent')).toBe(
    false,
  );
});
