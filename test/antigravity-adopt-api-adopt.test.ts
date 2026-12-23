import { describe, expect, test } from 'bun:test';
import { createBoundedAdmission } from 'stitchkit/application';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { adoptExternalControl } from '../src/control/adopt.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import type { HostCatalogCache } from '../src/control/modelCatalogCache.ts';
import type { OperationContext } from '../src/control/operations/context.ts';
import { externalOperations } from '../src/control/operations/external.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ExternalAdoptReceiptSchema } from '../src/control/schema/externalAdopt.ts';
import { refusals } from '../src/control/schema/refusals.ts';
import type { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import type { ChatPrincipal, Session } from '../src/types.ts';
import {
  expectRefusal,
  makeAntigravitySession,
  makeApiTestEnv,
  makeExternal,
  publishLiveSnapshot,
} from './helpers/antigravityAdoptApiFixture.ts';
import { record, standIn } from './helpers/present.ts';

describe('external.adopt domain handler and operations', () => {
  test('refuses managed callers and honest fork refusal for antigravity', async () => {
    const env = makeApiTestEnv();
    try {
      const id = crypto.randomUUID();
      const managed: ChatPrincipal = managedPeer(
        'host-a',
        makeAntigravitySession(env.allowedDir, id),
      );
      await expectRefusal(
        () =>
          adoptExternalControl(env.m, { provider: 'antigravity', threadId: id }, managed),
        'FORBIDDEN',
      );
      const service = servicePrincipal('host-a', 'local');
      const err = await expectRefusal(
        () =>
          adoptExternalControl(
            env.m,
            { provider: 'antigravity', threadId: id, mode: 'fork' },
            service,
          ),
        'UNSUPPORTED',
      );
      expect(err.message).toContain('fork');
    } finally {
      env.cleanup();
    }
  });

  test('App Grant enforces confinement, appNamespace pinning, and sandbox BEFORE takeover', async () => {
    const env = makeApiTestEnv();
    try {
      const issued = await issueAppGrant(env.m, {
        appId: 'demo-app',
        appNamespace: 'demo-ns',
        scope: 'owned-only',
        operations: ['external.adopt'],
        profiles: ['antigravity:work'],
        allowedWorkspaces: [env.allowedDir],
        sandbox: 'workspace-strict',
        resourceLimits: { memoryMaxMb: 512 },
      });
      const principal: ChatPrincipal = {
        kind: 'app-grant',
        source: 'stitchmux',
        machine: 'host-a',
        grantId: issued.grant.grantId,
        appId: issued.grant.appId,
        appNamespace: issued.grant.appNamespace,
      };
      const threadId = crypto.randomUUID();
      let takeoverCalls = 0;

      for (const bad of [
        null,
        makeExternal({ threadId, profile: 'work', dir: env.outsideDir }),
        makeExternal({ threadId, profile: 'work', dir: env.escapeLink }),
        makeExternal({
          threadId,
          profile: 'work',
          dir: null,
          storage: 'missing',
          path: null,
        }),
        makeExternal({ threadId, profile: 'personal', dir: env.allowedDir }),
      ]) {
        const err = await expectRefusal(
          () =>
            adoptExternalControl(
              env.m,
              {
                provider: 'antigravity',
                threadId,
                mode: 'takeover',
                confirmWriterPid: 5555,
                confirmWriterStartTime: 'Mon Jan 1 00:00:00 2026',
              },
              principal,
              undefined,
              undefined,
              {
                discoverAntigravityOne: async () => bad,
                takeoverAntigravity: async () => {
                  takeoverCalls++;
                  return { ok: false, code: 'CREATE_FAILED' };
                },
              },
            ),
          'NOT_FOUND',
        );
        expect(err.message).toBe('External session is unavailable');
      }
      expect(takeoverCalls).toBe(0);

      await expectRefusal(
        () =>
          adoptExternalControl(
            env.m,
            {
              provider: 'antigravity',
              threadId,
              mode: 'takeover',
              confirmWriterPid: 5555,
              confirmWriterStartTime: 'Mon Jan 1 00:00:00 2026',
            },
            principal,
            undefined,
            undefined,
            {
              discoverAntigravityOne: async () =>
                makeExternal({ threadId, profile: 'work', dir: env.allowedDir }),
              assertSandboxAvailable: async () => {
                throw refusals.errors.SANDBOX_UNAVAILABLE({ message: 'no sandbox' });
              },
              takeoverAntigravity: async () => {
                takeoverCalls++;
                return { ok: false, code: 'CREATE_FAILED' };
              },
            },
          ),
        'SANDBOX_UNAVAILABLE',
      );
      expect(takeoverCalls).toBe(0);

      let seenOpts: Record<string, unknown> | undefined;
      const promoted = makeAntigravitySession(env.allowedDir, threadId, {
        name: 'ag-work',
        appNamespace: 'demo-ns',
        sandbox: 'workspace-strict',
        resourceLimits: { memoryMaxMb: 512 },
      });
      const { receipt } = await adoptExternalControl(
        env.m,
        { provider: 'antigravity', threadId, mode: 'cold' },
        principal,
        undefined,
        12_000,
        {
          discoverAntigravityOne: async () =>
            makeExternal({ threadId, profile: 'work', dir: env.allowedDir }),
          assertSandboxAvailable: async () =>
            standIn({
              available: true,
              backend: 'seatbelt',
              executable: '/usr/bin/sandbox-exec',
            }),
          adoptAntigravity: async (_m, _id, _name, opts) => {
            seenOpts = { ...opts };
            return { ok: true, session: promoted };
          },
        },
      );
      expect(seenOpts?.appNamespace).toBe('demo-ns');
      expect(seenOpts?.sandbox).toBe('workspace-strict');
      expect(seenOpts?.resourceLimits).toEqual({ memoryMaxMb: 512 });
      expect(seenOpts?.chatEnabled).toBe(true);
      expect(seenOpts?.profile).toBe('work');
      expect(ExternalAdoptReceiptSchema.parse(receipt).session.appNamespace).toBe(
        'demo-ns',
      );
    } finally {
      env.cleanup();
    }
  });

  test('App Grant refuses ambiguous candidate (profile: undefined) with NOT_FOUND and zero existence oracle', async () => {
    const env = makeApiTestEnv();
    try {
      const emptyGrant = await issueAppGrant(env.m, {
        appId: 'demo-ambig-empty',
        scope: 'owned-only',
        operations: ['external.adopt'],
        profiles: [],
        allowedWorkspaces: [env.allowedDir],
      });
      const defaultGrant = await issueAppGrant(env.m, {
        appId: 'demo-ambig-default',
        scope: 'owned-only',
        operations: ['external.adopt'],
        profiles: ['antigravity:default'],
        allowedWorkspaces: [env.allowedDir],
      });
      const threadId = crypto.randomUUID();
      const ambiguousCandidate = makeExternal({
        threadId,
        profile: undefined,
        dir: env.allowedDir,
        capabilities: {
          inspect: true,
          attemptAdopt: false,
          fork: false,
          terminateAndAdopt: false,
          releaseAtSource: false,
          reasons: ['Ambiguous across profiles: default, foreign-other'],
        },
      });
      let adoptCalls = 0;
      let takeoverCalls = 0;

      for (const { grant } of [emptyGrant, defaultGrant]) {
        const principal: ChatPrincipal = {
          kind: 'app-grant',
          source: 'stitchmux',
          machine: 'host-a',
          grantId: grant.grantId,
          appId: grant.appId,
          appNamespace: grant.appNamespace,
        };
        for (const req of [
          { provider: 'antigravity' as const, threadId, mode: 'cold' as const },
          {
            provider: 'antigravity' as const,
            threadId,
            mode: 'takeover' as const,
            confirmWriterPid: 5555,
            confirmWriterStartTime: 'Mon Jan 1 00:00:00 2026',
          },
        ]) {
          const err = await expectRefusal(
            () =>
              adoptExternalControl(env.m, req, principal, undefined, undefined, {
                discoverAntigravityOne: async () => ambiguousCandidate,
                adoptAntigravity: async () => {
                  adoptCalls++;
                  return { ok: false, code: 'AMBIGUOUS_PROFILE' };
                },
                takeoverAntigravity: async () => {
                  takeoverCalls++;
                  return { ok: false, code: 'AMBIGUOUS_PROFILE' };
                },
              }),
            'NOT_FOUND',
          );
          expect(err.message).toBe('External session is unavailable');
          expect(err.message).not.toContain('foreign-other');
        }
      }
      expect(adoptCalls).toBe(0);
      expect(takeoverCalls).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test('takeover happy path forwards confirmation and requireStartTimeMatch and returns terminatedPid', async () => {
    const env = makeApiTestEnv();
    try {
      const threadId = crypto.randomUUID();
      const startTime = 'Tue Feb 2 10:00:00 2026';

      // Service caller takeover happy path
      const service = servicePrincipal('host-a', 'local');
      let serviceCall: Record<string, unknown> | undefined;
      const servicePromoted = makeAntigravitySession(env.allowedDir, threadId, {
        name: 'ag-taken',
        chatEnabled: false,
        profile: {
          agent: 'antigravity',
          source: 'machine',
          name: 'work',
          dataDir: '/Users/user/.gemini/profiles/work',
          storage: 'file',
        },
      });
      const serviceRes = await adoptExternalControl(
        env.m,
        {
          provider: 'antigravity',
          threadId: threadId.toUpperCase(),
          mode: 'takeover',
          profile: 'work',
          name: 'ag-taken',
          chatEnabled: false,
          confirmWriterPid: 4242,
          confirmWriterStartTime: startTime,
        },
        service,
        undefined,
        15_000,
        {
          takeoverAntigravity: async (_m, id, pid, wantName, opts) => {
            serviceCall = { id, pid, wantName, opts };
            return { ok: true, session: servicePromoted, terminatedPid: pid };
          },
        },
      );
      expect(serviceCall?.id).toBe(threadId.toLowerCase());
      expect(serviceCall?.pid).toBe(4242);
      expect(serviceCall?.wantName).toBe('ag-taken');
      expect(serviceCall?.opts).toMatchObject({
        profile: 'work',
        chatEnabled: false,
        allowAutoRename: false,
        timeoutMs: 15_000,
        confirmWriterStartTime: startTime,
        requireStartTimeMatch: true,
      });
      const parsedService = ExternalAdoptReceiptSchema.parse(serviceRes.receipt);
      expect(parsedService.mode).toBe('takeover');
      expect(parsedService.terminatedPid).toBe(4242);
      expect(parsedService.profile).toBe('work');
      expect(parsedService.chatEnabled).toBe(false);
      expect(parsedService.session.target.session).toBe('ag-taken');

      // App Grant caller takeover happy path: sandbox check precedes takeover, confinement pinned
      const issued = await issueAppGrant(env.m, {
        appId: 'demo-takeover-app',
        appNamespace: 'takeover-ns',
        scope: 'owned-only',
        operations: ['external.adopt'],
        profiles: ['antigravity:work'],
        allowedWorkspaces: [env.allowedDir],
        sandbox: 'workspace-strict',
        resourceLimits: { memoryMaxMb: 256 },
      });
      const grantPrincipal: ChatPrincipal = {
        kind: 'app-grant',
        source: 'stitchmux',
        machine: 'host-a',
        grantId: issued.grant.grantId,
        appId: issued.grant.appId,
        appNamespace: issued.grant.appNamespace,
      };
      const order: string[] = [];
      let grantOpts: Record<string, unknown> | undefined;
      const grantPromoted = makeAntigravitySession(env.allowedDir, threadId, {
        name: 'ag-grant-taken',
        appNamespace: 'takeover-ns',
        sandbox: 'workspace-strict',
        resourceLimits: { memoryMaxMb: 256 },
        profile: {
          agent: 'antigravity',
          source: 'machine',
          name: 'work',
          dataDir: '/Users/user/.gemini/profiles/work',
          storage: 'file',
        },
      });
      const grantRes = await adoptExternalControl(
        env.m,
        {
          provider: 'antigravity',
          threadId,
          mode: 'takeover',
          confirmWriterPid: 5353,
          confirmWriterStartTime: startTime,
        },
        grantPrincipal,
        undefined,
        undefined,
        {
          discoverAntigravityOne: async () =>
            makeExternal({ threadId, profile: 'work', dir: env.allowedDir }),
          assertSandboxAvailable: async () => {
            order.push('sandbox');
            return {
              available: true,
              backend: 'seatbelt',
              executable: '/usr/bin/sandbox-exec',
            };
          },
          takeoverAntigravity: async (_m, _id, pid, _name, opts) => {
            order.push('takeover');
            grantOpts = { pid, ...record(opts) };
            return { ok: true, session: grantPromoted, terminatedPid: pid };
          },
        },
      );
      expect(order).toEqual(['sandbox', 'takeover']);
      expect(grantOpts).toMatchObject({
        pid: 5353,
        profile: 'work',
        appNamespace: 'takeover-ns',
        sandbox: 'workspace-strict',
        resourceLimits: { memoryMaxMb: 256 },
        confirmWriterStartTime: startTime,
        requireStartTimeMatch: true,
      });
      const parsedGrant = ExternalAdoptReceiptSchema.parse(grantRes.receipt);
      expect(parsedGrant.mode).toBe('takeover');
      expect(parsedGrant.terminatedPid).toBe(5353);
      expect(parsedGrant.session.appNamespace).toBe('takeover-ns');
    } finally {
      env.cleanup();
    }
  });

  test('never leaks raw host paths in refusals and upserts native session in externalOperations', async () => {
    const env = makeApiTestEnv();
    try {
      const threadId = crypto.randomUUID();
      const service = servicePrincipal('host-a', 'local');
      const refused = await expectRefusal(
        () =>
          adoptExternalControl(
            env.m,
            { provider: 'antigravity', threadId, mode: 'cold' },
            service,
            undefined,
            undefined,
            {
              adoptAntigravity: async () => ({
                ok: false,
                code: 'PRECONDITION_FAILED',
                error:
                  'writer pid 999 owns /Users/user/private/secret-dir/conversations.db',
              }),
            },
          ),
        'PRECONDITION_FAILED',
      );
      expect(refused.message).not.toContain('/Users/user/private');

      const publisher = new ControlPublisher(env.m);
      publishLiveSnapshot(env.m, publisher, [], 1);
      const upserted: Session[] = [];
      let woke = 0;
      const origUpsert = publisher.upsertNativeSession.bind(publisher);
      publisher.upsertNativeSession = (mCfg, s) => {
        upserted.push(s);
        return origUpsert(mCfg, s);
      };

      const promoted = makeAntigravitySession(env.allowedDir, threadId, {
        name: 'ag-live',
      });
      const ctx: OperationContext = {
        m: env.m,
        publisher,
        external: standIn<ExternalStatusPublisher>({}),
        mutations: createBoundedAdmission({ policy: { global: { maxConcurrent: 4 } } }),
        waits: createBoundedAdmission({ policy: { global: { maxConcurrent: 4 } } }),
        reads: createBoundedAdmission({ policy: { global: { maxConcurrent: 4 } } }),
        catalog: standIn<HostCatalogCache>({}),
        dependencies: { wakeObservation: () => woke++ },
      };
      const ops = externalOperations(ctx, {
        deps: { adoptAntigravity: async () => ({ ok: true, session: promoted }) },
      });
      const receipt = await ops.externalAdopt(
        { provider: 'antigravity', threadId, mode: 'cold' },
        service,
      );
      expect(receipt.session.target.session).toBe('ag-live');
      expect(upserted.map((s) => s.name)).toEqual(['ag-live']);
      expect(woke).toBe(1);
    } finally {
      env.cleanup();
    }
  });
});
