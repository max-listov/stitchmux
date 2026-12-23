import { describe, expect, spyOn, test } from 'bun:test';
import { ApiError } from 'stitchkit';
import { rotateChatCredential } from '../src/chat/auth.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ExternalAdoptReceiptSchema } from '../src/control/schema/externalAdopt.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import * as adoptAntigravityModule from '../src/session/adoptAntigravity.ts';
import { appendSession } from '../src/session/registry.ts';
import {
  makeAntigravityProfile,
  makeAntigravitySession,
  makeClaudeSession,
  makeCliTestEnv,
  publishLiveSnapshot,
} from './helpers/antigravityAdoptApiFixture.ts';

async function catchApiError(run: () => Promise<unknown>): Promise<ApiError> {
  try {
    await run();
    throw new Error('Expected ApiError refusal, but call succeeded');
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
}

describe('external.discover and external.adopt real ControlServer E2E', () => {
  test('managed session caller (x-stitchmux-session + Bearer) is refused 403 FORBIDDEN on external.discover and external.adopt', async () => {
    const env = makeCliTestEnv(true);
    const publisher = new ControlPublisher(env.m);
    const control = createControlServer(env.m, publisher, undefined, () => env.m);
    const socket = controlSocket(env.m);
    try {
      const callerSession = makeClaudeSession(env.workspaceDir, {
        name: 'agent-a',
        chatEnabled: true,
      });
      await appendSession(env.m, callerSession);
      const credential = rotateChatCredential(env.m, callerSession);
      publishLiveSnapshot(env.m, publisher, [callerSession], 1);

      const managedClient = createControlClient({
        socket,
        session: callerSession.name,
        credential,
      });
      try {
        // Positive control: managed session credentials authenticate cleanly (not 401).
        const selfRow = await managedClient['session.get']({
          target: managedPeer(env.m.rcPrefix, callerSession),
        });
        expect(selfRow.identity.session).toBe('agent-a');

        const discoverErr = await catchApiError(() =>
          managedClient['external.discover']({}),
        );
        expect(discoverErr.status).toBe(403);
        expect(discoverErr.code).toBe('FORBIDDEN');

        const adoptErr = await catchApiError(() =>
          managedClient['external.adopt']({
            provider: 'antigravity',
            threadId: crypto.randomUUID(),
            mode: 'cold',
          }),
        );
        expect(adoptErr.status).toBe(403);
        expect(adoptErr.code).toBe('FORBIDDEN');
      } finally {
        await managedClient.close();
      }
    } finally {
      control.grantStreams.close();
      publisher.close();
      await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      env.cleanup();
    }
  });

  test('external.adopt upserts live native session so immediate session.get succeeds without a daemon poll tick', async () => {
    const env = makeCliTestEnv(false);
    const publisher = new ControlPublisher(env.m);
    const upsertResults: boolean[] = [];
    const origUpsert = publisher.upsertNativeSession.bind(publisher);
    publisher.upsertNativeSession = (machine, session) => {
      const ok = origUpsert(machine, session);
      upsertResults.push(ok);
      return ok;
    };
    let wakeCount = 0;
    const control = createControlServer(
      env.m,
      publisher,
      undefined,
      () => env.m,
      undefined,
      {
        wakeObservation: () => {
          wakeCount++;
        },
      },
    );
    const socket = controlSocket(env.m);
    const owner = createControlClient({ socket });
    const adoptSpy = spyOn(
      adoptAntigravityModule,
      'adoptAntigravityExternal',
    ).mockImplementation(async (machine, threadId, wantName, opts) => {
      const promoted = makeAntigravitySession(env.workspaceDir, threadId, {
        name: wantName ?? 'agy-e2e',
        chatEnabled: opts?.chatEnabled ?? true,
        profile: makeAntigravityProfile(opts?.profile ?? 'default'),
      });
      await appendSession(machine, promoted);
      const nowMs = Date.now();
      await new ManagedRuntimeStatusWriter(machine, promoted).write({
        protocol: 1,
        provider: 'antigravity',
        machine: machine.rcPrefix,
        session: promoted.name,
        threadId: promoted.uuid,
        registrationGeneration: promoted.registrationGeneration,
        nativeSession: promoted.nativeSession,
        generation: crypto.randomUUID(),
        sequence: 1,
        pid: process.pid,
        providerPid: process.pid,
        version: '1.22.0',
        connected: true,
        state: 'idle',
        reason: null,
        observedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + NATIVE_RUNTIME_TTL_MS).toISOString(),
        turn: null,
        events: [],
        nativeSequence: 0,
        nativeItems: [],
        pendingRequests: [],
        nativeSelection: null,
      });
      return { ok: true, session: promoted };
    });
    try {
      // Seed an empty live monitoring snapshot; no periodic daemon refresh will run after adopt.
      publishLiveSnapshot(env.m, publisher, [], 1);
      expect(publisher.read().sessions).toEqual([]);

      const threadId = crypto.randomUUID();
      const receipt = await owner['external.adopt']({
        provider: 'antigravity',
        threadId,
        mode: 'cold',
        name: 'agy-e2e',
        profile: 'work',
        chatEnabled: true,
      });
      const parsed = ExternalAdoptReceiptSchema.parse(receipt);
      expect(parsed.provider).toBe('antigravity');
      expect(parsed.threadId).toBe(threadId);
      expect(parsed.mode).toBe('cold');
      expect(parsed.profile).toBe('work');
      expect(parsed.terminatedPid).toBeNull();
      expect(parsed.chatEnabled).toBe(true);
      expect(parsed.session.target.session).toBe('agy-e2e');

      // external.adopt itself upserted the live row into the publisher before returning.
      expect(upsertResults).toEqual([true]);
      expect(wakeCount).toBe(1);
      expect(publisher.read().sessions.map((row) => row.identity.session)).toEqual([
        'agy-e2e',
      ]);

      // Immediate session.get returns the newly promoted session without waiting for a poll tick.
      const row = await owner['session.get']({ target: parsed.session.target });
      expect(row.identity).toEqual(parsed.session.target);
      expect(row.availability).toBe('live');
      expect(row.state).toBe('idle');
      expect(row.nativeSession).toEqual({
        runtime: 'antigravity',
        id: threadId,
        version: '1.22.0',
      });
      expect(row.capabilities.message).toBe(true);
      // session.get re-projects a native row from its status file at read time (so it never lags a
      // turn the file already ended); it replaces the adopted row rather than adding a second one.
      expect(upsertResults).toEqual([true, true]);
      expect(publisher.read().sessions.map((r) => r.identity.session)).toEqual([
        'agy-e2e',
      ]);
    } finally {
      adoptSpy.mockRestore();
      await owner.close();
      control.grantStreams.close();
      publisher.close();
      await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      env.cleanup();
    }
  });
});
