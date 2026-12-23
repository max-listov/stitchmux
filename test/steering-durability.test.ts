import { expect, test } from 'bun:test';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { senderJudge } from '../src/context/messageSender.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { steerNativeTurn } from '../src/steering/service.ts';
import {
  clearStaleSteeringState,
  hasStaleSteeringState,
  readSteeringJournal,
  writeSteeringJournal,
} from '../src/steering/store.ts';
import { steeringFixture } from './steering-fixture.test.ts';

test('concurrent same-ID requests submit once; changed payload and caller cannot acquire the operation', async () => {
  const f = await steeringFixture();
  const [first, second] = await Promise.all([f.run(), f.run()]);
  expect(second).toEqual(first);
  expect(f.submissions).toHaveLength(1);
  await expect(
    steerNativeTurn(
      f.machine,
      f.principal,
      { ...f.input, body: 'A different correction.' },
      f.signal,
      f.deps,
    ),
  ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  await expect(
    steerNativeTurn(
      f.machine,
      { ...f.principal, machine: 'host-c' },
      f.input,
      f.signal,
      f.deps,
    ),
  ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  expect(f.submissions).toHaveLength(1);
});

test('lost ack survives restart and reconciles only exact client identity on the original turn', async () => {
  const f = await steeringFixture();
  f.setSteer(async () => {
    throw new Error('private provider transport fixture');
  });
  const uncertain = await f.run();
  expect(uncertain.state).toBe('uncertain');
  f.setState({
    protocol: 1,
    status: 'live',
    reason: null,
    snapshot: {
      ...f.projection.snapshot(),
      generation: crypto.randomUUID(),
      state: 'idle',
    },
  });
  expect((await f.run()).state).toBe('uncertain');
  f.receipts([
    {
      id: 'different-turn',
      status: 'completed',
      items: [{ type: 'userMessage', clientId: uncertain.clientUserMessageId }],
    },
  ]);
  expect((await f.read()).operation?.state).toBe('uncertain');
  f.receipts([
    {
      id: f.input.expectedTurnId,
      status: 'interrupted',
      items: [{ type: 'userMessage', clientId: uncertain.clientUserMessageId }],
    },
  ]);
  expect((await f.read()).operation).toMatchObject({
    state: 'submitted',
    generation: uncertain.generation,
    turnId: uncertain.turnId,
  });
  expect(f.submissions).toHaveLength(1);
  const journal = readFileSync(
    join(managedRuntimeRoot(f.machine, f.session), 'steering.json'),
    'utf8',
  );
  expect(journal).not.toContain(f.input.body);
  expect(journal).not.toContain('private provider');
});

test('an ordinary message with the same UUID cannot falsely reconcile a lost steering acknowledgement', async () => {
  const f = await steeringFixture();
  f.setSteer(async () => {
    throw new Error('lost reply');
  });
  const receipt = await f.run();
  f.receipts([
    {
      id: f.input.expectedTurnId,
      status: 'inProgress',
      items: [{ type: 'userMessage', clientId: f.input.operationId }],
    },
  ]);
  expect((await f.read()).operation?.state).toBe('uncertain');
  f.receipts([
    {
      id: f.input.expectedTurnId,
      status: 'inProgress',
      items: [{ type: 'userMessage', clientId: receipt.clientUserMessageId }],
    },
  ]);
  expect((await f.read()).operation?.state).toBe('submitted');
  expect(f.submissions).toHaveLength(1);
});

test('crash after durable intent never retries native injection, even if bounded history returns no evidence', async () => {
  const f = await steeringFixture();
  await f.run();
  const journal = readSteeringJournal(f.machine, f.session);
  const operation = journal.operations[0];
  if (!operation) throw new Error('fixture operation missing');
  operation.phase = 'intent';
  operation.receipt.state = 'uncertain';
  writeSteeringJournal(f.machine, f.session, journal);
  expect((await f.run()).state).toBe('uncertain');
  expect(f.submissions).toHaveLength(1);
  expect(readSteeringJournal(f.machine, f.session).operations[0]?.phase).toBe(
    'uncertain',
  );
});

test('turn completion at native admission is not converted into a replacement turn or implicit retry', async () => {
  const f = await steeringFixture();
  f.setSteer(async () => {
    throw new Error('turn already completed');
  });
  expect((await f.run()).state).toBe('uncertain');
  expect((await f.run()).state).toBe('uncertain');
  expect(f.submissions).toHaveLength(1);
  expect(f.calls).not.toContain('turn/start');
  const mismatch = await steeringFixture();
  mismatch.setSteer(async () => ({ turnId: 'replacement-turn' }));
  expect((await mismatch.run()).state).toBe('uncertain');
});

test('registration replacement cannot consume old receipts; archive preserves accepted operation evidence', async () => {
  const f = await steeringFixture();
  const accepted = await f.run();
  await writeSessionsUnlocked(f.machine, [{ ...f.session, archived: true }]);
  expect((await f.read()).operation).toEqual(accepted);
  expect(await f.run()).toEqual(accepted);
  await expect(
    steerNativeTurn(
      f.machine,
      f.principal,
      { ...f.input, operationId: crypto.randomUUID() },
      f.signal,
      f.deps,
    ),
  ).rejects.toMatchObject({ code: 'ARCHIVED' });
  await writeSessionsUnlocked(f.machine, [
    { ...f.session, registrationGeneration: crypto.randomUUID() },
  ]);
  await expect(f.read()).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
});

test('journal refuses symlinks and corruption without changing target content or sending native input', async () => {
  const f = await steeringFixture();
  readSteeringJournal(f.machine, f.session);
  const outside = join(f.root, 'outside.json');
  const journal = join(managedRuntimeRoot(f.machine, f.session), 'steering.json');
  writeFileSync(outside, 'private fixture', { mode: 0o600 });
  symlinkSync(outside, journal);
  await expect(f.run()).rejects.toMatchObject({ code: 'STEERING_UNAVAILABLE' });
  expect(readFileSync(outside, 'utf8')).toBe('private fixture');
  expect(f.submissions).toEqual([]);
  const broken = await steeringFixture();
  readSteeringJournal(broken.machine, broken.session);
  writeFileSync(
    join(managedRuntimeRoot(broken.machine, broken.session), 'steering.json'),
    '{',
    {
      mode: 0o600,
    },
  );
  await expect(broken.run()).rejects.toMatchObject({ code: 'STEERING_UNAVAILABLE' });
  expect(broken.submissions).toEqual([]);
});

test('aborted calls cannot write intent, and native generation recheck catches changes during preflight', async () => {
  const f = await steeringFixture();
  const abort = new AbortController();
  abort.abort();
  await expect(
    steerNativeTurn(f.machine, f.principal, f.input, abort.signal, f.deps),
  ).rejects.toThrow();
  expect(f.submissions).toEqual([]);
  const stale = await steeringFixture();
  stale.deps.capture = async () => {
    stale.setState({
      protocol: 1,
      status: 'live',
      reason: null,
      snapshot: { ...stale.projection.snapshot(), generation: crypto.randomUUID() },
    });
    return '›\n gpt-fixture · /workspace';
  };
  await expect(stale.run()).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
  expect(readSteeringJournal(stale.machine, stale.session).operations).toEqual([]);
  expect(stale.submissions).toEqual([]);
});

test('submitted steering advances to recorded when provider history contains clientUserMessageId and short-circuits thereafter', async () => {
  const f = await steeringFixture();
  const submitted = await f.run();
  expect(submitted).toMatchObject({
    state: 'submitted',
    recorded: false,
    recordedAt: null,
    turnSettled: false,
  });

  // Active turn without matching clientId yet stays submitted and unrecorded without moving observedAt.
  f.receipts([
    { id: f.input.expectedTurnId, status: 'inProgress', itemsView: 'full', items: [] },
  ]);
  expect((await f.read()).operation).toEqual(submitted);

  // Provider records the steering userMessage on the same turn.
  f.receipts([
    {
      id: f.input.expectedTurnId,
      status: 'inProgress',
      itemsView: 'full',
      items: [{ type: 'userMessage', clientId: submitted.clientUserMessageId }],
    },
  ]);
  const recorded = (await f.read()).operation;
  expect(recorded).toMatchObject({
    state: 'submitted',
    recorded: true,
    turnSettled: false,
  });
  expect(recorded?.recordedAt).toBeString();

  // Terminal receipt requires zero further RPC calls.
  const callsBefore = f.calls.length;
  expect((await f.read()).operation).toEqual(recorded);
  expect(f.calls.length).toBe(callsBefore);
  expect(f.submissions).toHaveLength(1);
});

test('turn settled without clientUserMessageId proves unrecorded steer without reinjection and fails closed on partial itemsView', async () => {
  const f = await steeringFixture();
  const submitted = await f.run();

  // Summary/notLoaded itemsView cannot prove absence even on an interrupted turn.
  f.receipts([
    {
      id: f.input.expectedTurnId,
      status: 'interrupted',
      itemsView: 'summary',
      items: [],
    },
  ]);
  expect((await f.read()).operation).toEqual(submitted);

  // Provider RPC outage must never regress submitted back to uncertain.
  f.setListTurns(async () => {
    throw new Error('socket closed');
  });
  expect((await f.read()).operation).toEqual(submitted);
  f.setListTurns(null);

  // Full itemsView on an interrupted turn without clientUserMessageId proves turnSettled + !recorded.
  f.receipts([
    { id: f.input.expectedTurnId, status: 'interrupted', itemsView: 'full', items: [] },
  ]);
  const settled = (await f.read()).operation;
  if (!settled) throw new Error('expected settled operation');
  expect(settled).toMatchObject({
    state: 'submitted',
    recorded: false,
    recordedAt: null,
    turnSettled: true,
  });

  // Terminal unrecorded state short-circuits without RPC or reinjection.
  const callsBefore = f.calls.length;
  expect((await f.read()).operation).toEqual(settled);
  expect(await f.run()).toEqual(settled);
  expect(f.calls.length).toBe(callsBefore);
  expect(f.submissions).toHaveLength(1);
});

test('readNativeSteering probes provider turns without holding registry or native admission locks', async () => {
  const f = await steeringFixture();
  const submitted = await f.run();
  let registryLockedDuringProbe = true;
  let admissionLockedDuringProbe = true;
  let observedSortDirection: unknown;
  let observedItemsView: unknown;
  f.setListTurns(async (params) => {
    const typed = z
      .looseObject({
        sortDirection: z.unknown().optional(),
        itemsView: z.unknown().optional(),
      })
      .parse(params);
    observedSortDirection = typed.sortDirection;
    observedItemsView = typed.itemsView;
    registryLockedDuringProbe = existsSync(
      join(f.machine.stateDir, 'sessions.json.lock'),
    );
    admissionLockedDuringProbe = existsSync(
      join(managedRuntimeRoot(f.machine, f.session), 'admission.lock'),
    );
    return {
      data: [
        {
          id: f.input.expectedTurnId,
          status: 'completed',
          itemsView: 'full',
          items: [{ type: 'userMessage', clientId: submitted.clientUserMessageId }],
        },
      ],
    };
  });
  const read = (await f.read()).operation;
  expect(observedSortDirection).toBe('desc');
  expect(observedItemsView).toBe('full');
  expect(registryLockedDuringProbe).toBe(false);
  expect(admissionLockedDuringProbe).toBe(false);
  expect(read).toMatchObject({
    state: 'submitted',
    recorded: true,
    turnSettled: true,
  });
});

test('legacy steering.json without recorded/turnSettled fields parses, reconciles monotonically, and cleans up as stale', async () => {
  const f = await steeringFixture();
  const submitted = await f.run();
  const journalPath = join(managedRuntimeRoot(f.machine, f.session), 'steering.json');
  const raw = z
    .looseObject({
      registration: z.string(),
      threadId: z.string(),
      operations: z.array(z.looseObject({ receipt: z.record(z.string(), z.unknown()) })),
    })
    .parse(JSON.parse(readFileSync(journalPath, 'utf8')));
  const firstOp = raw.operations[0];
  if (!firstOp) throw new Error('missing operation');
  delete firstOp.receipt.recorded;
  delete firstOp.receipt.recordedAt;
  delete firstOp.receipt.turnSettled;
  writeFileSync(journalPath, JSON.stringify(raw), { mode: 0o600 });

  // Readable by journal reader and stale cleanup helpers.
  const loaded = readSteeringJournal(f.machine, f.session);
  expect(loaded.operations[0]?.receipt.recorded).toBeUndefined();
  expect(hasStaleSteeringState(f.machine, f.session)).toBe(false);

  // Unreachable provider preserves legacy submitted receipt without downgrading.
  f.setListTurns(async () => {
    throw new Error('offline');
  });
  expect((await f.read()).operation).toMatchObject({
    state: 'submitted',
    operationId: submitted.operationId,
  });
  f.setListTurns(null);

  // Provider confirmation advances legacy record to recorded: true.
  f.receipts([
    {
      id: f.input.expectedTurnId,
      status: 'completed',
      itemsView: 'full',
      items: [{ type: 'userMessage', clientId: submitted.clientUserMessageId }],
    },
  ]);
  expect((await f.read()).operation).toMatchObject({
    state: 'submitted',
    recorded: true,
    turnSettled: true,
  });

  // Stale detection & cleanup still recognize legacy/updated records on registration replacement.
  const rotated = { ...f.session, registrationGeneration: crypto.randomUUID() };
  expect(hasStaleSteeringState(f.machine, rotated)).toBe(true);
  expect(clearStaleSteeringState(f.machine, rotated)).toBe(true);
});

test('words that joined a running turn are of the application that sent them', async () => {
  const f = await steeringFixture();
  const judge = (id: string) => {
    const text = `[application input via app · application: app · channel: chat · attributed author: human (attested) · id: ${id}] Focus`;
    const at = new Date().toISOString();
    return senderJudge(
      f.machine,
      f.session.name,
    )({ role: 'user', kind: 'message', text, createdAt: at });
  };
  const { operationId } = await f.run();
  expect(judge(operationId)).toEqual({
    verdict: 'routed-input',
    reason: `input through a router or application, delivered by stitchmux: steering operation ${operationId}`,
  });
  expect(judge(crypto.randomUUID())?.verdict).toBe('unverifiable');
});
