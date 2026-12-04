import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from 'stitchkit';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { controlHostContract } from '../src/control/grants/hostContract.ts';
import {
  DEFAULT_APP_GRANT_OPERATIONS,
  grantsStorePath,
  hashGrantToken,
} from '../src/control/grants/store.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { controlPrincipal, refuseOutsideService } from '../src/control/transport/auth.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { wireControlDescriptor } from '../src/control/wire/descriptor.ts';
import { MonitoringSnapshotSchema } from '../src/monitoring/schema.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { VERSION } from '../src/util/version.ts';

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-app-grants-'));
  const stateDir = join(root, 'state');
  const allowedDir = join(root, 'allowed');
  const outsideDir = join(root, 'outside');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const escapeLink = join(allowedDir, 'escape-link');
  symlinkSync(outsideDir, escapeLink);
  const m: MachineConfig = {
    rcPrefix: 'host-a',
    stateDir,
    fleet: { 'host-b': 'ssh-host-b' },
  } as unknown as MachineConfig;
  return { root, stateDir, allowedDir, outsideDir, escapeLink, m };
}

function makeSession(overrides: Partial<Session> & { name: string; dir: string }): Session {
  return {
    name: overrides.name,
    dir: overrides.dir,
    uuid: overrides.uuid ?? crypto.randomUUID(),
    registrationGeneration: overrides.registrationGeneration ?? crypto.randomUUID(),
    flags: [],
    archived: false,
    resumeText: 'continue',
    agent: overrides.agent ?? 'claude',
    promptModules: [],
    chatEnabled: true,
    ...(overrides.runtime ? { runtime: overrides.runtime } : {}),
    ...(overrides.nativeSession ? { nativeSession: overrides.nativeSession } : {}),
    ...(overrides.appNamespace ? { appNamespace: overrides.appNamespace } : {}),
    ...(overrides.appBindings ? { appBindings: overrides.appBindings } : {}),
    ...(overrides.profile ? { profile: overrides.profile } : {}),
  };
}

function publishSessions(
  m: MachineConfig,
  publisher: ControlPublisher,
  sessions: Session[],
  seq: number,
) {
  const now = new Date().toISOString();
  publisher.publish(
    m,
    MonitoringSnapshotSchema.parse({
      protocol: 1,
      version: VERSION,
      generation: crypto.randomUUID(),
      sequence: seq,
      pid: process.pid,
      rcPrefix: m.rcPrefix,
      scope: 'managed',
      observedAt: now,
      generatedAt: now,
      refreshDurationMs: 1,
      maxAgeMs: 10_000,
      limits: { items: 256, bytes: 512 * 1024 },
      omitted: 0,
      idleSleep: {
        enabled: false,
        idleAfterMinutes: 60,
        minAwakePerProfile: 1,
        checkIntervalSeconds: 60,
      },
      sessions: sessions.map((s) => ({
        plane: 'managed',
        name: s.name,
        agent: s.agent,
        uuid: s.uuid,
        rc: `${m.rcPrefix}-${s.name}`,
        address: `${m.rcPrefix}:${s.name}`,
        dir: s.dir,
        archived: s.archived,
        running: true,
        state: 'idle',
        model: 'Opus 5.5',
        modelReason: null,
        contextPercent: 10,
        statusLineRendersPerMinute: 0,
        uptimeSeconds: 10,
        startedAt: now,
        lastActivityAt: now,
        turnStartedAt: null,
        step: null,
        atPrompt: null,
        waitingFor: null,
        sleeping: false,
        pinned: false,
        memoryBytes: 1024,
        registrationGeneration: s.registrationGeneration ?? null,
        boundary: null,
        profile: { name: 'default', source: 'default' },
        observedAt: now,
      })),
    }),
  );
}

async function catchApiError(run: () => Promise<unknown>): Promise<ApiError> {
  try {
    await run();
    throw new Error('Expected ApiError refusal, but call succeeded');
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
}

test('controlHostContract operations never leak into wireControlDescriptor and declared-service is refused', () => {
  const wireOps = new Set(wireControlDescriptor.operations.map((op) => op.id));
  const wireCaller = servicePrincipal('host-b', 'declared-service');
  for (const hostOp of Object.keys(controlHostContract.endpoints)) {
    expect(wireOps.has(hostOp)).toBe(false);
    expect(() => refuseOutsideService(wireCaller, controlHostContract.meta.prefix, hostOp)).toThrow(
      /not part of the declared service/,
    );
  }
  expect(wireOps.has('session.list')).toBe(true);
  expect(() => refuseOutsideService(wireCaller, 'control', 'session.list')).not.toThrow();
});

test('x-stitchmux-grant rejects conflicting managed headers and accepts pre-seeded grants.json array', () => {
  const { root, allowedDir, m } = makeEnv();
  try {
    const preseededToken = 'smg_preseeded_plugin_token_0123456789abcdef';
    const path = grantsStorePath(m);
    mkdirSync(join(m.stateDir, 'control'), { recursive: true, mode: 0o700 });
    writeFileSync(
      path,
      JSON.stringify([
        {
          grantId: crypto.randomUUID(),
          appId: 'plugin-app',
          appNamespace: 'plugin-app',
          label: 'Pre-seeded',
          scope: 'owned-only',
          operations: [...DEFAULT_APP_GRANT_OPERATIONS],
          profiles: [],
          allowedWorkspaces: [allowedDir],
          createdAt: new Date().toISOString(),
          expiresAt: null,
          revokedAt: null,
          tokenHash: hashGrantToken(preseededToken),
        },
      ]),
      { mode: 0o600 },
    );
    const principal = controlPrincipal(m, new Headers({ 'x-stitchmux-grant': preseededToken }));
    expect(principal.kind).toBe('app-grant');
    if (principal.kind === 'app-grant') expect(principal.appId).toBe('plugin-app');
    expect(() =>
      controlPrincipal(
        m,
        new Headers({ 'x-stitchmux-grant': preseededToken, 'x-stitchmux-session': 'agent-a' }),
      ),
    ).toThrow(/Conflicting caller authentication headers/);
    expect(() =>
      controlPrincipal(
        m,
        new Headers({ 'x-stitchmux-grant': preseededToken, authorization: 'Bearer secret' }),
      ),
    ).toThrow(/Conflicting caller authentication headers/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('App Grants isolate two apps, prevent existence oracle, block forwarding & symlink escape, and abort watch on revoke', async () => {
  const { root, allowedDir, outsideDir, escapeLink, m } = makeEnv();
  const publisher = new ControlPublisher(m);
  let peerCalls = 0;
  const control = createControlServer(m, publisher, undefined, () => m, undefined, {
    runPeer: async () => {
      peerCalls++;
      throw new Error('runPeer must not be called for an App Grant');
    },
    createManagedSession: async (machine, input) => {
      const created = makeSession({
        name: input.name,
        dir: input.dir,
        agent: input.agent,
        registrationGeneration: input.registrationGeneration,
        appNamespace: input.appNamespace,
        ...(input.profile ? { profile: input.profile } : {}),
      });
      await appendSession(machine, created);
      return created;
    },
  });
  const socket = join(m.stateDir, 'control', 'api.sock');
  const owner = createControlClient({ socket });
  try {
    const ownerUuid = crypto.randomUUID();
    const ownerSession = makeSession({
      name: 'owner-main',
      dir: outsideDir,
      uuid: ownerUuid,
      runtime: 'native',
      nativeSession: { runtime: 'claude', id: ownerUuid, version: '2.0.0' },
    });
    const alphaSession = makeSession({
      name: 'alpha-one',
      dir: allowedDir,
      appNamespace: 'app-alpha',
    });
    const betaSession = makeSession({
      name: 'beta-one',
      dir: outsideDir,
      appNamespace: 'app-beta',
    });
    await appendSession(m, ownerSession);
    await appendSession(m, alphaSession);
    await appendSession(m, betaSession);
    publishSessions(m, publisher, [ownerSession, alphaSession, betaSession], 1);

    // 1. Issue two isolated grants via owner local IPC; verify 0600 file and hashed token.
    const alphaIssued = await owner['grant.issue']({
      appId: 'app-alpha',
      allowedWorkspaces: [allowedDir],
      profiles: ['claude:default', 'claude:work'],
    });
    const betaIssued = await owner['grant.issue']({
      appId: 'app-beta',
      allowedWorkspaces: [outsideDir],
    });
    const storeFile = grantsStorePath(m);
    expect(statSync(storeFile).mode & 0o777).toBe(0o600);
    const rawStore = readFileSync(storeFile, 'utf8');
    expect(rawStore).not.toContain(alphaIssued.token);
    expect(rawStore).toContain(hashGrantToken(alphaIssued.token));

    const alpha = createControlClient({ socket, grantToken: alphaIssued.token });
    const beta = createControlClient({ socket, grantToken: betaIssued.token });
    const bad = createControlClient({ socket, grantToken: 'smg_invalid_token_value' });
    try {
      // Invalid token fails with 401 UNAUTHORIZED (never 500), including on session.list.
      const unauthErr = await catchApiError(() => bad['session.list']());
      expect(unauthErr.status).toBe(401);
      expect(unauthErr.code).toBe('UNAUTHORIZED');

      // grant.inspect shows own grant only; inspecting beta's grantId is FORBIDDEN.
      const selfGrant = await alpha['grant.inspect']({});
      expect(selfGrant.appId).toBe('app-alpha');
      const foreignInspect = await catchApiError(() =>
        alpha['grant.inspect']({ grantId: betaIssued.grant.grantId }),
      );
      expect(foreignInspect.status).toBe(403);
      expect(foreignInspect.code).toBe('FORBIDDEN');

      // 2. Collection scoping: alpha sees only alpha-one (omitted = 0), beta sees only beta-one, owner sees all 3.
      const ownerList = await owner['session.list']();
      expect(ownerList.sessions.map((s) => s.identity.session).sort()).toEqual([
        'alpha-one',
        'beta-one',
        'owner-main',
      ]);
      const alphaList = await alpha['session.list']();
      expect(alphaList.sessions.map((s) => s.identity.session)).toEqual(['alpha-one']);
      expect(alphaList.omitted).toBe(0);
      const betaList = await beta['session.list']();
      expect(betaList.sessions.map((s) => s.identity.session)).toEqual(['beta-one']);
      expect(betaList.omitted).toBe(0);

      // 3. Zero existence oracle: foreign existing session vs nonexistent session produce identical refusal.
      const betaPeer = managedPeer(m.rcPrefix, betaSession);
      const nonexistentPeer = {
        kind: 'managed' as const,
        source: 'stitchmux' as const,
        machine: m.rcPrefix,
        agent: 'claude' as const,
        session: 'does-not-exist',
        threadId: crypto.randomUUID(),
      };
      const foreignGet = await catchApiError(() => alpha['session.get']({ target: betaPeer }));
      const missingGet = await catchApiError(() =>
        alpha['session.get']({ target: nonexistentPeer }),
      );
      expect(foreignGet.code).toBe('IDENTITY_MISMATCH');
      expect(foreignGet.status).toBe(missingGet.status);
      expect(foreignGet.code).toBe(missingGet.code);
      expect(foreignGet.message).toBe(missingGet.message);

      const foreignTranscript = await catchApiError(() =>
        alpha['transcript.read']({ target: betaPeer }),
      );
      expect(foreignTranscript.code).toBe('IDENTITY_MISMATCH');

      // 4. Default-deny operations & host admin ops return 403 FORBIDDEN.
      for (const call of [
        () => alpha['fleet.list']({}),
        () => alpha['directory.list']({ path: allowedDir }),
        () => alpha['external.list'](),
        () => alpha['external.discover']({}),
        () =>
          alpha['external.adopt']({
            provider: 'antigravity',
            threadId: crypto.randomUUID(),
            mode: 'cold',
          }),
        () => alpha['daemon.performance']({}),
        () => alpha['grant.list']({}),
        () => alpha['grant.issue']({ appId: 'rogue' }),
        () => alpha['session.bind']({ target: betaPeer, appId: 'app-alpha' }),
      ]) {
        const err = await catchApiError(call);
        expect(err.status).toBe(403);
        expect(err.code).toBe('FORBIDDEN');
      }

      // 5. Remote forwarding blocked (forwardable === false; runPeer never called) with zero fleet hostname oracle.
      const remoteStop = await catchApiError(() =>
        alpha['session.stop']({
          target: {
            kind: 'managed',
            source: 'stitchmux',
            machine: 'host-b',
            agent: 'claude',
            session: 'remote-agent',
            threadId: crypto.randomUUID(),
          },
        }),
      );
      const unknownRemoteStop = await catchApiError(() =>
        alpha['session.stop']({
          target: {
            kind: 'managed',
            source: 'stitchmux',
            machine: 'nonexistent-host',
            agent: 'claude',
            session: 'remote-agent',
            threadId: crypto.randomUUID(),
          },
        }),
      );
      expect(remoteStop.status).toBe(403);
      expect(remoteStop.code).toBe('FORBIDDEN');
      expect(unknownRemoteStop.status).toBe(remoteStop.status);
      expect(unknownRemoteStop.code).toBe(remoteStop.code);
      expect(unknownRemoteStop.message).toBe(remoteStop.message);
      expect(peerCalls).toBe(0);

      // 5b. model.list without target enforces grant profile scope (forbidden profile -> 403).
      const forbiddenModelList = await catchApiError(() =>
        alpha['model.list']({ runtime: 'claude', profile: 'personal' }),
      );
      expect(forbiddenModelList.status).toBe(403);
      expect(forbiddenModelList.code).toBe('FORBIDDEN');

      // 6. Symlink-escape & namespace spoofing refused on session.create; in-bounds create pins appNamespace.
      const symlinkEscape = await catchApiError(() =>
        alpha['session.create']({
          requestId: crypto.randomUUID(),
          name: 'alpha-escape',
          workspace: escapeLink,
          runtime: 'claude',
          mode: 'tui',
        }),
      );
      expect(symlinkEscape.status).toBe(403);
      expect(symlinkEscape.code).toBe('FORBIDDEN');

      const spoofNamespace = await catchApiError(() =>
        alpha['session.create']({
          requestId: crypto.randomUUID(),
          name: 'alpha-spoof',
          workspace: allowedDir,
          runtime: 'claude',
          mode: 'tui',
          appNamespace: 'app-beta',
        }),
      );
      expect(spoofNamespace.status).toBe(403);
      expect(spoofNamespace.code).toBe('FORBIDDEN');

      const badProfile = await catchApiError(() =>
        alpha['session.create']({
          requestId: crypto.randomUUID(),
          name: 'alpha-bad-prof',
          workspace: allowedDir,
          runtime: 'claude',
          mode: 'tui',
          profile: 'personal',
        }),
      );
      expect(badProfile.status).toBe(403);
      expect(badProfile.code).toBe('FORBIDDEN');

      // In-bounds session.create succeeds and automatically pins immutable appNamespace.
      const createdReceipt = await alpha['session.create']({
        requestId: crypto.randomUUID(),
        name: 'alpha-created',
        workspace: allowedDir,
        runtime: 'claude',
        mode: 'tui',
      });
      expect(createdReceipt.appNamespace).toBe('app-alpha');
      // Beta still cannot see alpha's newly created session.
      const betaOnCreated = await catchApiError(() =>
        beta['session.get']({ target: createdReceipt.target }),
      );
      expect(betaOnCreated.code).toBe('IDENTITY_MISMATCH');

      // Beta has empty grant.profiles (`[]`, default-only) and can pass explicit `profile: 'default'`.
      const betaDefaultCreated = await beta['session.create']({
        requestId: crypto.randomUUID(),
        name: 'beta-default-prof',
        workspace: outsideDir,
        runtime: 'claude',
        mode: 'tui',
        profile: 'default',
      });
      expect(betaDefaultCreated.appNamespace).toBe('app-beta');

      // 7. Explicit session.bind / session.unbind grants and revokes visibility of owner session,
      // including attachment.chunk / attachment.finalize / attachment.cancel after unbind!
      const ownerPeer = managedPeer(m.rcPrefix, ownerSession);
      const bound = await owner['session.bind']({ target: ownerPeer, appId: 'app-alpha' });
      expect(bound.bindings).toEqual(['app-alpha']);
      const alphaAfterBind = await alpha['session.list']();
      expect(alphaAfterBind.sessions.map((s) => s.identity.session).sort()).toEqual([
        'alpha-one',
        'owner-main',
      ]);
      const upload = await alpha['attachment.begin']({
        target: ownerPeer,
        uploadId: crypto.randomUUID(),
        mediaType: 'image/png',
        totalBytes: 5,
        digest: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      });
      const unbound = await owner['session.unbind']({ target: ownerPeer, appId: 'app-alpha' });
      expect(unbound.bindings).toEqual([]);
      const alphaAfterUnbind = await alpha['session.list']();
      expect(alphaAfterUnbind.sessions.map((s) => s.identity.session)).toEqual(['alpha-one']);
      for (const call of [
        () =>
          alpha['attachment.chunk']({
            target: ownerPeer,
            uploadId: upload.uploadId,
            offset: 0,
            data: Buffer.from('hello').toString('base64'),
          }),
        () => alpha['attachment.finalize']({ target: ownerPeer, uploadId: upload.uploadId }),
        () => alpha['attachment.cancel']({ target: ownerPeer, uploadId: upload.uploadId }),
      ]) {
        const err = await catchApiError(call);
        expect(err.code).toBe('IDENTITY_MISMATCH');
      }

      // 8. Pairing flow: grant.request creates pending request; owner approves → working token.
      const req = await owner['grant.request']({
        appId: 'app-gamma',
        scope: 'explicit-bindings',
      });
      expect(req.status).toBe('pending');
      const approved = await owner['grant.request.approve']({ requestId: req.requestId });
      const gamma = createControlClient({ socket, grantToken: approved.token });
      try {
        // explicit-bindings sees nothing until bound
        expect((await gamma['session.list']()).sessions).toEqual([]);
      } finally {
        await gamma.close();
      }

      // 9. Per-grant watch skips foreign idle ticks and aborts immediately on grant.revoke.
      const watchController = new AbortController();
      const stream = await alpha.watch.withOptions({ signal: watchController.signal });
      const iter = stream[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);
      if (first.done) throw new Error('Expected initial snapshot frame');
      expect(first.value.sessions.map((s) => s.identity.session)).toEqual(['alpha-one']);

      // Publish a foreign-only change (beta-one removed, alpha-one untouched): must NOT emit to alpha!
      publishSessions(m, publisher, [ownerSession, alphaSession], 2);
      const idleRace = await Promise.race([
        iter.next().then((r) => ({ kind: 'frame' as const, r })),
        Bun.sleep(150).then(() => ({ kind: 'quiet' as const })),
      ]);
      expect(idleRace.kind).toBe('quiet');

      // Now revoke alpha's grant → active watch stream terminates immediately!
      const revokeReceipt = await owner['grant.revoke']({ grantId: alphaIssued.grant.grantId });
      expect(revokeReceipt.revokedGrantIds).toEqual([alphaIssued.grant.grantId]);
      expect(revokeReceipt.abortedStreams).toBe(1);
      const afterRevoke = await Promise.race([
        iter.next().then((r) => ({ ok: true as const, done: r.done })),
        Bun.sleep(2_000).then(() => ({ ok: false as const, done: false })),
      ]).catch(() => ({ ok: true as const, done: true }));
      expect(afterRevoke.ok).toBe(true);
      expect(afterRevoke.done).toBe(true);

      // Revoked token is immediately rejected with 401 UNAUTHORIZED.
      const revokedCall = await catchApiError(() => alpha['session.list']());
      expect(revokedCall.status).toBe(401);
      expect(revokedCall.code).toBe('UNAUTHORIZED');
    } finally {
      await Promise.all([alpha.close(), beta.close(), bad.close()]);
    }
  } finally {
    await owner.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    rmSync(root, { recursive: true, force: true });
  }
});
