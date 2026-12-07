import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { requireCommunicationAuthorization } from '../src/chat/communicationAuthorization.ts';
import { managedPeer, servicePrincipal } from '../src/chat/identity.ts';
import { admitMessageOrigin } from '../src/chat/origin.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { openApplicationAuthority } from '../src/delegation/application.ts';
import { resolveDelegation } from '../src/delegation/resolve.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import type { ChatPrincipal } from '../src/types.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { createBackendTestScope, TERMINAL_ATTR } from './helpers/nativeClientBackendFixture.ts';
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
    expect(() => requireCommunicationAuthorization(localService, admitted, null)).not.toThrow();

    // ownerNotifications: false blocks notification: 'owner'
    expect(() => admitMessageOrigin(m, localService, TERMINAL_ATTR, 'owner')).toThrow(
      'Message origin or audience is not authorized',
    );

    // Foreign / forged principal.machine blocked by callers: [machine.rcPrefix]
    expect(() =>
      admitMessageOrigin(m, servicePrincipal('host-b', 'local'), TERMINAL_ATTR, 'conversation'),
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
    expect(() => requireCommunicationAuthorization(localService, unattributed, null)).toThrow(
      'communicationAuthorization is required',
    );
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
      applicationDelegationAuthorities: [{ binding, policy, leaseMs: 60_000, lifetimeMs: 300_000 }],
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
});
