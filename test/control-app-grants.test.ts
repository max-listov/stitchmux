import { expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from 'stitchkit';
import { z } from 'zod';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { controlHostContract } from '../src/control/grants/hostContract.ts';
import {
  createGrantPairingRequest,
  grantRequestsPath,
} from '../src/control/grants/requestsStore.ts';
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
import { makeMachine } from './helpers.ts';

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
  const m: MachineConfig = makeMachine({
    rcPrefix: 'host-a',
    stateDir,
    projectsDir: join(stateDir, 'projects'),
    fleet: { 'host-b': 'ssh-host-b' },
  });
  return { root, stateDir, allowedDir, outsideDir, escapeLink, m };
}

function makeSession(
  overrides: Partial<Session> & { name: string; dir: string },
): Session {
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
    expect(() =>
      refuseOutsideService(wireCaller, controlHostContract.meta.prefix, hostOp),
    ).toThrow(/not part of the declared service/);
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
    const principal = controlPrincipal(
      m,
      new Headers({ 'x-stitchmux-grant': preseededToken }),
    );
    expect(principal.kind).toBe('app-grant');
    if (principal.kind === 'app-grant') expect(principal.appId).toBe('plugin-app');
    expect(() =>
      controlPrincipal(
        m,
        new Headers({
          'x-stitchmux-grant': preseededToken,
          'x-stitchmux-session': 'agent-a',
        }),
      ),
    ).toThrow(/Conflicting caller authentication headers/);
    expect(() =>
      controlPrincipal(
        m,
        new Headers({
          'x-stitchmux-grant': preseededToken,
          authorization: 'Bearer secret',
        }),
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
      const foreignGet = await catchApiError(() =>
        alpha['session.get']({ target: betaPeer }),
      );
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
      const bound = await owner['session.bind']({
        target: ownerPeer,
        appId: 'app-alpha',
      });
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
      const unbound = await owner['session.unbind']({
        target: ownerPeer,
        appId: 'app-alpha',
      });
      expect(unbound.bindings).toEqual([]);
      const alphaAfterUnbind = await alpha['session.list']();
      expect(alphaAfterUnbind.sessions.map((s) => s.identity.session)).toEqual([
        'alpha-one',
      ]);
      for (const call of [
        () =>
          alpha['attachment.chunk']({
            target: ownerPeer,
            uploadId: upload.uploadId,
            offset: 0,
            data: Buffer.from('hello').toString('base64'),
          }),
        () =>
          alpha['attachment.finalize']({ target: ownerPeer, uploadId: upload.uploadId }),
        () =>
          alpha['attachment.cancel']({ target: ownerPeer, uploadId: upload.uploadId }),
      ]) {
        const err = await catchApiError(call);
        expect(err.code).toBe('IDENTITY_MISMATCH');
      }

      // 8. Pairing flow: grant.request rejects workspace-gated write ops with empty workspaces,
      // accepts non-creating / workspace-scoped / all+null requests, and owner approves → token.
      for (const badReq of [
        { appId: 'app-gamma', scope: 'explicit-bindings' as const },
        {
          appId: 'app-gamma',
          scope: 'owned-only' as const,
          operations: ['session.list', 'session.fork'],
        },
        {
          appId: 'app-gamma',
          scope: 'owned-only' as const,
          operations: ['external.adopt'],
          allowedWorkspaces: [],
        },
        {
          appId: 'app-gamma',
          scope: 'owned-only' as const,
          operations: ['directory.list'],
          allowedWorkspaces: [],
        },
        { appId: 'app-gamma', scope: 'all' as const },
      ]) {
        const err = await catchApiError(() => owner['grant.request'](badReq));
        expect(err.status).toBe(400);
        expect(err.code).toBe('INVALID_INPUT');
        expect(err.message).toContain('allowedWorkspaces');
      }

      const scopedReq = await owner['grant.request']({
        appId: 'app-delta',
        scope: 'owned-only',
        allowedWorkspaces: [allowedDir],
        profiles: ['claude:work'],
      });
      expect(scopedReq.status).toBe('pending');
      expect(scopedReq.allowedWorkspaces).toEqual([realpathSync(allowedDir)]);

      const allReq = await owner['grant.request']({
        appId: 'app-all',
        scope: 'all',
        allowedWorkspaces: null,
      });
      expect(allReq.status).toBe('pending');
      expect(allReq.allowedWorkspaces).toBeNull();

      const req = await owner['grant.request']({
        appId: 'app-gamma',
        scope: 'explicit-bindings',
        operations: ['session.list'],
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
      const revokeReceipt = await owner['grant.revoke']({
        grantId: alphaIssued.grant.grantId,
      });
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

test('CLI control grant requests, approve, and --help surface workspaces, profiles, legacy empty-workspace warning, and scope semantics', async () => {
  const { root, stateDir, allowedDir, m } = makeEnv();
  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const cli = join(import.meta.dir, '..', 'src', 'cli.ts');

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.STITCHMUX_CONFIG = configPath;
  env.STITCHMUX_STATE_DIR = stateDir;

  const runCli = async (...args: string[]) => {
    const proc = Bun.spawn(['bun', cli, ...args], {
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

  try {
    // 1. --help documents owned-only vs explicit-bindings (including visibility of self-created sessions)
    // and same-user local app self-scoping via grant.issue.
    const help = await runCli('control', 'grant', '--help');
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('owned-only');
    expect(help.stdout).toContain('explicit-bindings');
    expect(help.stdout).toContain('not visible until bound');
    expect(help.stdout).toContain('session.bind');
    expect(help.stdout).toContain('grant.issue');
    expect(help.stdout).toContain('grant.revoke');
    expect(controlHostContract.endpoints['grant.issue'].desc).toContain('self-scoping');

    // 2. Create valid workspace-scoped, read-only, and all+null requests, plus seed one legacy empty-workspace request.
    const validReq = await createGrantPairingRequest(m, {
      appId: 'app-scoped',
      scope: 'owned-only',
      allowedWorkspaces: [allowedDir],
      profiles: ['claude:work'],
    });
    const readOnlyReq = await createGrantPairingRequest(m, {
      appId: 'app-readonly',
      scope: 'explicit-bindings',
      operations: ['session.list'],
    });
    const allReq = await createGrantPairingRequest(m, {
      appId: 'app-all',
      scope: 'all',
      allowedWorkspaces: null,
    });
    const legacyId = crypto.randomUUID();
    const reqFile = grantRequestsPath(m);
    const existing = z
      .looseObject({
        version: z.literal(1),
        requests: z.array(z.record(z.string(), z.unknown())),
      })
      .parse(JSON.parse(readFileSync(reqFile, 'utf8')));
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 10 * 60_000).toISOString();
    existing.requests.push({
      requestId: legacyId,
      appId: 'app-legacy',
      appNamespace: 'app-legacy',
      label: null,
      scope: 'explicit-bindings',
      operations: ['session.create', 'session.list'],
      profiles: [],
      allowedWorkspaces: [],
      ttlSeconds: null,
      status: 'pending',
      createdAt: nowIso,
      expiresAt: expiresIso,
      resolvedAt: null,
      grantId: null,
    });
    writeFileSync(reqFile, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
    chmodSync(reqFile, 0o600);

    // 3. `requests` table shows WORKSPACES, PROFILES, OPS and marks empty workspaces, any (*), and default profiles.
    const listed = await runCli('control', 'grant', 'requests');
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('WORKSPACES');
    expect(listed.stdout).toContain('PROFILES');
    expect(listed.stdout).toContain('OPS');
    expect(listed.stdout).toContain('claude:work');
    expect(listed.stdout).toContain('none (no create)');
    expect(listed.stdout).toContain('any (*)');
    expect(listed.stdout).toContain('default');
    expect(listed.stdout).toContain(validReq.allowedWorkspaces?.[0] ?? allowedDir);

    // 4. `approve` prints scope, ops, workspaces, profiles (no warning for valid scoped, all+null, or read-only requests).
    const approvedValid = await runCli('control', 'grant', 'approve', validReq.requestId);
    expect(approvedValid.code).toBe(0);
    expect(approvedValid.stdout).toContain('scope=owned-only');
    expect(approvedValid.stdout).toContain(`ops=${validReq.operations.length}`);
    expect(approvedValid.stdout).toContain('profiles: claude:work');
    expect(approvedValid.stdout).toContain(
      `workspaces: ${validReq.allowedWorkspaces?.[0]}`,
    );
    expect(approvedValid.stdout).not.toContain('warning:');

    const approvedAll = await runCli('control', 'grant', 'approve', allReq.requestId);
    expect(approvedAll.code).toBe(0);
    expect(approvedAll.stdout).toContain('scope=all');
    expect(approvedAll.stdout).toContain('workspaces: any (*)');
    expect(approvedAll.stdout).not.toContain('warning:');

    const approvedReadOnly = await runCli(
      'control',
      'grant',
      'approve',
      readOnlyReq.requestId,
    );
    expect(approvedReadOnly.code).toBe(0);
    expect(approvedReadOnly.stdout).toContain('ops=1');
    expect(approvedReadOnly.stdout).toContain('workspaces: none (no create)');
    expect(approvedReadOnly.stdout).not.toContain('warning:');

    // 5. `approve` on a legacy empty-workspace request with session.create prints an explicit warning.
    const approvedLegacy = await runCli('control', 'grant', 'approve', legacyId);
    expect(approvedLegacy.code).toBe(0);
    expect(approvedLegacy.stdout).toContain('scope=explicit-bindings');
    expect(approvedLegacy.stdout).toContain('ops=2');
    expect(approvedLegacy.stdout).toContain('workspaces: none (no create)');
    expect(approvedLegacy.stdout).toContain('profiles: default');
    expect(approvedLegacy.stdout).toContain('warning:');
    expect(approvedLegacy.stdout).toContain('session.create');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('same-user local app self-scopes via grant.issue on owner IPC, drops host-admin rights, and rotates cleanly', async () => {
  const { root, allowedDir, outsideDir, m } = makeEnv();
  const publisher = new ControlPublisher(m);
  const control = createControlServer(m, publisher, undefined, () => m, undefined, {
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
  const ownerIpc = createControlClient({ socket });
  try {
    const ownerUuid = crypto.randomUUID();
    const ownerSession = makeSession({
      name: 'owner-private',
      dir: outsideDir,
      uuid: ownerUuid,
      runtime: 'native',
      nativeSession: { runtime: 'claude', id: ownerUuid, version: '2.0.0' },
    });
    await appendSession(m, ownerSession);

    // 1. Same-user local app runtime connects without auth headers and self-issues a scoped grant directly.
    const firstIssued = await ownerIpc['grant.issue']({
      appId: 'desktop-app',
      scope: 'owned-only',
      allowedWorkspaces: [allowedDir],
      profiles: ['*'],
      label: 'Desktop app self-scoped',
    });
    expect(firstIssued.grant.appId).toBe('desktop-app');
    expect(firstIssued.grant.appNamespace).toBe('desktop-app');
    expect(firstIssued.grant.scope).toBe('owned-only');
    expect(firstIssued.grant.allowedWorkspaces).toEqual([realpathSync(allowedDir)]);
    expect(firstIssued.grant.profiles).toEqual(['*']);
    expect(firstIssued.token.startsWith('smg_')).toBe(true);

    // 2. Switching to the self-issued token drops host-admin privileges and confines sessions/workspaces.
    const scoped = createControlClient({ socket, grantToken: firstIssued.token });
    let rotated: ReturnType<typeof createControlClient> | null = null;
    try {
      const inspected = await scoped['grant.inspect']({});
      expect(inspected.grantId).toBe(firstIssued.grant.grantId);
      expect(inspected.appId).toBe('desktop-app');

      // Negative controls: self-issued App Grant cannot re-escalate, issue/revoke grants, or read fleet.
      for (const forbidden of [
        () =>
          scoped['grant.issue']({
            appId: 'desktop-app',
            scope: 'all',
            allowedWorkspaces: null,
          }),
        () => scoped['grant.list']({}),
        () => scoped['grant.revoke']({ grantId: firstIssued.grant.grantId }),
        () =>
          scoped['grant.request']({
            appId: 'desktop-app',
            scope: 'owned-only',
            allowedWorkspaces: [allowedDir],
          }),
        () => scoped['grant.request.list']({}),
        () => scoped['grant.request.approve']({ requestId: crypto.randomUUID() }),
        () => scoped['grant.request.deny']({ requestId: crypto.randomUUID() }),
        () =>
          scoped['session.bind']({
            target: managedPeer(m.rcPrefix, ownerSession),
            appId: 'desktop-app',
          }),
        () => scoped['fleet.list']({}),
      ]) {
        const err = await catchApiError(forbidden);
        expect(err.status).toBe(403);
        expect(err.code).toBe('FORBIDDEN');
      }

      // Owner session stays hidden (zero existence oracle).
      publishSessions(m, publisher, [ownerSession], 1);
      expect((await scoped['session.list']()).sessions).toEqual([]);
      const foreignRead = await catchApiError(() =>
        scoped['session.get']({ target: managedPeer(m.rcPrefix, ownerSession) }),
      );
      expect(foreignRead.code).toBe('IDENTITY_MISMATCH');

      // Workspace boundary: allowedDir passes (pinned to appNamespace), outsideDir is refused.
      const createdInAllowed = await scoped['session.create']({
        requestId: crypto.randomUUID(),
        name: 'desktop-worker-1',
        workspace: allowedDir,
        flags: [],
      });
      expect(createdInAllowed.target.session).toBe('desktop-worker-1');

      const deniedOutside = await catchApiError(() =>
        scoped['session.create']({
          requestId: crypto.randomUUID(),
          name: 'desktop-worker-denied',
          workspace: outsideDir,
          flags: [],
        }),
      );
      expect(deniedOutside.status).toBe(403);
      expect(deniedOutside.code).toBe('FORBIDDEN');

      // 3. Reconnect / workspace update: issue replacement over owner IPC and revoke superseded grantId.
      const appSession = makeSession({
        name: 'desktop-worker-1',
        dir: allowedDir,
        agent: createdInAllowed.target.agent,
        uuid: createdInAllowed.target.threadId,
        appNamespace: 'desktop-app',
      });
      publishSessions(m, publisher, [ownerSession, appSession], 2);

      const watchAbort = new AbortController();
      const oldStream = await scoped.watch.withOptions({ signal: watchAbort.signal });
      const oldIter = oldStream[Symbol.asyncIterator]();
      const firstFrame = await oldIter.next();
      expect(firstFrame.done).toBe(false);
      if (firstFrame.done) throw new Error('Expected initial snapshot frame');
      expect(firstFrame.value.sessions.map((s) => s.identity.session)).toEqual([
        'desktop-worker-1',
      ]);

      const secondIssued = await ownerIpc['grant.issue']({
        appId: 'desktop-app',
        scope: 'owned-only',
        allowedWorkspaces: [allowedDir, outsideDir],
        profiles: ['*'],
      });
      const revoked = await ownerIpc['grant.revoke']({
        grantId: firstIssued.grant.grantId,
      });
      expect(revoked.revokedGrantIds).toEqual([firstIssued.grant.grantId]);
      expect(revoked.abortedStreams).toBe(1);

      const streamEnded = await Promise.race([
        oldIter.next().then((r) => ({ ok: true as const, done: r.done })),
        Bun.sleep(2_000).then(() => ({ ok: false as const, done: false })),
      ]).catch(() => ({ ok: true as const, done: true }));
      expect(streamEnded.ok).toBe(true);
      expect(streamEnded.done).toBe(true);

      const oldTokenErr = await catchApiError(() => scoped['session.list']());
      expect(oldTokenErr.status).toBe(401);
      expect(oldTokenErr.code).toBe('UNAUTHORIZED');

      // Replacement token retains access to existing appNamespace session and expanded workspace.
      rotated = createControlClient({ socket, grantToken: secondIssued.token });
      expect(
        (await rotated['session.list']()).sessions.map((s) => s.identity.session),
      ).toEqual(['desktop-worker-1']);
      const createdInExpanded = await rotated['session.create']({
        requestId: crypto.randomUUID(),
        name: 'desktop-worker-2',
        workspace: outsideDir,
        flags: [],
      });
      expect(createdInExpanded.target.session).toBe('desktop-worker-2');
    } finally {
      await Promise.all([scoped.close(), rotated?.close()]);
    }
  } finally {
    await ownerIpc.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    rmSync(root, { recursive: true, force: true });
  }
});
