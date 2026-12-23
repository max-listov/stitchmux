import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { OpenCodeProjection } from '../src/agent/opencode/projection.ts';
import {
  readCommunicationAuthorization,
  requireCommunicationAuthorization,
} from '../src/chat/communicationAuthorization.ts';
import {
  CommunicationAuthorizationInputSchema,
  CommunicationAuthorizationSchema,
} from '../src/chat/communicationAuthorizationSchema.ts';
import { LOG_FRAME_MAX_BYTES, LogFrameSchema } from '../src/chat/feedSchema.ts';
import { rowFromLedgerRecord, rowFromOutbound } from '../src/chat/fleetLog.ts';
import {
  appGrantPrincipal,
  managedPeer,
  servicePrincipal,
} from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { boundFrame } from '../src/chat/logFeed.ts';
import { ChatMessageSchema } from '../src/chat/messageSchema.ts';
import { admitMessageOrigin, principalOrigin } from '../src/chat/origin.ts';
import { chatPaths } from '../src/chat/store.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlMessageSchema } from '../src/control/schema/message.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { ManagedRuntimeStatusWriter, managedRuntimeRoot } from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { atomicWrite } from '../src/util/atomic.ts';
import {
  communicationAuthorization,
  communicationAuthorizationFile,
} from './communication-fixture.ts';
import {
  makeAppPeer,
  makeChatMessage,
  makeCli,
  makeMachine,
  makePeer,
  makeSession,
} from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function root() {
  const path = mkdtempSync('/tmp/stitchmux-consent-');
  roots.push(path);
  return path;
}

test('contract requires the object; bounds reject empty claims and preserve the verbatim quote', async () => {
  const input = { target: makePeer(), messageId: crypto.randomUUID(), body: 'hello' };
  expect(ControlMessageSchema.safeParse(input).success).toBe(false);
  expect(z.toJSONSchema(ControlMessageSchema, { io: 'input' }).required).toContain(
    'communicationAuthorization',
  );
  for (const invalid of [
    {},
    { ...communicationAuthorization, userAuthorizationQuote: ' \n ' },
    { ...communicationAuthorization, sourceMessageRef: ' ' },
    {
      ...communicationAuthorization,
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: 'because I can',
    },
    { ...communicationAuthorization, userAuthorizationQuote: 'x'.repeat(4001) },
  ])
    expect(CommunicationAuthorizationSchema.safeParse(invalid).success).toBe(false);
  // Request input stays strict on unknown keys; wire output strips unrecognized additive keys.
  expect(
    CommunicationAuthorizationInputSchema.safeParse({
      ...communicationAuthorization,
      approved: true,
    }).success,
  ).toBe(false);
  const stripped = CommunicationAuthorizationSchema.safeParse({
    ...communicationAuthorization,
    approved: true,
  });
  expect(stripped.success).toBe(true);
  if (stripped.success) expect('approved' in stripped.data).toBe(false);
  const quote = '  Send the fixture message.\n';
  expect(
    CommunicationAuthorizationSchema.parse({
      ...communicationAuthorization,
      userAuthorizationQuote: quote,
    }).userAuthorizationQuote,
  ).toBe(quote);
  expect(await readCommunicationAuthorization(communicationAuthorizationFile)).toEqual(
    communicationAuthorization,
  );
  const dir = root();
  await expect(readCommunicationAuthorization(dir)).rejects.toThrow('regular');
  const oversized = join(dir, 'oversized.json');
  writeFileSync(oversized, ' '.repeat(64 * 1024 + 1));
  await expect(readCommunicationAuthorization(oversized)).rejects.toThrow('64 KiB');
});

test('agent, App and unclassified callers cannot omit evidence', () => {
  for (const from of [
    makePeer(),
    makeAppPeer(),
    makeCli(),
    servicePrincipal('host-a', 'local'),
  ]) {
    expect(() =>
      requireCommunicationAuthorization(from, principalOrigin(from), null),
    ).toThrow('communicationAuthorization is required');
    expect(() =>
      requireCommunicationAuthorization(
        from,
        principalOrigin(from),
        communicationAuthorization,
      ),
    ).not.toThrow();
  }
});

async function fixture() {
  const m = makeMachine({
    stateDir: root(),
    rcPrefix: 'host-a',
    chatEnabled: true,
    messageApplications: {
      app: {
        revision: '1',
        callers: ['host-b'],
        channels: ['chat'],
        actors: ['human', 'agent'],
        ownerNotifications: false,
      },
    },
  });
  const registrationGeneration = crypto.randomUUID();
  const session = makeSession({ chat: true, dir: m.stateDir, registrationGeneration });
  await writeSessionsUnlocked(m, [session]);
  return {
    m,
    input: {
      target: managedPeer(m.rcPrefix, session),
      registrationGeneration,
      messageId: crypto.randomUUID(),
      body: 'message text',
      communicationAuthorization,
    },
    signal: new AbortController().signal,
  };
}

test('control refuses before append and immutable evidence survives accepted retry', async () => {
  const f = await fixture();
  const from = makeCli('host-b');
  await expect(
    acceptControlMessage(
      f.m,
      from,
      { ...f.input, communicationAuthorization: null },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'COMMUNICATION_AUTHORIZATION_REQUIRED' });
  expect(loadLedger(f.m)).toEqual([]);
  expect((await acceptControlMessage(f.m, from, f.input, f.signal)).duplicate).toBe(
    false,
  );
  expect((await acceptControlMessage(f.m, from, f.input, f.signal)).duplicate).toBe(true);
  for (const field of [
    'userAuthorizationQuote',
    'sourceMessageRef',
    'whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope',
  ]) {
    await expect(
      acceptControlMessage(
        f.m,
        from,
        {
          ...f.input,
          communicationAuthorization: {
            ...communicationAuthorization,
            [field]: 'Different evidence whose rationale is long enough to be valid.',
          },
        },
        f.signal,
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  }
  expect(loadLedger(f.m)).toHaveLength(1);
  expect(loadLedger(f.m)[0]).toMatchObject({
    body: 'message text',
    communicationAuthorization,
  });
});

test('only a bound human service channel can submit explicit null', async () => {
  const f = await fixture();
  const humanInput = {
    ...f.input,
    communicationAuthorization: null,
    origin: { applicationId: 'app', channelId: 'chat', actor: 'human' },
  } satisfies Parameters<typeof acceptControlMessage>[2];
  await expect(
    acceptControlMessage(f.m, makePeer(), humanInput, f.signal),
  ).rejects.toMatchObject({
    code: 'ORIGIN_REFUSED',
  });
  await expect(
    acceptControlMessage(
      f.m,
      servicePrincipal('host-c', 'declared-service'),
      humanInput,
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'ORIGIN_REFUSED' });
  const service = servicePrincipal('host-b', 'declared-service');
  await expect(
    acceptControlMessage(
      f.m,
      service,
      { ...humanInput, origin: { ...humanInput.origin, actor: 'agent' } },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'COMMUNICATION_AUTHORIZATION_REQUIRED' });
  expect(loadLedger(f.m)).toHaveLength(0);
  expect((await acceptControlMessage(f.m, service, humanInput, f.signal)).accepted).toBe(
    true,
  );
  expect(loadLedger(f.m)[0]?.origin?.actor).toBe('human');
});

test('history absence stays absent; projections retain complete evidence without changing body', () => {
  const m = makeMachine({ stateDir: root() });
  const historical = makeChatMessage();
  delete historical.communicationAuthorization;
  appendMessage(m, historical);
  const before = readFileSync(chatPaths(m).ledger, 'utf8');
  expect(loadLedger(m)[0]).not.toHaveProperty('communicationAuthorization');
  expect(rowFromLedgerRecord('host-a', loadLedger(m)[0] ?? null)).not.toHaveProperty(
    'communicationAuthorization',
  );
  expect(readFileSync(chatPaths(m).ledger, 'utf8')).toBe(before);
  const message = ChatMessageSchema.parse(makeChatMessage({ id: crypto.randomUUID() }));
  const row = rowFromLedgerRecord('host-a', message);
  expect(row).toMatchObject({ body: 'hello', communicationAuthorization });
  expect(
    rowFromOutbound('host-a', {
      kind: 'msg',
      envelope: message,
      result: { ok: false, detail: 'unknown' },
    }).communicationAuthorization,
  ).toEqual(communicationAuthorization);
  const large = {
    ...row,
    communicationAuthorization: {
      ...communicationAuthorization,
      userAuthorizationQuote: '\u0000'.repeat(4000),
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: '\u0000'.repeat(
        4000,
      ),
    },
  };
  const frame = boundFrame({ kind: 'row', cursor: 'unchanged', row: large });
  expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(
    LOG_FRAME_MAX_BYTES,
  );
  expect(LogFrameSchema.safeParse(frame).success).toBe(true);
  expect(frame).toMatchObject({
    cursor: 'unchanged',
    row: {
      messageId: message.id,
      note: expect.stringContaining('communication authorization omitted'),
    },
  });
  expect(large.communicationAuthorization.userAuthorizationQuote).toHaveLength(4000);
});

test("a human's message reaches an ordinary session, which has no generation to pin", async () => {
  // The route this whole exemption exists for, and the one that was closed: an application delivering
  // a person's message to a plain pane. Attributed input must pin the exact registration — but only a
  // session that HAS one can be pinned, and most sessions are ordinary panes rather than native
  // runtimes (measured on a live machine: 1 of 15). Asked of the request alone, the requirement read
  // "supply a value that does not exist", so the human channel had no honest route at all: with
  // attribution it was refused for the missing pin, without it for the missing justification.
  const f = await fixture();
  const plain = makeSession({ name: 'agent-b', chat: true, dir: f.m.stateDir });
  expect(plain.registrationGeneration).toBeUndefined();
  await writeSessionsUnlocked(f.m, [plain]);
  const service = servicePrincipal('host-b', 'declared-service');
  const accepted = await acceptControlMessage(
    f.m,
    service,
    {
      target: managedPeer(f.m.rcPrefix, plain),
      messageId: crypto.randomUUID(),
      body: "a person's message",
      communicationAuthorization: null,
      origin: { applicationId: 'app', channelId: 'chat', actor: 'human' },
    },
    f.signal,
  );
  expect(accepted.accepted).toBe(true);
  expect(loadLedger(f.m)).toHaveLength(1);

  // Backfilled registrationGeneration on an ordinary TUI pane keeps human input working without
  // pinning, while still refusing an explicit mismatched registrationGeneration.
  const backfilled = makeSession({
    name: 'agent-c',
    chat: true,
    dir: f.m.stateDir,
    registrationGeneration: crypto.randomUUID(),
  });
  await writeSessionsUnlocked(f.m, [plain, backfilled]);
  const acceptedBackfilled = await acceptControlMessage(
    f.m,
    service,
    {
      target: managedPeer(f.m.rcPrefix, backfilled),
      messageId: crypto.randomUUID(),
      body: "a person's message to backfilled TUI",
      communicationAuthorization: null,
      origin: { applicationId: 'app', channelId: 'chat', actor: 'human' },
    },
    f.signal,
  );
  expect(acceptedBackfilled.accepted).toBe(true);
  await expect(
    acceptControlMessage(
      f.m,
      service,
      {
        target: managedPeer(f.m.rcPrefix, backfilled),
        registrationGeneration: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        body: 'wrong pin',
        communicationAuthorization: null,
        origin: { applicationId: 'app', channelId: 'chat', actor: 'human' },
      },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
});

test('a native session with a generation still refuses attributed input that does not pin it', async () => {
  // The other half: native sessions with an owned registration must still be pinned explicitly so
  // a person's message cannot land on a replaced native runtime, while plain TUI panes (which now
  // receive backfilled registrationGeneration for sleep/wake) remain reachable without pinning
  // and still reject an explicit mismatched generation.
  const f = await fixture();
  const service = servicePrincipal('host-b', 'declared-service');
  const nativeGen = crypto.randomUUID();
  const nativeSession = makeSession({
    name: 'agent-native',
    agent: 'codex',
    runtime: 'app-server',
    chat: true,
    dir: f.m.stateDir,
    registrationGeneration: nativeGen,
  });
  await writeSessionsUnlocked(f.m, [nativeSession]);
  await expect(
    acceptControlMessage(
      f.m,
      service,
      {
        ...f.input,
        target: managedPeer(f.m.rcPrefix, nativeSession),
        registrationGeneration: undefined,
        communicationAuthorization: null,
        origin: { applicationId: 'app', channelId: 'chat', actor: 'human' },
      },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(loadLedger(f.m)).toHaveLength(0);
});

test('requireCommunicationAuthorization exempts bound human app-grant input and rejects every mismatch', async () => {
  const m = makeMachine({
    stateDir: root(),
    rcPrefix: 'host-a',
    messageApplications: {
      'sample-app': {
        revision: 'r1',
        callers: ['host-a'],
        channels: ['space-sessions'],
        actors: ['human', 'agent'],
        ownerNotifications: false,
      },
      'other-app': {
        revision: 'r1',
        callers: ['host-a'],
        channels: ['space-sessions'],
        actors: ['human'],
        ownerNotifications: false,
      },
    },
  });
  const issuedSample = await issueAppGrant(m, {
    appId: 'sample-app',
    appNamespace: 'sample-ns',
    scope: 'owned-only',
  });
  const issuedOther = await issueAppGrant(m, {
    appId: 'other-app',
    appNamespace: 'other-ns',
    scope: 'owned-only',
  });
  const grant = appGrantPrincipal(
    'host-a',
    issuedSample.grant.grantId,
    'sample-app',
    'sample-ns',
  );
  const humanOrigin = admitMessageOrigin(
    m,
    grant,
    { applicationId: 'sample-app', channelId: 'space-sessions', actor: 'human' },
    'conversation',
  );
  expect(() => requireCommunicationAuthorization(grant, humanOrigin, null)).not.toThrow();

  // Negative controls: unknown/pruned grantId, unattributed, non-human actor, mismatched appId,
  // and non-application-attested assurance all refuse fail-closed.
  const unknownGrant = appGrantPrincipal(
    'host-a',
    crypto.randomUUID(),
    'sample-app',
    'sample-ns',
  );
  expect(() =>
    admitMessageOrigin(
      m,
      unknownGrant,
      { applicationId: 'sample-app', channelId: 'space-sessions', actor: 'human' },
      'conversation',
    ),
  ).toThrow('Message origin or audience is not authorized');
  expect(() =>
    requireCommunicationAuthorization(grant, principalOrigin(grant), null),
  ).toThrow('communicationAuthorization is required');
  const agentOrigin = admitMessageOrigin(
    m,
    grant,
    { applicationId: 'sample-app', channelId: 'space-sessions', actor: 'agent' },
    'conversation',
  );
  expect(() => requireCommunicationAuthorization(grant, agentOrigin, null)).toThrow(
    'communicationAuthorization is required',
  );
  const otherGrant = appGrantPrincipal(
    'host-a',
    issuedOther.grant.grantId,
    'other-app',
    'other-ns',
  );
  const otherOrigin = admitMessageOrigin(
    m,
    otherGrant,
    { applicationId: 'other-app', channelId: 'space-sessions', actor: 'human' },
    'conversation',
  );
  expect(() => requireCommunicationAuthorization(grant, otherOrigin, null)).toThrow(
    'communicationAuthorization is required',
  );
  expect(() =>
    requireCommunicationAuthorization(
      grant,
      { ...humanOrigin, assurance: 'unknown' },
      null,
    ),
  ).toThrow('communicationAuthorization is required');
});

test('owned-only App Grant sends human-origin message to its own session over local control IPC without communicationAuthorization', async () => {
  const dir = root();
  const m = makeMachine({
    stateDir: join(dir, 'state'),
    rcPrefix: 'host-a',
    chatEnabled: false,
    messageApplications: {
      'sample-app': {
        revision: 'r1',
        callers: ['host-a'],
        channels: ['space-sessions'],
        actors: ['human', 'agent'],
        ownerNotifications: false,
      },
    },
  });
  const registrationGeneration = crypto.randomUUID();
  const ownedSession = makeSession({
    name: 'space-owned',
    agent: 'opencode',
    runtime: 'native',
    dir,
    chat: false,
    appNamespace: 'sample-ns',
    registrationGeneration,
    nativeSession: { runtime: 'opencode', id: 'ses_owned', version: '1.19.6' },
    modelSelection: { provider: 'provider-a', model: 'model-a' },
  });
  await writeSessionsUnlocked(m, [ownedSession]);
  // Seed live runtime status + prepared catalog for the headless native OpenCode session so the
  // full message.send admission pipeline (origin -> authorization -> headless human bypass ->
  // selection validation -> ledger append) runs end-to-end with chatEnabled: false.
  privateRuntimeDirectory(managedRuntimeRoot(m, ownedSession));
  const projection = new OpenCodeProjection(m, ownedSession, process.pid);
  projection.status({ type: 'idle' }, projection.revision);
  const statusWriter = new ManagedRuntimeStatusWriter(m, ownedSession);
  await statusWriter.write(projection.snapshot());
  atomicWrite(
    join(managedRuntimeRoot(m, ownedSession), 'models.json'),
    JSON.stringify({
      registrationGeneration,
      models: [
        {
          provider: 'provider-a',
          id: 'model-a',
          model: 'model-a',
          displayName: 'Model A',
          description: '',
          hidden: false,
          isDefault: true,
          inputModalities: ['text'],
          serviceTiers: [],
          variants: [],
        },
      ],
      agents: ['build'],
    }),
  );

  const publisher = new ControlPublisher(m);
  const control = createControlServer(m, publisher);
  const socket = controlSocket(m);
  const owner = createControlClient({ socket });
  try {
    const issued = await owner['grant.issue']({
      appId: 'sample-app',
      appNamespace: 'sample-ns',
      scope: 'owned-only',
    });
    const appClient = createControlClient({ socket, grantToken: issued.token });
    try {
      const target = managedPeer(m.rcPrefix, ownedSession);
      // Negative controls through live IPC before the admitted send:
      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'unattributed',
          communicationAuthorization: null,
        }),
      ).rejects.toMatchObject({ code: 'COMMUNICATION_AUTHORIZATION_REQUIRED' });
      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'agent actor without justification',
          communicationAuthorization: null,
          origin: {
            applicationId: 'sample-app',
            channelId: 'space-sessions',
            actor: 'agent',
          },
        }),
      ).rejects.toMatchObject({ code: 'COMMUNICATION_AUTHORIZATION_REQUIRED' });
      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'wrong app id',
          communicationAuthorization: null,
          origin: {
            applicationId: 'other-app',
            channelId: 'space-sessions',
            actor: 'human',
          },
        }),
      ).rejects.toMatchObject({ code: 'ORIGIN_REFUSED' });
      expect(loadLedger(m)).toHaveLength(0);

      // Positive control: bound human-origin message from the owned-only App Grant lands directly
      // on its headless native OpenCode session with communicationAuthorization: null and chatEnabled: false.
      const sent = await appClient['message.send']({
        target,
        registrationGeneration,
        messageId: crypto.randomUUID(),
        body: 'hello from space member',
        communicationAuthorization: null,
        origin: {
          applicationId: 'sample-app',
          channelId: 'space-sessions',
          actor: 'human',
        },
      });
      expect(sent.accepted).toBe(true);
      expect(sent.origin.actor).toBe('human');
      expect(sent.origin.assurance).toBe('application-attested');
      expect(sent.origin.application?.applicationId).toBe('sample-app');
      expect(loadLedger(m)).toHaveLength(1);
      expect(loadLedger(m)[0]?.from.kind).toBe('app-grant');
    } finally {
      await appClient.close();
    }
  } finally {
    await owner.close();
    control.accounts.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
  }
});
