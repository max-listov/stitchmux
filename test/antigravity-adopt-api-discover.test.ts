import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { discoverExternalControl } from '../src/control/adopt.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import {
  EXTERNAL_DISCOVER_MAX_BYTES,
  ExternalAdoptRequestSchema,
  ExternalDiscoverRequestSchema,
  ExternalDiscoverRowSchema,
} from '../src/control/schema/externalAdopt.ts';
import type { ChatPrincipal, ExternalSession } from '../src/types.ts';
import {
  expectRefusal,
  makeAntigravitySession,
  makeApiTestEnv,
  makeExternal,
} from './helpers/antigravityAdoptApiFixture.ts';
import { present } from './helpers/present.ts';

describe('externalAdopt browser-safe schemas', () => {
  test('schema module has zero node:, bun:, or root stitchkit imports', () => {
    const src = readFileSync(
      join(import.meta.dir, '..', 'src', 'control', 'schema', 'externalAdopt.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/from ['"](?:node:|bun:|stitchkit['"])/);
  });

  test('ExternalDiscoverRequestSchema and ExternalDiscoverRowSchema bounds and strictness', () => {
    expect(ExternalDiscoverRequestSchema.parse({})).toEqual({ limit: 64 });
    expect(ExternalDiscoverRequestSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(ExternalDiscoverRequestSchema.safeParse({ limit: 257 }).success).toBe(false);

    const base = {
      key: 'external:antigravity:host-a#11111111-1111-4111-8111-111111111111',
      provider: 'antigravity' as const,
      host: 'host-a',
      threadId: '11111111-1111-4111-8111-111111111111',
      profile: 'work',
      dir: '/Users/user/work/demo',
      title: null,
      updatedAt: new Date().toISOString(),
      storage: 'stored' as const,
      origin: 'cli' as const,
      writerEvidence: 'none-observed' as const,
      writerRuntime: null,
      capabilities: {
        inspect: true,
        attemptAdopt: true,
        fork: false,
        terminateAndAdopt: false,
        releaseAtSource: false,
        reasons: [],
      },
    };
    expect(ExternalDiscoverRowSchema.safeParse(base).success).toBe(true);
    const withPath = ExternalDiscoverRowSchema.safeParse({
      ...base,
      path: '/Users/user/.gemini/x',
    });
    expect(withPath.success).toBe(true);
    if (withPath.success) expect('path' in withPath.data).toBe(false);
    const withLastMessage = ExternalDiscoverRowSchema.safeParse({
      ...base,
      lastMessage: { text: 'secret' },
    });
    expect(withLastMessage.success).toBe(true);
    if (withLastMessage.success)
      expect('lastMessage' in withLastMessage.data).toBe(false);
  });

  test('ExternalAdoptRequestSchema requires takeover pair and forbids it in cold/fork', () => {
    const id = crypto.randomUUID();
    const ok = (payload: unknown) =>
      ExternalAdoptRequestSchema.safeParse(payload).success;
    expect(
      ExternalAdoptRequestSchema.parse({ provider: 'antigravity', threadId: id }).mode,
    ).toBe('cold');
    expect(ok({ provider: 'antigravity', threadId: id, mode: 'takeover' })).toBe(false);
    expect(
      ok({
        provider: 'antigravity',
        threadId: id,
        mode: 'takeover',
        confirmWriterPid: 4242,
      }),
    ).toBe(false);
    expect(
      ok({
        provider: 'antigravity',
        threadId: id,
        mode: 'takeover',
        confirmWriterStartTime: 'Mon Jan 1 00:00:00 2026',
      }),
    ).toBe(false);
    expect(
      ok({
        provider: 'antigravity',
        threadId: id,
        mode: 'takeover',
        confirmWriterPid: 4242,
        confirmWriterStartTime: 'Mon Jan 1 00:00:00 2026',
      }),
    ).toBe(true);
    expect(
      ok({ provider: 'antigravity', threadId: id, mode: 'cold', confirmWriterPid: 4242 }),
    ).toBe(false);
    expect(
      ok({
        provider: 'antigravity',
        threadId: id,
        mode: 'fork',
        confirmWriterStartTime: 'Mon Jan 1 00:00:00 2026',
      }),
    ).toBe(false);
  });
});

describe('external.discover domain handler', () => {
  test('refuses managed callers fail-closed with FORBIDDEN', async () => {
    const env = makeApiTestEnv();
    try {
      const managed: ChatPrincipal = managedPeer(
        'host-a',
        makeAntigravitySession(env.allowedDir, crypto.randomUUID()),
      );
      await expectRefusal(
        () => discoverExternalControl(env.m, { provider: 'antigravity' }, managed),
        'FORBIDDEN',
      );
    } finally {
      env.cleanup();
    }
  });

  test('App Grant filters workspace/symlink/null-dir/profile with zero existence oracle', async () => {
    const env = makeApiTestEnv();
    try {
      const issued = await issueAppGrant(env.m, {
        appId: 'demo-app',
        scope: 'owned-only',
        operations: ['external.discover'],
        profiles: ['antigravity:work'],
        allowedWorkspaces: [env.allowedDir],
      });
      const principal: ChatPrincipal = {
        kind: 'app-grant',
        source: 'stitchmux',
        machine: 'host-a',
        grantId: issued.grant.grantId,
        appId: issued.grant.appId,
        appNamespace: issued.grant.appNamespace,
      };
      const visibleId = crypto.randomUUID();
      const rows: ExternalSession[] = [
        makeExternal({ threadId: visibleId, profile: 'work', dir: env.allowedDir }),
        makeExternal({ profile: 'work', dir: env.outsideDir }),
        makeExternal({ profile: 'work', dir: env.escapeLink }),
        makeExternal({ profile: 'work', dir: null, storage: 'missing', path: null }),
        makeExternal({ profile: 'personal', dir: env.allowedDir }),
      ];
      const result = await discoverExternalControl(
        env.m,
        { provider: 'antigravity' },
        principal,
        undefined,
        { discoverAntigravity: async () => rows },
      );
      expect(result.sessions.map((s) => s.threadId)).toEqual([visibleId]);
      expect(result.sessions[0]?.profile).toBe('work');
      expect(result.omitted).toBe(0);
      expect(result.truncated).toBe(false);
      expect('path' in present(result.sessions[0], 'result.sessions[0]')).toBe(false);
      expect('lastMessage' in present(result.sessions[0], 'result.sessions[0]')).toBe(
        false,
      );
    } finally {
      env.cleanup();
    }
  });

  test('filters ambiguous Antigravity rows (profile: undefined) for App Grants and explicit profile', async () => {
    const env = makeApiTestEnv();
    try {
      const emptyGrant = await issueAppGrant(env.m, {
        appId: 'demo-empty-profiles',
        scope: 'owned-only',
        operations: ['external.discover'],
        profiles: [],
        allowedWorkspaces: [env.allowedDir],
      });
      const defaultGrant = await issueAppGrant(env.m, {
        appId: 'demo-default-profile',
        scope: 'owned-only',
        operations: ['external.discover'],
        profiles: ['antigravity:default'],
        allowedWorkspaces: [env.allowedDir],
      });
      const grantPrincipals: ChatPrincipal[] = [emptyGrant, defaultGrant].map(
        ({ grant }) => ({
          kind: 'app-grant',
          source: 'stitchmux',
          machine: 'host-a',
          grantId: grant.grantId,
          appId: grant.appId,
          appNamespace: grant.appNamespace,
        }),
      );
      const defaultId = crypto.randomUUID();
      const ambiguousId = crypto.randomUUID();
      const rows: ExternalSession[] = [
        makeExternal({
          threadId: defaultId,
          profile: 'default',
          dir: env.allowedDir,
          lastActivityMs: 1_700_000_002_000,
        }),
        makeExternal({
          threadId: ambiguousId,
          profile: undefined,
          dir: env.allowedDir,
          lastActivityMs: 1_700_000_001_000,
          capabilities: {
            inspect: true,
            attemptAdopt: false,
            fork: false,
            terminateAndAdopt: false,
            releaseAtSource: false,
            reasons: ['Ambiguous across profiles: default, foreign-other'],
          },
        }),
      ];

      for (const principal of grantPrincipals) {
        const res = await discoverExternalControl(
          env.m,
          { provider: 'antigravity' },
          principal,
          undefined,
          { discoverAntigravity: async () => rows },
        );
        expect(res.sessions.map((s) => s.threadId)).toEqual([defaultId]);
        expect(res.omitted).toBe(0);
        expect(res.truncated).toBe(false);
        expect(JSON.stringify(res)).not.toContain('foreign-other');
        expect(JSON.stringify(res)).not.toContain(ambiguousId);

        const explicitDefault = await discoverExternalControl(
          env.m,
          { provider: 'antigravity', profile: 'default' },
          principal,
          undefined,
          { discoverAntigravity: async () => rows },
        );
        expect(explicitDefault.sessions.map((s) => s.threadId)).toEqual([defaultId]);
        expect(JSON.stringify(explicitDefault)).not.toContain('foreign-other');
      }

      // Service caller without profile filter still observes the ambiguous row (positive control),
      // while explicit `profile: 'default'` excludes the ambiguous row (`profile: undefined`).
      const service = servicePrincipal('host-a', 'local');
      const allForService = await discoverExternalControl(
        env.m,
        { provider: 'antigravity' },
        service,
        undefined,
        { discoverAntigravity: async () => rows },
      );
      expect(allForService.sessions.map((s) => s.threadId)).toEqual([
        defaultId,
        ambiguousId,
      ]);

      const defaultForService = await discoverExternalControl(
        env.m,
        { provider: 'antigravity', profile: 'default' },
        service,
        undefined,
        { discoverAntigravity: async () => rows },
      );
      expect(defaultForService.sessions.map((s) => s.threadId)).toEqual([defaultId]);
    } finally {
      env.cleanup();
    }
  });

  test('enforces row limit and 512 KiB UTF-8 serialized byte budget', async () => {
    const env = makeApiTestEnv();
    try {
      const caller = servicePrincipal('host-a', 'local');
      const fiveRows = Array.from({ length: 5 }, (_, i) =>
        makeExternal({
          dir: env.allowedDir,
          lastActivityMs: 1_700_000_000_000 + i * 1_000,
        }),
      );
      const limited = await discoverExternalControl(
        env.m,
        { provider: 'antigravity', limit: 2 },
        caller,
        undefined,
        { discoverAntigravity: async () => fiveRows },
      );
      expect(limited.sessions).toHaveLength(2);
      expect(limited.truncated).toBe(true);
      expect(limited.omitted).toBe(3);

      const bigReason = 'r'.repeat(4_000);
      const bigRows = Array.from({ length: 200 }, (_, i) =>
        makeExternal({
          dir: env.allowedDir,
          lastActivityMs: 1_700_000_000_000 + i,
          capabilities: {
            inspect: true,
            attemptAdopt: false,
            fork: false,
            terminateAndAdopt: false,
            releaseAtSource: false,
            reasons: [bigReason],
          },
        }),
      );
      const bounded = await discoverExternalControl(
        env.m,
        { provider: 'antigravity', limit: 256 },
        caller,
        undefined,
        { discoverAntigravity: async () => bigRows },
      );
      expect(bounded.truncated).toBe(true);
      expect(bounded.omitted).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(
        EXTERNAL_DISCOVER_MAX_BYTES,
      );
    } finally {
      env.cleanup();
    }
  });
});
