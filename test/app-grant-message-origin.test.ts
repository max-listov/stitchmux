import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { stableJson } from '../src/agent/launch/launchInputs.ts';
import { OpenCodeProjection } from '../src/agent/opencode/projection.ts';
import { appGrantPrincipal, managedPeer } from '../src/chat/identity.ts';
import { loadLedger } from '../src/chat/ledger.ts';
import { admitMessageOrigin } from '../src/chat/origin.ts';
import {
  GrantMessageOriginInputSchema,
  GrantMessageOriginSchema,
  grantOriginRevision,
  TERMINAL_CLIENT_APPLICATION_ID,
} from '../src/chat/originSchema.ts';
import { createGrantPairingRequest } from '../src/control/grants/requestsStore.ts';
import {
  grantsStorePath,
  hashGrantToken,
  issueAppGrant,
  loadGrantRecords,
  revokeAppGrant,
} from '../src/control/grants/store.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { openApplicationAuthority } from '../src/delegation/application.ts';
import { ManagedRuntimeStatusWriter, managedRuntimeRoot } from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { atomicWrite } from '../src/util/atomic.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { makeMachine, makeSession } from './helpers.ts';

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mkRoot(): string {
  const dir = mkdtempSync('/tmp/stitchmux-grant-origin-');
  roots.push(dir);
  return dir;
}

async function seedHeadlessNativeSession(
  m: MachineConfig,
  dir: string,
  appNamespace: string,
  name = 'space-owned',
): Promise<{ session: Session; registrationGeneration: string }> {
  const registrationGeneration = crypto.randomUUID();
  const session = makeSession({
    name,
    agent: 'opencode',
    runtime: 'native',
    dir,
    chat: false,
    appNamespace,
    registrationGeneration,
    nativeSession: { runtime: 'opencode', id: `ses_${name}`, version: '1.19.6' },
    modelSelection: { provider: 'provider-a', model: 'model-a' },
  });
  await writeSessionsUnlocked(m, [session]);
  privateRuntimeDirectory(managedRuntimeRoot(m, session));
  const projection = new OpenCodeProjection(m, session, process.pid);
  projection.status({ type: 'idle' }, projection.revision);
  const writer = new ManagedRuntimeStatusWriter(m, session);
  await writer.write(projection.snapshot());
  atomicWrite(
    join(managedRuntimeRoot(m, session), 'models.json'),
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
  return { session, registrationGeneration };
}

test('grant.issue binds human channels without machine.json or daemon restart, enforces negatives, rotates and revokes cleanly', async () => {
  const dir = mkRoot();
  const m = makeMachine({
    stateDir: join(dir, 'state'),
    rcPrefix: 'host-a',
    chatEnabled: false,
    messageApplications: {},
  });
  const { session, registrationGeneration } = await seedHeadlessNativeSession(
    m,
    dir,
    'desktop-ns',
  );
  const target = managedPeer(m.rcPrefix, session);

  const publisher = new ControlPublisher(m);
  const control = createControlServer(m, publisher);
  const socket = controlSocket(m);
  const owner = createControlClient({ socket });
  try {
    // 1. Default-deny: a grant issued without messageOrigin refuses attributed human origin when machine.json has no entry.
    const unbound = await owner['grant.issue']({
      appId: 'desktop-app',
      appNamespace: 'desktop-ns',
      scope: 'owned-only',
    });
    expect(unbound.grant.messageOrigin).toBeUndefined();
    const unboundClient = createControlClient({ socket, grantToken: unbound.token });
    try {
      await expect(
        unboundClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'should fail without binding',
          communicationAuthorization: null,
          origin: { applicationId: 'desktop-app', channelId: 'desktop', actor: 'human' },
        }),
      ).rejects.toMatchObject({ code: 'ORIGIN_REFUSED' });
      expect(loadLedger(m)).toHaveLength(0);
    } finally {
      await unboundClient.close();
    }

    // 2. Issue a grant with messageOrigin on the ALREADY RUNNING control server (zero machine.json edit, zero restart).
    const bound = await owner['grant.issue']({
      appId: 'desktop-app',
      appNamespace: 'desktop-ns',
      scope: 'owned-only',
      messageOrigin: {
        channels: ['desktop', 'relay', 'desktop'],
        actors: ['human', 'human'],
      },
    });
    const expectedRevision = grantOriginRevision(bound.grant.grantId);
    expect(bound.grant.messageOrigin).toEqual({
      revision: expectedRevision,
      channels: ['desktop', 'relay'],
      actors: ['human'],
      ownerNotifications: false,
    });
    const expectedDigest = createHash('sha256')
      .update(
        stableJson({
          revision: expectedRevision,
          callers: ['host-a'],
          channels: ['desktop', 'relay'],
          actors: ['human'],
          ownerNotifications: false,
        }),
      )
      .digest('hex');

    const appClient = createControlClient({ socket, grantToken: bound.token });
    const firstMessageId = crypto.randomUUID();
    try {
      // grant.inspect surfaces messageOrigin so desktop apps can verify active grants.
      const inspected = await appClient['grant.inspect']({});
      expect(inspected.messageOrigin).toEqual(bound.grant.messageOrigin);

      // Positive: desktop channel and relay channel both succeed without communicationAuthorization.
      const sentDesktop = await appClient['message.send']({
        target,
        registrationGeneration,
        messageId: firstMessageId,
        body: 'hello from desktop UI',
        communicationAuthorization: null,
        origin: { applicationId: 'desktop-app', channelId: 'desktop', actor: 'human' },
      });
      expect(sentDesktop.accepted).toBe(true);
      expect(sentDesktop.duplicate).toBe(false);
      expect(sentDesktop.origin).toEqual({
        ingress: 'local-control',
        actor: 'human',
        assurance: 'application-attested',
        application: {
          applicationId: 'desktop-app',
          channelId: 'desktop',
          actor: 'human',
          revision: expectedRevision,
          digest: expectedDigest,
        },
      });

      const sentRelay = await appClient['message.send']({
        target,
        registrationGeneration,
        messageId: crypto.randomUUID(),
        body: 'hello from phone via relay',
        communicationAuthorization: null,
        origin: { applicationId: 'desktop-app', channelId: 'relay', actor: 'human' },
      });
      expect(sentRelay.accepted).toBe(true);
      expect(sentRelay.origin.application?.channelId).toBe('relay');
      expect(sentRelay.origin.application?.revision).toBe(expectedRevision);
      expect(sentRelay.origin.application?.digest).toBe(expectedDigest);

      // Idempotent retry on the SAME active grant replays duplicate: true.
      const retriedSameGrant = await appClient['message.send']({
        target,
        registrationGeneration,
        messageId: firstMessageId,
        body: 'hello from desktop UI',
        communicationAuthorization: null,
        origin: { applicationId: 'desktop-app', channelId: 'desktop', actor: 'human' },
      });
      expect(retriedSameGrant.accepted).toBe(true);
      expect(retriedSameGrant.duplicate).toBe(true);

      // Negative controls on the bound grant:
      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'foreign appId',
          communicationAuthorization: null,
          origin: { applicationId: 'other-app', channelId: 'desktop', actor: 'human' },
        }),
      ).rejects.toMatchObject({ code: 'ORIGIN_REFUSED' });
      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'unbound channel',
          communicationAuthorization: null,
          origin: {
            applicationId: 'desktop-app',
            channelId: 'other-channel',
            actor: 'human',
          },
        }),
      ).rejects.toMatchObject({ code: 'ORIGIN_REFUSED' });
      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'agent actor without allowance',
          communicationAuthorization,
          origin: { applicationId: 'desktop-app', channelId: 'desktop', actor: 'agent' },
        }),
      ).rejects.toMatchObject({ code: 'ORIGIN_REFUSED' });
      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'owner notification disallowed',
          communicationAuthorization: null,
          origin: { applicationId: 'desktop-app', channelId: 'desktop', actor: 'human' },
          notification: 'owner',
        }),
      ).rejects.toMatchObject({ code: 'ORIGIN_REFUSED' });
      expect(loadLedger(m)).toHaveLength(2);

      // Direct admitMessageOrigin negative controls: foreign machine (caller-not-bound) and
      // principal.appId !== activeGrant.appId mismatch even when attribution matches principal.appId.
      expect(() =>
        admitMessageOrigin(
          m,
          appGrantPrincipal('host-b', bound.grant.grantId, 'desktop-app', 'desktop-ns'),
          { applicationId: 'desktop-app', channelId: 'desktop', actor: 'human' },
          'conversation',
        ),
      ).toThrow('Message origin or audience is not authorized');
      expect(() =>
        admitMessageOrigin(
          m,
          appGrantPrincipal('host-a', bound.grant.grantId, 'other-app', 'desktop-ns'),
          { applicationId: 'other-app', channelId: 'desktop', actor: 'human' },
          'conversation',
        ),
      ).toThrow('Message origin or audience is not authorized');

      // 3. Rotate to Grant 2 and revoke Grant 1: Grant 1 fails immediately on IPC and direct origin admission.
      const rotated = await owner['grant.issue']({
        appId: 'desktop-app',
        appNamespace: 'desktop-ns',
        scope: 'owned-only',
        messageOrigin: { channels: ['desktop', 'relay'] },
      });
      await owner['grant.revoke']({ grantId: bound.grant.grantId });

      await expect(
        appClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'after revoke',
          communicationAuthorization: null,
          origin: { applicationId: 'desktop-app', channelId: 'desktop', actor: 'human' },
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(() =>
        admitMessageOrigin(
          m,
          appGrantPrincipal('host-a', bound.grant.grantId, 'desktop-app', 'desktop-ns'),
          { applicationId: 'desktop-app', channelId: 'desktop', actor: 'human' },
          'conversation',
        ),
      ).toThrow('Message origin or audience is not authorized');

      // Replaying Grant 1's messageId with Grant 2 yields IDEMPOTENCY_CONFLICT (new revision/digest),
      // while message.operation remains reconcilable by the app's stable principal key.
      const rotatedClient = createControlClient({ socket, grantToken: rotated.token });
      try {
        await expect(
          rotatedClient['message.send']({
            target,
            registrationGeneration,
            messageId: firstMessageId,
            body: 'hello from desktop UI',
            communicationAuthorization: null,
            origin: {
              applicationId: 'desktop-app',
              channelId: 'desktop',
              actor: 'human',
            },
          }),
        ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

        const op = await rotatedClient['message.operation']({
          target,
          registrationGeneration,
          messageId: firstMessageId,
        });
        expect(op.outcome).toBe('available');
        expect(op.evidence?.state).toBe('queued');
      } finally {
        await rotatedClient.close();
      }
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

test('grant.request -> approve propagates messageOrigin live and rejects reserved appId or missing message.send', async () => {
  const dir = mkRoot();
  const m = makeMachine({
    stateDir: join(dir, 'state'),
    rcPrefix: 'host-a',
    chatEnabled: false,
    messageApplications: {},
  });
  const { session, registrationGeneration } = await seedHeadlessNativeSession(
    m,
    dir,
    'paired-ns',
  );
  const target = managedPeer(m.rcPrefix, session);

  const publisher = new ControlPublisher(m);
  const control = createControlServer(m, publisher);
  const socket = controlSocket(m);
  const owner = createControlClient({ socket });
  try {
    // Fail-fast rejections before persistence:
    await expect(
      owner['grant.issue']({
        appId: TERMINAL_CLIENT_APPLICATION_ID,
        appNamespace: 'term-ns',
        scope: 'owned-only',
        messageOrigin: { channels: ['attach'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      owner['grant.request']({
        appId: TERMINAL_CLIENT_APPLICATION_ID,
        appNamespace: 'term-ns',
        scope: 'owned-only',
        operations: ['message.send'],
        messageOrigin: { channels: ['attach'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      owner['grant.issue']({
        appId: 'read-only-app',
        appNamespace: 'ro-ns',
        scope: 'owned-only',
        operations: ['session.list'],
        messageOrigin: { channels: ['chat'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      owner['grant.request']({
        appId: 'read-only-app',
        appNamespace: 'ro-ns',
        scope: 'owned-only',
        operations: ['session.list'],
        messageOrigin: { channels: ['chat'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Strict schemas reject ownerNotifications on input and non-grant revisions on issued output.
    expect(
      GrantMessageOriginInputSchema.safeParse({
        channels: ['chat'],
        ownerNotifications: true,
      }).success,
    ).toBe(false);
    expect(
      GrantMessageOriginSchema.safeParse({
        revision: 'r1',
        channels: ['chat'],
        actors: ['human'],
        ownerNotifications: false,
      }).success,
    ).toBe(false);
    expect(
      GrantMessageOriginSchema.safeParse({
        revision: grantOriginRevision(crypto.randomUUID()),
        channels: ['chat'],
        actors: ['human'],
        ownerNotifications: true,
      }).success,
    ).toBe(false);

    // Full pairing workflow: grant.request -> grant.request.list -> grant.request.approve -> message.send -> revoke.
    const pending = await owner['grant.request']({
      appId: 'paired-app',
      appNamespace: 'paired-ns',
      scope: 'owned-only',
      operations: ['session.list', 'message.send'],
      messageOrigin: { channels: ['chat', 'chat'], actors: ['human', 'agent', 'human'] },
    });
    expect(pending.messageOrigin).toEqual({
      channels: ['chat'],
      actors: ['human', 'agent'],
    });

    const listed = await owner['grant.request.list']({});
    expect(
      listed.requests.find((r) => r.requestId === pending.requestId)?.messageOrigin,
    ).toEqual({
      channels: ['chat'],
      actors: ['human', 'agent'],
    });

    const approved = await owner['grant.request.approve']({
      requestId: pending.requestId,
    });
    expect(approved.grant.messageOrigin).toEqual({
      revision: grantOriginRevision(approved.grant.grantId),
      channels: ['chat'],
      actors: ['human', 'agent'],
      ownerNotifications: false,
    });

    const pairedClient = createControlClient({ socket, grantToken: approved.token });
    try {
      const sent = await pairedClient['message.send']({
        target,
        registrationGeneration,
        messageId: crypto.randomUUID(),
        body: 'paired human turn',
        communicationAuthorization: null,
        origin: { applicationId: 'paired-app', channelId: 'chat', actor: 'human' },
      });
      expect(sent.accepted).toBe(true);
      expect(sent.origin.application?.revision).toBe(
        grantOriginRevision(approved.grant.grantId),
      );
    } finally {
      await pairedClient.close();
    }

    await owner['grant.revoke']({ grantId: approved.grant.grantId });
    const revokedClient = createControlClient({ socket, grantToken: approved.token });
    try {
      await expect(
        revokedClient['message.send']({
          target,
          registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'must refuse after revoke',
          communicationAuthorization: null,
          origin: { applicationId: 'paired-app', channelId: 'chat', actor: 'human' },
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    } finally {
      await revokedClient.close();
    }
  } finally {
    await owner.close();
    control.accounts.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
  }
});

test('grant.messageOrigin takes precedence over wider machine.messageApplications, blocks delegation bypass, and fails closed when pruned', async () => {
  const dir = mkRoot();
  const delegationBinding = {
    applicationId: 'sample-app',
    channelId: 'a',
    actor: 'agent' as const,
    revision: 'r1',
  };
  const m = makeMachine({
    stateDir: join(dir, 'state'),
    rcPrefix: 'host-a',
    messageApplications: {
      'sample-app': {
        revision: 'r1',
        callers: ['host-a'],
        channels: ['a', 'b'],
        actors: ['human', 'agent'],
        ownerNotifications: true,
      },
    },
    applicationDelegationAuthorities: [
      {
        binding: delegationBinding,
        policy: {
          access: 'read-only',
          readScope: 'host',
          workspace: dir,
          network: false,
        },
        leaseMs: 60_000,
        lifetimeMs: 300_000,
      },
    ],
  });

  // Narrow Grant 1 carries messageOrigin: { channels: ['a'], actors: ['human'] } and must NOT inherit wider machine.json rights.
  const narrow = await issueAppGrant(m, {
    appId: 'sample-app',
    appNamespace: 'sample-ns',
    scope: 'owned-only',
    messageOrigin: { channels: ['a'], actors: ['human'] },
  });
  const narrowPrincipal = appGrantPrincipal(
    'host-a',
    narrow.grant.grantId,
    'sample-app',
    'sample-ns',
  );
  const admittedNarrow = admitMessageOrigin(
    m,
    narrowPrincipal,
    { applicationId: 'sample-app', channelId: 'a', actor: 'human' },
    'conversation',
  );
  expect(admittedNarrow.application?.revision).toBe(
    grantOriginRevision(narrow.grant.grantId),
  );

  // Channel 'b', actor 'agent', and notification 'owner' are all refused for Grant 1 despite machine.json allowing them.
  expect(() =>
    admitMessageOrigin(
      m,
      narrowPrincipal,
      { applicationId: 'sample-app', channelId: 'b', actor: 'human' },
      'conversation',
    ),
  ).toThrow('Message origin or audience is not authorized');
  expect(() =>
    admitMessageOrigin(
      m,
      narrowPrincipal,
      { applicationId: 'sample-app', channelId: 'a', actor: 'agent' },
      'conversation',
    ),
  ).toThrow('Message origin or audience is not authorized');
  expect(() =>
    admitMessageOrigin(
      m,
      narrowPrincipal,
      { applicationId: 'sample-app', channelId: 'a', actor: 'human' },
      'owner',
    ),
  ).toThrow('Message origin or audience is not authorized');

  // Even a grant explicitly allowing actor 'agent' on channel 'a' cannot open a host delegation
  // authority pinned to machine.json revision 'r1' because its origin revision is 'grant-<id>'.
  const agentGrant = await issueAppGrant(m, {
    appId: 'sample-app',
    appNamespace: 'sample-ns',
    scope: 'owned-only',
    messageOrigin: { channels: ['a'], actors: ['human', 'agent'] },
  });
  const agentGrantPrincipal = appGrantPrincipal(
    'host-a',
    agentGrant.grant.grantId,
    'sample-app',
    'sample-ns',
  );
  await expect(
    openApplicationAuthority(m, agentGrantPrincipal, {
      operationId: crypto.randomUUID(),
      binding: delegationBinding,
      conversationId: 'conv-1',
      runId: 'run-1',
      sourceMessageRef: communicationAuthorization.sourceMessageRef,
      authorizationQuote: communicationAuthorization.userAuthorizationQuote,
    }),
  ).rejects.toMatchObject({ code: 'DELEGATION_REFUSED' });

  // Grant 2 without messageOrigin falls back to machine.messageApplications['sample-app'].
  const hostBound = await issueAppGrant(m, {
    appId: 'sample-app',
    appNamespace: 'sample-ns',
    scope: 'owned-only',
  });
  const hostBoundPrincipal = appGrantPrincipal(
    'host-a',
    hostBound.grant.grantId,
    'sample-app',
    'sample-ns',
  );
  const admittedFallback = admitMessageOrigin(
    m,
    hostBoundPrincipal,
    { applicationId: 'sample-app', channelId: 'b', actor: 'agent' },
    'owner',
  );
  expect(admittedFallback.application?.revision).toBe('r1');

  // Revoking Grant 2 refuses immediately even though machine.json still has sample-app.
  await revokeAppGrant(m, { grantId: hostBound.grant.grantId });
  expect(() =>
    admitMessageOrigin(
      m,
      hostBoundPrincipal,
      { applicationId: 'sample-app', channelId: 'b', actor: 'human' },
      'conversation',
    ),
  ).toThrow('Message origin or audience is not authorized');

  // Pruning Grant 2 completely from grants.json STILL refuses fail-closed (never resurrects via machine.json).
  const remaining = loadGrantRecords(m).filter(
    (r) => r.grantId !== hostBound.grant.grantId,
  );
  await atomicWrite(
    grantsStorePath(m),
    `${JSON.stringify({ version: 1, grants: remaining }, null, 2)}\n`,
    0o600,
  );
  expect(() =>
    admitMessageOrigin(
      m,
      hostBoundPrincipal,
      { applicationId: 'sample-app', channelId: 'b', actor: 'human' },
      'conversation',
    ),
  ).toThrow('Message origin or audience is not authorized');
});

test('pre-seeded grants.json array supports valid messageOrigin and rejects tampered revision, ownerNotifications or reserved appId', () => {
  const dir = mkRoot();
  const m = makeMachine({
    stateDir: join(dir, 'state'),
    rcPrefix: 'host-a',
    messageApplications: {},
  });
  const storePath = grantsStorePath(m);
  privateRuntimeDirectory(dirname(storePath));
  const grantId = crypto.randomUUID();
  const baseRecord = {
    grantId,
    appId: 'plugin-app',
    appNamespace: 'plugin-ns',
    label: 'Embedded',
    scope: 'owned-only' as const,
    operations: ['session.list', 'message.send'],
    profiles: [],
    allowedWorkspaces: [],
    createdAt: new Date().toISOString(),
    expiresAt: null,
    revokedAt: null,
    tokenHash: hashGrantToken('smg_preseeded_valid_token_value'),
    messageOrigin: {
      revision: grantOriginRevision(grantId),
      channels: ['chat'],
      actors: ['human' as const],
      ownerNotifications: false as const,
    },
  };

  writeFileSync(storePath, `${JSON.stringify([baseRecord], null, 2)}\n`, { mode: 0o600 });
  const admitted = admitMessageOrigin(
    m,
    appGrantPrincipal('host-a', grantId, 'plugin-app', 'plugin-ns'),
    { applicationId: 'plugin-app', channelId: 'chat', actor: 'human' },
    'conversation',
  );
  expect(admitted.application?.revision).toBe(grantOriginRevision(grantId));

  // Tampered revision (does not match grantId) fails closed as CORRUPT_STATE.
  writeFileSync(
    storePath,
    `${JSON.stringify([{ ...baseRecord, messageOrigin: { ...baseRecord.messageOrigin, revision: 'r1' } }], null, 2)}\n`,
    { mode: 0o600 },
  );
  expect(() => loadGrantRecords(m)).toThrow('App grant store is unavailable');

  // Tampered revision matching another UUID also fails closed.
  writeFileSync(
    storePath,
    `${JSON.stringify([{ ...baseRecord, messageOrigin: { ...baseRecord.messageOrigin, revision: grantOriginRevision(crypto.randomUUID()) } }], null, 2)}\n`,
    { mode: 0o600 },
  );
  expect(() => loadGrantRecords(m)).toThrow('App grant store is unavailable');

  // Tampered ownerNotifications: true fails closed.
  writeFileSync(
    storePath,
    `${JSON.stringify([{ ...baseRecord, messageOrigin: { ...baseRecord.messageOrigin, ownerNotifications: true } }], null, 2)}\n`,
    { mode: 0o600 },
  );
  expect(() => loadGrantRecords(m)).toThrow('App grant store is unavailable');

  // Reserved stitchmux-terminal with messageOrigin fails closed.
  writeFileSync(
    storePath,
    `${JSON.stringify([{ ...baseRecord, appId: TERMINAL_CLIENT_APPLICATION_ID }], null, 2)}\n`,
    { mode: 0o600 },
  );
  expect(() => loadGrantRecords(m)).toThrow('App grant store is unavailable');

  // Pre-seeded grant carrying messageOrigin without message.send in operations fails closed.
  writeFileSync(
    storePath,
    `${JSON.stringify([{ ...baseRecord, operations: ['session.list'] }], null, 2)}\n`,
    { mode: 0o600 },
  );
  expect(() => loadGrantRecords(m)).toThrow('App grant store is unavailable');

  // Expired grant (expiresAt in the past, revokedAt: null) fails closed in admitMessageOrigin.
  writeFileSync(
    storePath,
    `${JSON.stringify([{ ...baseRecord, expiresAt: '2020-01-01T00:00:00.000Z' }], null, 2)}\n`,
    { mode: 0o600 },
  );
  expect(() =>
    admitMessageOrigin(
      m,
      appGrantPrincipal('host-a', grantId, 'plugin-app', 'plugin-ns'),
      { applicationId: 'plugin-app', channelId: 'chat', actor: 'human' },
      'conversation',
    ),
  ).toThrow('Message origin or audience is not authorized');
});

test('CLI control grant issue, list, requests, approve and --help handle --message-channel/--message-actor cleanly', async () => {
  const dir = mkRoot();
  const stateDir = join(dir, 'state');
  const m = makeMachine({ stateDir, rcPrefix: 'host-a', messageApplications: {} });
  const configPath = join(dir, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.STITCHMUX_CONFIG = configPath;
  env.STITCHMUX_STATE_DIR = stateDir;

  const runCli = async (...args: string[]) => {
    const proc = Bun.spawn(['bun', cli, 'control', 'grant', ...args], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  };

  // 1. --help documents the new flags.
  const help = await runCli('--help');
  expect(help.code).toBe(0);
  expect(help.stdout).toContain('--message-channel');
  expect(help.stdout).toContain('--message-actor');

  // 2. Flag validation negative controls:
  const missingCh = await runCli('issue', 'cli-app', '--message-channel');
  expect(missingCh.code).not.toBe(0);
  expect(missingCh.stderr).toContain('--message-channel needs a value');

  const badCh = await runCli('issue', 'cli-app', '--message-channel', 'bad channel');
  expect(badCh.code).not.toBe(0);
  expect(badCh.stderr).toContain('Invalid --message-channel');

  const missingActor = await runCli('issue', 'cli-app', '--message-actor');
  expect(missingActor.code).not.toBe(0);
  expect(missingActor.stderr).toContain('--message-actor needs a value');

  const badActor = await runCli(
    'issue',
    'cli-app',
    '--message-channel',
    'chat',
    '--message-actor',
    'bot',
  );
  expect(badActor.code).not.toBe(0);
  expect(badActor.stderr).toContain('Invalid --message-actor');

  const actorOnly = await runCli('issue', 'cli-app', '--message-actor', 'human');
  expect(actorOnly.code).not.toBe(0);
  expect(actorOnly.stderr).toContain(
    '--message-actor requires at least one --message-channel',
  );

  const wrongSub = await runCli('list', '--message-channel', 'chat');
  expect(wrongSub.code).not.toBe(0);
  expect(wrongSub.stderr).toContain("Unknown option '--message-channel'");

  // 3. issue with repeatable --message-channel prints origin in human and JSON output.
  const humanIssue = await runCli(
    'issue',
    'cli-app',
    '--message-channel',
    'desktop',
    '--message-channel',
    'relay',
  );
  expect(humanIssue.code).toBe(0);
  expect(humanIssue.stdout).toContain('message origin: desktop, relay (human)');

  const jsonIssue = await runCli(
    'issue',
    'cli-app-json',
    '--message-channel',
    'chat',
    '--message-actor',
    'human',
    '--message-actor',
    'agent',
    '--json',
  );
  expect(jsonIssue.code).toBe(0);
  const jsonReceipt = z
    .looseObject({
      grant: z.looseObject({
        grantId: z.string(),
        messageOrigin: z
          .looseObject({
            revision: z.string(),
            channels: z.array(z.string()),
            actors: z.array(z.string()),
            ownerNotifications: z.boolean(),
          })
          .optional(),
      }),
    })
    .parse(JSON.parse(jsonIssue.stdout));
  expect(jsonReceipt.grant.messageOrigin).toEqual({
    revision: grantOriginRevision(jsonReceipt.grant.grantId),
    channels: ['chat'],
    actors: ['human', 'agent'],
    ownerNotifications: false,
  });

  // 4. list displays ORIGIN column and reports expired status via isGrantActive.
  const expiredGrantId = crypto.randomUUID();
  const existingGrants = loadGrantRecords(m);
  await atomicWrite(
    grantsStorePath(m),
    `${JSON.stringify(
      {
        version: 1,
        grants: [
          ...existingGrants,
          {
            grantId: expiredGrantId,
            appId: 'expired-app',
            appNamespace: 'expired-ns',
            label: null,
            scope: 'owned-only',
            operations: ['session.list', 'message.send'],
            profiles: [],
            allowedWorkspaces: [],
            messageOrigin: {
              revision: grantOriginRevision(expiredGrantId),
              channels: ['desktop'],
              actors: ['human'],
              ownerNotifications: false,
            },
            createdAt: '2020-01-01T00:00:00.000Z',
            expiresAt: '2020-01-01T01:00:00.000Z',
            revokedAt: null,
            tokenHash: hashGrantToken('smg_expired_cli_list_test_token'),
          },
        ],
      },
      null,
      2,
    )}\n`,
    0o600,
  );
  const listed = await runCli('list');
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain('ORIGIN');
  expect(listed.stdout).toContain('desktop, relay (human)');
  expect(listed.stdout).toContain('chat (human, agent)');
  expect(listed.stdout).toMatch(/expired-app\s+expired-ns\s+owned-only\s+expired/);

  // 5. requests & approve show channels and actors clearly before/at approval.
  const req = await createGrantPairingRequest(m, {
    appId: 'req-app',
    scope: 'owned-only',
    operations: ['session.list', 'message.send'],
    messageOrigin: { channels: ['desktop'], actors: ['human', 'agent'] },
  });
  const reqList = await runCli('requests');
  expect(reqList.code).toBe(0);
  expect(reqList.stdout).toContain('ORIGIN');
  expect(reqList.stdout).toContain('desktop (human, agent)');

  const approved = await runCli('approve', req.requestId);
  expect(approved.code).toBe(0);
  expect(approved.stdout).toContain('message origin: desktop (human, agent)');
});
