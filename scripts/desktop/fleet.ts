import { planPrice } from '../../src/fleet/planPrices.ts';
import {
  ago,
  controlRow,
  HERE,
  type Invented,
  isRunning,
  peerOf,
  THERE,
  uuid,
  windows,
} from './data.ts';
import { all, live, type Output, sleepUntil } from './state.ts';

const limits = (short: number, long: number) => ({
  answer: 'known' as const,
  plan: 'Max',
  windows: windows(short, long),
  observedAt: ago(6),
  source: 'native' as const,
  error: null,
});

type FleetAnswer = Output<'fleet.list'>;
type FleetRow = FleetAnswer['machines'][number]['sessions'][number];

const said = (minutes: number): FleetRow['lastMessage'] => ({
  id: 'last',
  seq: 1,
  createdAt: ago(minutes),
  role: 'assistant',
  kind: 'message',
  text: 'Done.',
  title: null,
  toolName: null,
  toolCallId: null,
  status: null,
  rawType: null,
  done: true,
  result: null,
  input: null,
  image: null,
  usage: null,
  resultText: null,
  doneAt: null,
  agent: null,
});

function fleetRow(session: Invented): FleetRow {
  const running = isRunning(session);
  const percent = typeof session.context === 'number' ? session.context : null;
  return {
    name: session.name,
    agent: session.agent,
    dir: session.dir,
    uuid: peerOf(session).threadId,
    rc: session.name,
    running,
    archived: session.archived === true,
    sleeping: session.sleeping === true,
    pinned: session.pinned === true,
    state: session.sleeping ? 'sleeping' : session.state,
    atPrompt: session.state === 'prompt' ? (session.ask ?? null) : null,
    waitingFor: session.state.startsWith('waiting') ? (session.ask ?? null) : null,
    lifecycleError: session.trouble ?? null,
    model: session.model[1],
    modelId: session.model[0],
    modelReason: null,
    ...(session.terminal && session.agent === 'claude'
      ? { effort: session.effort ?? 'high' }
      : {}),
    context: {
      text: null,
      usedTokens: percent === null ? null : percent * 2000,
      limitTokens: 200_000,
      percent,
      rawLimitTokens: 200_000,
      window: 'model-limit',
      ...(typeof session.context === 'string' ? { fresh: session.context } : {}),
    },
    uptime: { text: null, seconds: running ? (session.minutes ?? 30) * 60 : null },
    stale: session.stale ?? [],
    staleUnknown: null,
    role: session.role ?? null,
    turnStartedAt: session.state === 'working' ? ago(4) : null,
    ...(running
      ? { ongoing: session.ongoing ?? { background: [], runs: [], releases: [] } }
      : {}),
    account: session.account
      ? {
          label: session.account,
          organization: null,
          subscription: 'max',
          provider: null,
        }
      : null,
    planLimits: session.account
      ? limits(
          session.account.startsWith('work') ? 64 : 22,
          session.account.startsWith('work') ? 88 : 41,
        )
      : null,
    costUsd: session.agent === 'opencode' ? 1.84 : null,
    envFile:
      session.name === 'notes-sync'
        ? { path: `${session.dir}/.env`, present: false }
        : null,
    profile: session.profile ?? 'default',
    ...(session.account ? { profileLabel: session.account.split('@')[0] } : {}),
    createdAt: ago(20_000),
    lastMessage: running ? said(session.minutes ?? 30) : null,
    letters: session.letters ? { total: session.letters, lastAt: ago(35) } : null,
    tmux: null,
  };
}

/** Whose plan each program spends. */
const PAYS: Record<string, string> = {
  claude: 'claude',
  codex: 'chatgpt',
  antigravity: 'antigravity',
};

/** The profile an account is signed in under. */
const login = (label: string) =>
  /^(work|maps)/.test(label) ? 'default' : (label.split('@')[0] ?? label);

/** What a person said a plan costs, by account. */
export const prices = new Map<string, number>([['chatgpt:work@example.com', 200]]);

export function fleet(): FleetAnswer {
  const machine = (name: string, behind: 'minor' | null) => ({
    machine: name,
    alias: null,
    ok: true,
    error: null,
    version: behind ? '0.109.0' : '0.110.0',
    release: null,
    behind,
    sessions: all()
      .filter((session) => (session.machine ?? HERE) === name)
      .map(fleetRow),
    inventory: null,
    fallback: null,
  });
  const account = (
    label: string,
    provider: string,
    short: number,
    long: number,
    error: string | null = null,
  ) => ({
    id: `${provider}:${label}`,
    label,
    provider,
    plan: { claude: 'max', chatgpt: 'pro' }[provider] ?? 'Google AI Ultra',
    subscription: provider === 'claude' ? 'Ultra' : null,
    subscribedAt:
      provider === 'claude'
        ? label.startsWith('personal')
          ? ago(17 * 1440)
          : '2026-03-16T08:00:00.000Z'
        : null,
    ...price(`${provider}:${label}`, provider),
    paidUntil: provider === 'chatgpt' ? sleepUntil(19 * 1440) : null,
    costUsd: provider === 'chatgpt' ? 12.4 : null,
    sessions: all()
      .filter((session) => session.account === label && PAYS[session.agent] === provider)
      .map((session) => `${session.machine ?? HERE}:${session.name}`),
    profiles: [
      {
        machine: HERE,
        profile: login(label),
        name: login(label),
        label: label.split('@')[0],
        sessions: 3,
        error: null,
        attemptedAt: ago(6),
        loginExpiresAt: sleepUntil(2 * 1440),
      },
      ...(error || (provider === 'claude' && label.startsWith('work'))
        ? [
            {
              machine: THERE,
              profile: 'default',
              name: 'default',
              sessions: 0,
              error,
              attemptedAt: ago(6),
              ...(error ? { signedOutAt: ago(900) } : {}),
            },
          ]
        : []),
    ],
    limits: {
      ...limits(short, long),
      windows: windows(short, long).map((window) => ({ ...window, expired: false })),
      stale: false,
      error,
    },
  });
  const price = (id: string, provider: string) =>
    planPrice(
      {
        id,
        provider,
        plan: provider === 'chatgpt' ? 'pro' : 'ultra',
        subscription: null,
      },
      Object.fromEntries(prices),
    );
  return {
    version: '0.110.0',
    generatedAt: ago(0),
    latest: '0.110.0',
    latestAt: ago(4000),
    machines: [
      machine(HERE, null),
      {
        ...machine(THERE, 'minor'),
        fallback: 'Read over SSH: the direct connection is closed',
      },
      { ...machine('laptop', null), ok: false, error: 'Did not answer in 8 seconds' },
    ],
    accounts: [
      // As they come: by nothing a reader could use.
      account('maps@example.com', 'antigravity', 5, 59),
      account('work@example.com', 'chatgpt', 12, 93, 'The login has ended'),
      account('work@example.com', 'claude', 64, 88),
      { ...account('studio@example.com', 'claude', 0, 0), limits: null },
      account('personal@example.com', 'claude', 22, 41),
    ],
  };
}

export const snapshot = (): Output<'session.list'> => ({
  protocol: 1,
  version: '0.110.0',
  machine: HERE,
  generation: uuid('snapshot'),
  sequence: live.sequence,
  status: 'live',
  reason: 'invented',
  observedAt: ago(0),
  expiresAt: sleepUntil(5),
  omitted: 0,
  sessions: all()
    .filter((session) => (session.machine ?? HERE) === HERE)
    .map(controlRow),
});
