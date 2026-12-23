import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { writeAntigravityCatalog } from '../src/agent/antigravity/catalog.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { loadAckedIds } from '../src/chat/ackLog.ts';
import { requireCommunicationAuthorization } from '../src/chat/communicationAuthorization.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { admitMessageOrigin } from '../src/chat/origin.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { openApplicationAuthority } from '../src/delegation/application.ts';
import { resolveDelegation } from '../src/delegation/resolve.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import type { ChatPrincipal } from '../src/types.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import {
  createBackendTestScope,
  TERMINAL_ATTR,
} from './helpers/nativeClientBackendFixture.ts';
import { present } from './helpers/present.ts';
import { makeAppPeer, makeCli, makeMachine, makePeer, makeSession } from './helpers.ts';

const { mkRoot } = createBackendTestScope();

describe('1. Built-in local terminal human origin', () => {
  test('admits local service principal with stitchmux-terminal/attach/human and enforces every negative control', async () => {
    const dir = mkRoot('stitchmux-native-term-');
    const m = makeMachine({
      stateDir: join(dir, 'state'),
      rcPrefix: 'host-a',
      messageApplications: {},
    });
    const localService = servicePrincipal('host-a', 'local');
    // Issue a real active App Grant for stitchmux-terminal (without messageOrigin) so the test
    // exercises the exact fallback path and proves an active grant never inherits builtinTerminalBinding.
    const activeTerminalGrant = await issueAppGrant(m, {
      appId: 'stitchmux-terminal',
      appNamespace: 'terminal',
      scope: 'owned-only',
    });

    const admitted = admitMessageOrigin(m, localService, TERMINAL_ATTR, 'conversation');
    expect(admitted.ingress).toBe('local-control');
    expect(admitted.actor).toBe('human');
    expect(admitted.assurance).toBe('application-attested');
    expect(admitted.application).toMatchObject({
      applicationId: 'stitchmux-terminal',
      channelId: 'attach',
      actor: 'human',
      revision: 'builtin',
    });
    expect(admitted.application?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(() =>
      requireCommunicationAuthorization(localService, admitted, null),
    ).not.toThrow();

    // ownerNotifications: false blocks notification: 'owner'
    expect(() => admitMessageOrigin(m, localService, TERMINAL_ATTR, 'owner')).toThrow(
      'Message origin or audience is not authorized',
    );

    // Foreign / forged principal.machine blocked by callers: [machine.rcPrefix]
    expect(() =>
      admitMessageOrigin(
        m,
        servicePrincipal('host-b', 'local'),
        TERMINAL_ATTR,
        'conversation',
      ),
    ).toThrow('Message origin or audience is not authorized');

    // Non-local-service principals are all refused with ORIGIN_REFUSED
    const refusedPrincipals: ChatPrincipal[] = [
      servicePrincipal('host-a', 'declared-service'),
      {
        kind: 'app-grant',
        source: 'stitchmux',
        machine: 'host-a',
        appId: 'stitchmux-terminal',
        appNamespace: 'terminal',
        grantId: activeTerminalGrant.grant.grantId,
      },
      {
        kind: 'app-grant',
        source: 'stitchmux',
        machine: 'host-a',
        appId: 'stitchmux-terminal',
        appNamespace: 'terminal',
        grantId: crypto.randomUUID(),
      },
      {
        kind: 'app-grant',
        source: 'stitchmux',
        machine: 'host-a',
        appId: 'other-app',
        appNamespace: 'other',
        grantId: crypto.randomUUID(),
      },
      makePeer({ machine: 'host-a', session: 'agent-a' }),
      makeCli('host-a'),
      makeAppPeer({ machine: 'host-a' }),
    ];
    for (const principal of refusedPrincipals) {
      let caught: unknown;
      try {
        admitMessageOrigin(m, principal, TERMINAL_ATTR, 'conversation');
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'ORIGIN_REFUSED' });
    }

    // Wrong channel or actor refused
    for (const badAttr of [
      { ...TERMINAL_ATTR, channelId: 'chat' },
      { ...TERMINAL_ATTR, actor: 'agent' as const },
      { ...TERMINAL_ATTR, actor: 'application' as const },
    ]) {
      let caught: unknown;
      try {
        admitMessageOrigin(m, localService, badAttr, 'conversation');
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'ORIGIN_REFUSED' });
    }

    // Unattributed service/local still requires communicationAuthorization
    const unattributed = admitMessageOrigin(m, localService, undefined, 'conversation');
    expect(() =>
      requireCommunicationAuthorization(localService, unattributed, null),
    ).toThrow('communicationAuthorization is required');
  });

  test('explicit machine config overrides built-in stitchmux-terminal binding', () => {
    const m = makeMachine({
      rcPrefix: 'host-a',
      messageApplications: {
        'stitchmux-terminal': {
          revision: 'custom-1',
          callers: ['host-a'],
          channels: ['custom-attach'],
          actors: ['human'],
          ownerNotifications: false,
        },
      },
    });
    const localService = servicePrincipal('host-a', 'local');
    let caught: unknown;
    try {
      admitMessageOrigin(m, localService, TERMINAL_ATTR, 'conversation');
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'ORIGIN_REFUSED' });

    const admitted = admitMessageOrigin(
      m,
      localService,
      { applicationId: 'stitchmux-terminal', channelId: 'custom-attach', actor: 'human' },
      'conversation',
    );
    expect(admitted.application?.revision).toBe('custom-1');
  });

  test('delegated child with applicationAuthority rejects stitchmux-terminal with DELEGATION_REFUSED', async () => {
    const root = mkRoot('stitchmux-native-deleg-');
    const binding = {
      applicationId: 'app-a',
      channelId: 'run',
      actor: 'agent' as const,
      revision: '1',
    };
    const policy = {
      access: 'read-only' as const,
      readScope: 'host' as const,
      workspace: root,
      network: false as const,
    };
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      chatEnabled: false,
      messageApplications: {
        'app-a': {
          revision: '1',
          callers: ['host-a'],
          channels: ['run'],
          actors: ['agent'],
          ownerNotifications: false,
        },
      },
      applicationDelegationAuthorities: [
        { binding, policy, leaseMs: 60_000, lifetimeMs: 300_000 },
      ],
    });
    const principal = servicePrincipal('host-a', 'local');
    const authority = await openApplicationAuthority(m, principal, {
      operationId: crypto.randomUUID(),
      binding,
      conversationId: 'conv-1',
      runId: 'run-1',
      sourceMessageRef: communicationAuthorization.sourceMessageRef,
      authorizationQuote: communicationAuthorization.userAuthorizationQuote,
    });
    const delegation = resolveDelegation(
      m,
      'antigravity',
      'native',
      root,
      crypto.randomUUID(),
      { parent: authority.parent, policy },
      principal,
    );
    const child = makeSession({
      name: 'agent-child',
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1' },
      registrationGeneration: crypto.randomUUID(),
      delegation,
    });
    await writeSessionsUnlocked(m, [child]);
    await expect(
      acceptControlMessage(
        m,
        principal,
        {
          target: managedPeer(m.rcPrefix, child),
          registrationGeneration: child.registrationGeneration,
          messageId: crypto.randomUUID(),
          body: 'from terminal',
          communicationAuthorization: null,
          origin: TERMINAL_ATTR,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'DELEGATION_REFUSED' });
  });

  test('deliverNativeRuntimePending delivers clean body for rawHumanPrompt: true while preserving structured origin in ledger and receipt, and frames default bindings', async () => {
    const root = mkRoot('stitchmux-raw-human-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      chatEnabled: false,
      messageApplications: {
        'trusted-ui': {
          revision: '1',
          callers: ['host-a'],
          channels: ['composer'],
          actors: ['human'],
          ownerNotifications: false,
          rawHumanPrompt: true,
        },
        'framed-ui': {
          revision: '1',
          callers: ['host-a'],
          channels: ['composer'],
          actors: ['human'],
          ownerNotifications: false,
        },
      },
    });
    const makeIdleSession = async (name: string) => {
      const session = {
        ...makeSession({
          name,
          dir: root,
          agent: 'antigravity',
          runtime: 'native',
          registrationGeneration: crypto.randomUUID(),
        }),
        nativeSession: {
          runtime: 'antigravity' as const,
          id: crypto.randomUUID(),
          version: '1.5.27',
        },
      };
      const generation = present(
        session.registrationGeneration,
        'session.registrationGeneration',
      );
      const projection = new AntigravityProjection(
        m,
        session,
        new ContentBuffer(m, session, generation),
        generation,
        process.pid,
      );
      projection.setSelection(
        { provider: 'antigravity', model: 'gemini-4-neon' },
        undefined,
        'admission',
        null,
      );
      projection.ready();
      await new ManagedRuntimeStatusWriter(m, session).write(projection.snapshot());
      await writeAntigravityCatalog(
        m,
        session,
        [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
        ],
        false,
      );
      await seedNativeSelection(m, session, {
        runtime: 'antigravity',
        model: { provider: 'antigravity', model: 'gemini-4-neon' },
      });
      return session;
    };
    const rawSession = await makeIdleSession('agent-raw');
    const framedSession = await makeIdleSession('agent-framed');
    await writeSessionsUnlocked(m, [rawSession, framedSession]);

    const principal = servicePrincipal('host-a', 'local');
    const rawMsgId = crypto.randomUUID();
    const rawReceipt = await acceptControlMessage(
      m,
      principal,
      {
        target: managedPeer(m.rcPrefix, rawSession),
        registrationGeneration: rawSession.registrationGeneration,
        messageId: rawMsgId,
        body: 'Plain human request from trusted UI',
        communicationAuthorization: null,
        origin: { applicationId: 'trusted-ui', channelId: 'composer', actor: 'human' },
      },
      AbortSignal.timeout(5_000),
    );
    expect(rawReceipt.origin).toMatchObject({
      actor: 'human',
      assurance: 'application-attested',
      application: { applicationId: 'trusted-ui', channelId: 'composer', actor: 'human' },
    });
    expect(
      loadLedger(m).find((row) => row?.id === rawMsgId)?.origin?.application
        ?.applicationId,
    ).toBe('trusted-ui');
    expect(
      await deliverNativeRuntimePending(
        m,
        rawSession,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      ),
    ).toBe(1);
    expect(readRuntimeInput(m, rawSession)?.text).toBe(
      'Plain human request from trusted UI',
    );

    // Negative control: default binding without rawHumanPrompt: true still delivers framed prompt.
    const framedMsgId = crypto.randomUUID();
    await acceptControlMessage(
      m,
      principal,
      {
        target: managedPeer(m.rcPrefix, framedSession),
        registrationGeneration: framedSession.registrationGeneration,
        messageId: framedMsgId,
        body: 'Framed human request',
        communicationAuthorization: null,
        origin: { applicationId: 'framed-ui', channelId: 'composer', actor: 'human' },
      },
      AbortSignal.timeout(5_000),
    );
    expect(
      await deliverNativeRuntimePending(
        m,
        framedSession,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      ),
    ).toBe(1);
    expect(readRuntimeInput(m, framedSession)?.text).toContain(
      '[application input via stitchmux/service@host-a · application: framed-ui · channel: composer · attributed author: human',
    );
  });
});
