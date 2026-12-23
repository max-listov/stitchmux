import { expect, test } from 'bun:test';
import { formatChatInjection } from '../src/chat/format.ts';
import { appGrantPrincipal, servicePrincipal } from '../src/chat/identity.ts';
import { admitMessageOrigin, allowsRawHumanPrompt } from '../src/chat/origin.ts';
import { GrantMessageOriginInputSchema } from '../src/chat/originSchema.ts';
import type { ChatMessage } from '../src/types.ts';
import { makeChatMessage, makeMachine, makePeer } from './helpers.ts';

const base: ChatMessage = makeChatMessage({
  id: '1',
  ts: '2026-07-24T10:00:00.000Z',
  from: makePeer({ session: 'router' }),
  to: makePeer({ session: 'worker' }),
  body: 'do the thing',
});

test('plain peer message → [chat from <from>] body', () => {
  expect(formatChatInjection(base)).toBe(
    '[chat from stitchmux/claude@host-a:router#11111111-1111-4111-8111-111111111111 · id: 1] do the thing',
  );
});

test('task is appended to the tag', () => {
  expect(formatChatInjection({ ...base, task: 'deploy' })).toBe(
    '[chat from stitchmux/claude@host-a:router#11111111-1111-4111-8111-111111111111 · task: deploy · id: 1] do the thing',
  );
});

test('onBehalfOf renders honest provenance without spoofing from', () => {
  // from stays the true (unspoofable) courier; the recipient still sees the real authority.
  expect(formatChatInjection({ ...base, onBehalfOf: 'owner' })).toBe(
    '[chat from stitchmux/claude@host-a:router#11111111-1111-4111-8111-111111111111 on behalf of owner · id: 1] do the thing',
  );
});

test('onBehalfOf + task combine in order', () => {
  expect(formatChatInjection({ ...base, onBehalfOf: 'owner', task: 'ship' })).toBe(
    '[chat from stitchmux/claude@host-a:router#11111111-1111-4111-8111-111111111111 on behalf of owner · task: ship · id: 1] do the thing',
  );
});

test('rawHumanPrompt omits [application input via ...] only for host-opted-in human service messages and keeps all other framing tags intact', () => {
  const m = makeMachine({
    rcPrefix: 'host-a',
    messageApplications: {
      'trusted-ui': {
        revision: '1',
        callers: ['host-a'],
        channels: ['composer'],
        actors: ['human'],
        ownerNotifications: false,
        rawHumanPrompt: true,
      },
      'default-ui': {
        revision: '1',
        callers: ['host-a'],
        channels: ['composer'],
        actors: ['human', 'agent'],
        ownerNotifications: false,
      },
      'agent-ui': {
        revision: '1',
        callers: ['host-a'],
        channels: ['run'],
        actors: ['agent', 'application'],
        ownerNotifications: false,
        rawHumanPrompt: true,
      },
    },
  });

  const svc = servicePrincipal('host-a', 'local');
  const trustedOrigin = admitMessageOrigin(
    m,
    svc,
    { applicationId: 'trusted-ui', channelId: 'composer', actor: 'human' },
    'conversation',
  );
  const humanMsg = makeChatMessage({
    id: 'msg-human',
    from: svc,
    to: makePeer({ session: 'worker' }),
    body: 'fix the bug directly',
    origin: trustedOrigin,
  });

  // Positive control: opted-in host binding + service + human + no task -> clean body.
  expect(allowsRawHumanPrompt(m, humanMsg)).toBe(true);
  expect(formatChatInjection(humanMsg, { rawHumanPrompt: true })).toBe(
    'fix the bug directly',
  );

  // Negative control 1: default formatChatInjection without opt-in still emits the wrapper.
  expect(formatChatInjection(humanMsg)).toContain(
    '[application input via stitchmux/service@host-a · application: trusted-ui · channel: composer · attributed author: human',
  );

  // Negative control 2: binding without rawHumanPrompt: true stays framed.
  const defaultOrigin = admitMessageOrigin(
    m,
    svc,
    { applicationId: 'default-ui', channelId: 'composer', actor: 'human' },
    'conversation',
  );
  const defaultMsg = makeChatMessage({
    id: 'msg-default',
    from: svc,
    to: makePeer({ session: 'worker' }),
    body: 'still framed',
    origin: defaultOrigin,
  });
  expect(allowsRawHumanPrompt(m, defaultMsg)).toBe(false);

  // Negative control 3: agent/application actor never gets raw prompt even if flag set on binding.
  const agentOrigin = admitMessageOrigin(
    m,
    svc,
    { applicationId: 'agent-ui', channelId: 'run', actor: 'agent' },
    'conversation',
  );
  const agentMsg = makeChatMessage({
    id: 'msg-agent',
    from: svc,
    to: makePeer({ session: 'worker' }),
    body: 'from automated agent',
    origin: agentOrigin,
  });
  expect(allowsRawHumanPrompt(m, agentMsg)).toBe(false);
  expect(formatChatInjection(agentMsg, { rawHumanPrompt: true })).toContain(
    '[application input via stitchmux/service@host-a · application: agent-ui · channel: run · attributed author: agent',
  );

  // Negative control 4: task or onBehalfOf keeps framing even on opted-in human binding.
  expect(allowsRawHumanPrompt(m, { ...humanMsg, task: 't-1' })).toBe(false);
  expect(
    formatChatInjection({ ...humanMsg, task: 't-1' }, { rawHumanPrompt: true }),
  ).toContain('task: t-1');
  expect(allowsRawHumanPrompt(m, { ...humanMsg, onBehalfOf: 'owner' })).toBe(false);

  // Negative control 5: app-grant principal, peer mail, and unknown ingress never get raw prompt.
  const grantMsg = {
    ...humanMsg,
    from: appGrantPrincipal('host-a', crypto.randomUUID(), 'trusted-ui', 'trusted'),
  };
  expect(allowsRawHumanPrompt(m, grantMsg)).toBe(false);
  expect(allowsRawHumanPrompt(m, base)).toBe(false);
  expect(formatChatInjection(base, { rawHumanPrompt: true })).toContain('[chat from ');

  const unknownMsg = makeChatMessage({
    id: 'msg-unknown',
    from: { kind: 'cli', source: 'stitchmux', machine: 'host-a' },
    to: makePeer({ session: 'worker' }),
    body: 'unattributed cli',
  });
  expect(allowsRawHumanPrompt(m, unknownMsg)).toBe(false);
  expect(formatChatInjection(unknownMsg, { rawHumanPrompt: true })).toContain(
    '[input via stitchmux/cli@host-a · author: unknown;',
  );

  // Negative control 6: App Grant messageOrigin input schema rejects rawHumanPrompt strictly.
  expect(
    GrantMessageOriginInputSchema.safeParse({
      channels: ['composer'],
      rawHumanPrompt: true,
    }).success,
  ).toBe(false);
});
