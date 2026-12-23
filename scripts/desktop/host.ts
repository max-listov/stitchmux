import type { Handlers } from 'stitchkit/server';
import type { controlHostContract } from '../../src/control/grants/hostContract.ts';
import { ago, HERE, uuid } from './data.ts';
import { prices } from './fleet.ts';
import { sleepUntil } from './state.ts';

const grants = { decided: false, revoked: false };
const profile = (
  agent: 'claude' | 'codex' | 'antigravity',
  name: string,
  email: string | null,
) => ({
  agent,
  name,
  source: name === 'default' ? ('default' as const) : ('machine' as const),
  storage: 'default' as const,
  directory: `/Users/user/.${agent}${name === 'default' ? '' : `-${name}`}`,
  directoryExists: true,
  email,
  label: email?.split('@')[0] ?? null,
  ownLabel: false,
});
const profiles = [
  profile('claude', 'default', 'work@example.com'),
  profile('claude', 'personal', 'personal@example.com'),
  profile('codex', 'default', 'work@example.com'),
  profile('antigravity', 'default', null),
];
const grant = {
  appId: 'com.example.planner',
  appNamespace: 'planner',
  label: 'Planner',
  scope: 'owned-only' as const,
  operations: ['session.create', 'message.send', 'transcript.read'],
  profiles: [],
  allowedWorkspaces: null,
  sessionEnvironment: [],
  createdAt: ago(9000),
};
const held = () => ({
  ...grant,
  grantId: uuid('grant'),
  expiresAt: sleepUntil(60_000),
  revokedAt: grants.revoked ? ago(0) : null,
});
const request = (status: 'pending' | 'approved' | 'denied') => ({
  ...grant,
  requestId: uuid('request'),
  appId: 'com.example.dashboard',
  label: 'Team Dashboard',
  scope: 'all' as const,
  ttlSeconds: null,
  status,
  expiresAt: sleepUntil(30),
  resolvedAt: null,
  grantId: null,
});

export const host: Partial<Handlers<typeof controlHostContract.endpoints>> = {
  'account.price': ({ input }) => {
    if (input.monthlyUsd === null) prices.delete(input.account);
    else prices.set(input.account, input.monthlyUsd);
    return input;
  },
  'account.probe': () => ({
    version: '0.110.0',
    machine: HERE,
    observedAt: ago(0),
    outcomes: [],
    accounts: [],
    problems: [],
  }),
  'host.doctor': () => ({
    version: '0.110.0',
    observedAt: ago(0),
    machine: HERE,
    mode: 'system',
    os: 'macOS 27.2',
    configFile: '/Users/user/.config/stitchmux/machine.json',
    stateDir: '/Users/user/.local/state/stitchmux',
    providers: (
      [
        ['claude', '3.4.1', null],
        ['codex', '1.20.0', null],
        ['antigravity', '2.1.0', null],
        ['opencode', null, 'The program was not found'],
        ['tmux', '3.7', null],
      ] as const
    ).map(([provider, version, error]) => ({
      provider,
      configuredPath: error ? null : `/opt/homebrew/bin/${provider}`,
      exists: !error,
      executable: !error,
      version,
      minVersion: null,
      supported: error ? null : true,
      error,
      candidates: [],
    })),
    pathConflicts: [
      {
        provider: 'codex',
        binaryName: 'codex',
        configuredPath: '/opt/homebrew/bin/codex',
        configuredVersion: '1.20.0',
        candidates: [
          {
            path: '/opt/homebrew/bin/codex',
            resolvedPath: '/opt/homebrew/bin/codex',
            version: '1.20.0',
            error: null,
          },
          {
            path: '/usr/local/bin/codex',
            resolvedPath: '/usr/local/bin/codex',
            version: '1.18.2',
            error: null,
          },
        ],
        detail: 'Another codex 1.18.2 comes first in PATH',
      },
    ],
    unconfiguredReasons: [
      { provider: 'opencode', code: 'missing', reason: 'The program was not found' },
    ],
    macos: null,
  }),
  'profile.list': () => ({ profiles }),
  'profile.create': ({ input }) => {
    const made = profile(input.agent, input.profile, null);
    profiles.push(made);
    return {
      profile: made,
      createdDirectory: true,
      configFile: '/Users/user/.config/stitchmux/machine.json',
    };
  },
  'profile.update': ({ input }) => {
    const at = profiles.findIndex(
      (one) => one.agent === 'claude' && one.name === input.profile,
    );
    const current = profiles[at];
    if (current === undefined) throw new Error('No such profile');
    const label = input.label === undefined ? current.label : input.label;
    const next = {
      ...current,
      name: input.name ?? current.name,
      label: label ?? current.email?.split('@')[0] ?? null,
      ownLabel: input.label === undefined ? current.ownLabel : input.label !== null,
    };
    profiles[at] = next;
    return { profile: next, configFile: '/Users/user/.config/stitchmux/machine.json' };
  },
  'profile.authStart': ({ input }) => {
    const name = input.profile ?? 'default';
    if (input.agent === 'codex')
      return {
        outcome: 'device-code',
        agent: 'codex',
        profile: name,
        verificationUrl: 'https://example.com/device',
        userCode: 'ABCD-1234',
        detail: 'Enter the code on the page',
      };
    if (input.agent === 'antigravity')
      return {
        outcome: 'code-entry',
        agent: 'antigravity',
        profile: name,
        flowId: uuid('flow'),
        authorizationUrl: 'https://example.com/authorize',
        expiresAt: sleepUntil(10),
        detail: 'Paste the code the page shows',
      };
    return {
      outcome: 'external-command-required',
      agent: 'claude',
      profile: name,
      command: ['claude', 'auth', 'login'],
      env: {},
      verificationUrl: null,
      reason: 'No browser on this machine',
    };
  },
  'profile.authRespond': ({ input }) => ({
    outcome: 'authenticated',
    agent: input.agent,
    profile: input.profile ?? 'default',
    email: 'new@example.com',
    authMethod: null,
    detail: 'Signed in',
  }),
  'profile.authLogout': ({ input }) => ({
    outcome: 'logged-out',
    agent: input.agent,
    profile: input.profile ?? 'default',
    detail: 'Signed out',
  }),
  'grant.list': () => ({ grants: [held()] }),
  'grant.revoke': () => {
    grants.revoked = true;
    return { revokedGrantIds: [uuid('grant')], abortedStreams: 0 };
  },
  'grant.request.list': () => ({ requests: grants.decided ? [] : [request('pending')] }),
  'grant.request.approve': () => {
    grants.decided = true;
    return { grant: held(), token: 'example-token-that-opens-nothing' };
  },
  'grant.request.deny': () => {
    grants.decided = true;
    return request('denied');
  },
};
