import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OwnedCodexSnapshotSchema } from '../src/agent/codex/owned/schema.ts';
import { OwnedCodexStatusWriter } from '../src/agent/codex/owned/status.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { MESSAGE_OPERATION_LIMITS } from '../src/chat/messageOperationSchema.ts';
import {
  advanceMessageOperation,
  prepareMessageOperation,
} from '../src/chat/messageOperationStore.ts';
import { readMessageOperation } from '../src/control/messageOperation.ts';
import { runtimeInputPath, writeRuntimeInput } from '../src/runtime/input.ts';
import {
  NATIVE_RUNTIME_TTL_MS,
  type NativeTurn,
} from '../src/runtime/projectionSchema.ts';
import { ManagedRuntimeSnapshotSchema } from '../src/runtime/schema.ts';
import { ManagedRuntimeStatusWriter, managedRuntimeRoot } from '../src/runtime/status.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { makeCli, makeMachine, makeSession } from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});
async function fixture(runtime: 'codex' | 'opencode' = 'codex') {
  const root = mkdtempSync('/tmp/stitchmux-correlation-');
  roots.push(root);
  const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
  const s = makeSession({
    agent: runtime,
    runtime: runtime === 'codex' ? 'app-server' : 'native',
    registrationGeneration: crypto.randomUUID(),
    ...(runtime === 'opencode'
      ? { nativeSession: { runtime, id: 'ses_native', version: '1.18.20' } }
      : {}),
  });
  await writeSessionsUnlocked(m, [s]);
  const from = makeCli('host-b');
  const input = {
    target: managedPeer(m.rcPrefix, s),
    registrationGeneration: s.registrationGeneration ?? '',
    messageId: crypto.randomUUID(),
  };
  const read = (now?: number) => readMessageOperation(m, from, input, now);
  return {
    m,
    s,
    from,
    input,
    read,
    prepare: (now?: number) =>
      prepareMessageOperation(m, s, from, input.messageId, 'a'.repeat(64), now),
    advance: (
      phase: Parameters<typeof advanceMessageOperation>[3],
      turn: string | null = null,
      now?: number,
    ) => advanceMessageOperation(m, s, input.messageId, phase, turn, now),
  };
}

for (const runtime of ['codex', 'opencode'] satisfies Array<'codex' | 'opencode'>) {
  test(`${runtime}: exact durable binding survives pickup/history eviction and reopened readers`, async () => {
    const f = await fixture(runtime);
    expect(f.read().outcome).toBe('unavailable');
    f.prepare();
    expect(f.read().evidence?.state).toBe('uncertain');
    f.advance('queued');
    expect(f.read().evidence).toMatchObject({ state: 'queued', turnId: null });
    f.advance('uncertain');
    f.advance('admitted', 'turn-exact');
    expect(() => f.advance('admitted', 'turn-other')).toThrow('evidence is unavailable');
    f.advance('completed', 'turn-exact');
    const complete = f.read();
    f.prepare();
    f.advance('queued');
    f.advance('uncertain');
    expect(f.read()).toEqual(complete);
    expect(readMessageOperation(f.m, f.from, f.input)).toEqual(complete);
    expect(complete.evidence).toMatchObject({
      state: 'completed',
      turnId: 'turn-exact',
      nativeSession: { runtime },
    });
    expect(complete.evidence?.expiresAt).not.toBeNull();
  });
}

test('caller/target/registration isolation, missing evidence and corruption fail closed', async () => {
  const f = await fixture();
  f.prepare();
  f.advance('queued');
  expect(readMessageOperation(f.m, makeCli('host-c'), f.input).outcome).toBe(
    'unavailable',
  );
  expect(
    readMessageOperation(f.m, f.from, { ...f.input, messageId: crypto.randomUUID() })
      .outcome,
  ).toBe('unavailable');
  expect(
    readMessageOperation(f.m, f.from, {
      ...f.input,
      registrationGeneration: crypto.randomUUID(),
    }).outcome,
  ).toBe('unavailable');
  expect(
    readMessageOperation(f.m, f.from, {
      ...f.input,
      target: { ...f.input.target, threadId: crypto.randomUUID() },
    }).outcome,
  ).toBe('unavailable');
  const path = join(managedRuntimeRoot(f.m, f.s), 'message-receipts.json');
  writeFileSync(path, '{invalid', { mode: 0o600 });
  expect(f.read()).toMatchObject({ outcome: 'unavailable', evidence: null });
  expect(() => f.prepare()).toThrow();
  writeFileSync(path, 'x'.repeat(MESSAGE_OPERATION_LIMITS.bytes + 1), { mode: 0o600 });
  expect(f.read()).toMatchObject({ outcome: 'unavailable', evidence: null });
});

test('expiry is explicit and bounded eviction never removes pending operations', async () => {
  const f = await fixture();
  const now = Date.now();
  f.prepare(now);
  f.advance('completed', 'turn-exact', now);
  expect(f.read(now + MESSAGE_OPERATION_LIMITS.terminalTtlMs)).toMatchObject({
    outcome: 'expired',
    evidence: null,
  });
  for (let i = 1; i < MESSAGE_OPERATION_LIMITS.records; i++)
    prepareMessageOperation(f.m, f.s, f.from, crypto.randomUUID(), 'a'.repeat(64), now);
  prepareMessageOperation(f.m, f.s, f.from, crypto.randomUUID(), 'a'.repeat(64), now);
  expect(f.read().outcome).toBe('unavailable');
  expect(() =>
    prepareMessageOperation(f.m, f.s, f.from, crypto.randomUUID(), 'a'.repeat(64), now),
  ).toThrow('capacity');
});

test('identical input fingerprints keep distinct UUIDs and immutable native bindings', async () => {
  const f = await fixture();
  f.prepare();
  f.advance('admitted', 'first');
  const second = { ...f.input, messageId: crypto.randomUUID() };
  prepareMessageOperation(f.m, f.s, f.from, second.messageId, 'a'.repeat(64));
  advanceMessageOperation(f.m, f.s, second.messageId, 'queued');
  expect(() =>
    advanceMessageOperation(f.m, f.s, second.messageId, 'admitted', 'first'),
  ).toThrow('evidence is unavailable');
  expect(readMessageOperation(f.m, f.from, second).evidence).toMatchObject({
    state: 'queued',
    turnId: null,
  });
  f.advance('completed', 'first');
  advanceMessageOperation(f.m, f.s, second.messageId, 'completed', 'second');
  expect(f.read().evidence?.turnId).toBe('first');
  expect(readMessageOperation(f.m, f.from, second).evidence?.turnId).toBe('second');
  expect(() =>
    prepareMessageOperation(f.m, f.s, f.from, second.messageId, 'b'.repeat(64)),
  ).toThrow();
  expect(JSON.stringify(f.read())).not.toContain('principal');
  expect(JSON.stringify(f.read())).not.toContain(f.m.stateDir);
});

async function writeLiveStatus(
  f: Awaited<ReturnType<typeof fixture>>,
  options: {
    now?: number;
    pid?: number;
    connected?: boolean;
    ttlMs?: number;
    turn?: NativeTurn | null;
  } = {},
) {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? NATIVE_RUNTIME_TTL_MS;
  const base = {
    protocol: 1 as const,
    provider: f.s.agent,
    machine: f.m.rcPrefix,
    session: f.s.name,
    threadId: f.s.uuid,
    generation: crypto.randomUUID(),
    sequence: 1,
    pid: options.pid ?? process.pid,
    providerPid: options.pid ?? process.pid,
    version: '1.0.0',
    connected: options.connected ?? true,
    state:
      options.turn?.status === 'inProgress' ? ('working' as const) : ('idle' as const),
    reason: null,
    observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    turn: options.turn ?? null,
    events: [],
    nativeSequence: 0,
    nativeItems: [],
    pendingRequests: [],
    nativeSelection: null,
  };
  if (f.s.agent === 'codex') {
    const writer = new OwnedCodexStatusWriter(f.m, f.s.name);
    await writer.write(OwnedCodexSnapshotSchema.parse({ ...base, provider: 'codex' }));
  } else {
    const writer = new ManagedRuntimeStatusWriter(f.m, f.s);
    await writer.write(
      ManagedRuntimeSnapshotSchema.parse({
        ...base,
        registrationGeneration: f.s.registrationGeneration,
        nativeSession: f.s.nativeSession,
      }),
    );
  }
}

for (const runtime of ['codex', 'opencode'] satisfies Array<'codex' | 'opencode'>) {
  test(`${runtime}: live input.json in queued/dispatching projects queued instead of false uncertain, then transitions smoothly to admitted`, async () => {
    const f = await fixture(runtime);
    const now = Date.now();
    await writeLiveStatus(f, { now });
    f.prepare(now);
    f.advance('queued', null, now);
    // Simulate dispatchNativePick advancing the durable receipt to `uncertain` before writing input.json.
    f.advance('uncertain', null, now);

    // Without matching input.json on disk, receipt stays fail-closed `uncertain`.
    expect(f.read(now).evidence).toMatchObject({ state: 'uncertain', turnId: null });

    // Once input.json holds this message in `queued`, readMessageOperation projects `queued`.
    const nativeId = runtime === 'codex' ? f.input.messageId : 'msg_live_1';
    await writeRuntimeInput(f.m, f.s, {
      messageId: f.input.messageId,
      nativeId,
      text: 'hello',
      phase: 'queued',
      kind: 'message',
    });
    expect(f.read(now).evidence).toMatchObject({ state: 'queued', turnId: null });

    // While owner is live and actively `dispatching` within the in-flight window, state stays `queued`.
    await writeRuntimeInput(f.m, f.s, {
      messageId: f.input.messageId,
      nativeId,
      text: 'hello',
      phase: 'dispatching',
      kind: 'message',
      ...(runtime === 'codex' ? { dispatchedAt: new Date(now).toISOString() } : {}),
    });
    expect(f.read(now + 1_000).evidence).toMatchObject({ state: 'queued', turnId: null });

    // Owner confirms `accepted` -> immediately projects `admitted` with turnId.
    const turnId = runtime === 'codex' ? 'turn-codex-live' : nativeId;
    await writeRuntimeInput(f.m, f.s, {
      messageId: f.input.messageId,
      nativeId,
      text: 'hello',
      phase: 'accepted',
      kind: 'message',
      ...(runtime === 'codex' ? { turnId } : {}),
    });
    expect(f.read(now + 1_500).evidence).toMatchObject({ state: 'admitted', turnId });
  });
}

test('negative controls: dead owner, expired lease, stale dispatch, failed turn, foreign messageId, command kind, corrupt input, and explicit uncertain never project queued', async () => {
  const f = await fixture('codex');
  const now = Date.now();
  f.prepare(now);
  f.advance('queued', null, now);
  f.advance('uncertain', null, now);

  // 1. Different messageId in input.json (`queued`) stays `uncertain`.
  await writeRuntimeInput(f.m, f.s, {
    messageId: crypto.randomUUID(),
    nativeId: 'other-msg',
    text: 'other',
    phase: 'queued',
    kind: 'message',
  });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 2. Command slot (`kind: 'command'`) with matching messageId stays `uncertain`.
  await writeRuntimeInput(f.m, f.s, {
    messageId: f.input.messageId,
    nativeId: f.input.messageId,
    text: '/compact',
    phase: 'queued',
    kind: 'command',
  });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 3. `dispatching` with NO status.json (missing owner) stays `uncertain`.
  await writeRuntimeInput(f.m, f.s, {
    messageId: f.input.messageId,
    nativeId: f.input.messageId,
    text: 'hello',
    phase: 'dispatching',
    dispatchedAt: new Date(now).toISOString(),
    kind: 'message',
  });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 4. `dispatching` with dead owner PID stays `uncertain`.
  await writeLiveStatus(f, { now, pid: 999_999 });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 5. `dispatching` with live PID but disconnected runtime stays `uncertain`.
  await writeLiveStatus(f, { now, connected: false });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 6. `dispatching` with expired lease stays `uncertain`.
  await writeLiveStatus(f, { now });
  expect(f.read(now + NATIVE_RUNTIME_TTL_MS + 1).evidence?.state).toBe('uncertain');

  // 7. `dispatching` with live lease but stale `dispatchedAt` (> 30s old) stays `uncertain`.
  await writeLiveStatus(f, { now: now + 35_000 });
  expect(f.read(now + 35_000).evidence?.state).toBe('uncertain');

  // 8. `dispatching` with malformed `dispatchedAt` stays `uncertain`.
  await writeRuntimeInput(f.m, f.s, {
    messageId: f.input.messageId,
    nativeId: f.input.messageId,
    text: 'hello',
    phase: 'dispatching',
    dispatchedAt: 'not-a-timestamp',
    kind: 'message',
  });
  await writeLiveStatus(f, { now });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 9. `dispatching` whose live snapshot already recorded the turn as `failed` stays `uncertain`.
  await writeRuntimeInput(f.m, f.s, {
    messageId: f.input.messageId,
    nativeId: f.input.messageId,
    text: 'hello',
    phase: 'dispatching',
    dispatchedAt: new Date(now).toISOString(),
    kind: 'message',
  });
  await writeLiveStatus(f, {
    now,
    turn: {
      id: f.input.messageId,
      status: 'failed',
      startedAt: new Date(now).toISOString(),
    },
  });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 10. Explicit `input.phase === 'uncertain'` stays `uncertain` even with live healthy owner.
  await writeLiveStatus(f, { now });
  await writeRuntimeInput(f.m, f.s, {
    messageId: f.input.messageId,
    nativeId: f.input.messageId,
    text: 'hello',
    phase: 'uncertain',
    kind: 'message',
  });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 11. Corrupt `input.json` fails closed to `uncertain`.
  writeFileSync(runtimeInputPath(f.m, f.s), '{corrupt', { mode: 0o600 });
  expect(f.read(now).evidence?.state).toBe('uncertain');

  // 12. Uncommitted `preparing` receipt stays `uncertain` even if `input.json` says `queued`.
  const preparing = await fixture('codex');
  preparing.prepare(now);
  await writeRuntimeInput(preparing.m, preparing.s, {
    messageId: preparing.input.messageId,
    nativeId: preparing.input.messageId,
    text: 'hello',
    phase: 'queued',
    kind: 'message',
  });
  expect(preparing.read(now).evidence?.state).toBe('uncertain');

  // 13. Even if journal is still `queued`, explicit `input.phase === 'uncertain'` surfaces `uncertain`.
  const explicitUncertain = await fixture('codex');
  explicitUncertain.prepare(now);
  explicitUncertain.advance('queued', null, now);
  await writeRuntimeInput(explicitUncertain.m, explicitUncertain.s, {
    messageId: explicitUncertain.input.messageId,
    nativeId: explicitUncertain.input.messageId,
    text: 'hello',
    phase: 'uncertain',
    kind: 'message',
  });
  expect(explicitUncertain.read(now).evidence?.state).toBe('uncertain');
});
