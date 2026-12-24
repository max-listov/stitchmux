import type { ControlRow } from '../../src/control/schema/core.ts';
import type { ManagedPeer } from '../../src/types.ts';

/** An invented fleet: two machines, the projects of nobody. */
export const HERE = 'desk';
export const THERE = 'server';
export const NOW = Date.now();
export const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

export interface Invented {
  name: string;
  machine?: string;
  agent: ManagedPeer['agent'];
  project?: string;
  dir: string;
  profile?: string;
  account?: string;
  model: [id: string, name: string];
  state:
    | 'working'
    | 'idle'
    | 'waiting-approval'
    | 'waiting-input'
    | 'prompt'
    | 'stopped'
    | 'blocked';
  sleeping?: boolean;
  archived?: boolean;
  pinned?: boolean;
  role?: string;
  context?: number | 'empty' | 'compacted';
  ask?: string;
  trouble?: string;
  terminal?: boolean;
  effort?: string;
  letters?: number;
  minutes?: number;
  stale?: string[];
  ongoing?: ControlRow['ongoing'];
}

/** A run that says nothing about its steps. */
const NO_STEPS = {
  project: 'storefront',
  place: null,
  finishedAt: null,
  step: null,
  completedSteps: null,
  totalSteps: null,
  percent: null,
  steps: null,
  expectedAt: null,
  workId: null,
};
/** A plan walked up to a step, each step before it as long as told, in minutes. */
const plan = (names: string, current: string, minutes = 0.4) => {
  const all = names.split(' ');
  const place = all.indexOf(current);
  return all.map((name, at) => ({
    name,
    state:
      at < place
        ? ('passed' as const)
        : at > place
          ? ('pending' as const)
          : ('running' as const),
    startedAt: at > place ? null : ago((place - at + 1) * minutes),
    finishedAt: at < place ? ago((place - at) * minutes) : null,
  }));
};
const OPUS: [string, string] = ['claude-opus-5-6', 'Opus 5.6'];
const SONNET: [string, string] = ['claude-sonnet-5-5', 'Sonnet 5.5'];
const GPT: [string, string] = ['gpt-6.1', 'GPT-6.1'];
const GEMINI: [string, string] = ['gemini-4-pro', 'Gemini 4 Pro'];

export const INVENTED: readonly Invented[] = [
  {
    name: 'checkout-flow',
    agent: 'claude',
    project: 'storefront',
    dir: '/Users/user/code/storefront',
    model: OPUS,
    account: 'work@example.com',
    state: 'working',
    context: 42,
    pinned: true,
    role: 'payments',
    letters: 14,
    minutes: 312,
  },
  {
    name: 'catalog-search',
    agent: 'codex',
    project: 'storefront',
    dir: '/Users/user/code/storefront',
    model: GPT,
    account: 'work@example.com',
    state: 'waiting-approval',
    context: 61,
    ask: 'Allow this command?',
    letters: 3,
    minutes: 96,
  },
  {
    name: 'storefront-docs',
    agent: 'claude',
    project: 'storefront',
    dir: '/Users/user/code/storefront/docs',
    model: SONNET,
    account: 'personal@example.com',
    profile: 'personal',
    state: 'idle',
    sleeping: true,
    context: 18,
  },
  {
    name: 'atlas-tiles',
    agent: 'claude',
    project: 'atlas',
    dir: '/Users/user/code/atlas',
    model: OPUS,
    terminal: true,
    account: 'studio@example.com',
    profile: 'personal',
    state: 'prompt',
    context: 73,
    ask: 'Do you trust the files in this folder?',
    minutes: 41,
    stale: ['model'],
  },
  {
    name: 'atlas-routes',
    agent: 'antigravity',
    account: 'maps@example.com',
    project: 'atlas',
    dir: '/Users/user/code/atlas',
    model: GEMINI,
    state: 'idle',
    context: 9,
    minutes: 1500,
  },
  {
    name: 'atlas-import',
    agent: 'opencode',
    project: 'atlas',
    dir: '/Users/user/code/atlas/import',
    model: ['deepseek/deepseek-v4', 'DeepSeek V4'],
    state: 'blocked',
    trouble: 'The provider refused the key: 401',
    context: 27,
  },
  {
    name: 'notes-sync',
    agent: 'claude',
    project: 'notes',
    dir: '/Users/user/code/notes',
    model: SONNET,
    account: 'work@example.com',
    state: 'stopped',
    context: 'compacted',
  },
  {
    name: 'scratch',
    agent: 'codex',
    dir: '/Users/user/tmp/scratch',
    model: GPT,
    terminal: true,
    account: 'work@example.com',
    state: 'idle',
    context: 33,
    minutes: 12,
  },
  {
    name: 'checkout-tests',
    agent: 'claude',
    project: 'storefront',
    dir: '/Users/user/code/storefront',
    model: OPUS,
    account: 'work@example.com',
    state: 'idle',
    context: 37,
    minutes: 6,
    ongoing: {
      releases: [
        {
          id: 'release-1',
          label: 'storefront 2.4.0',
          kind: 'release',
          project: 'storefront',
          state: 'running',
          place: null,
          startedAt: ago(28),
          finishedAt: null,
          step: 'exact-sha-ci',
          completedSteps: 2,
          totalSteps: 10,
          percent: null,
          steps: plan(
            'candidate release-check exact-sha-ci commit tag push github-release npm verify status',
            'exact-sha-ci',
            9,
            // The journal of a release keeps the time of the stage it is at, and of no other.
          ).map((step) =>
            step.state === 'passed'
              ? { ...step, startedAt: null, finishedAt: null }
              : step,
          ),
          expectedAt: null,
          workId: null,
        },
      ],
      runs: [
        {
          id: 'run-1',
          label: 'storefront-gate',
          kind: 'gate',
          project: 'storefront',
          state: 'running',
          place: null,
          startedAt: ago(5),
          finishedAt: null,
          step: 'test',
          completedSteps: 11,
          totalSteps: 15,
          percent: 78,
          steps: plan(
            'install format lint types layers contracts build client docs size leaks test pack smoke report',
            'test',
          ),
          expectedAt: ago(-1.4),
          workId: 'task-1',
        },
        {
          ...NO_STEPS,
          id: 'run-2',
          label: 'storefront-acceptance',
          kind: 'acceptance',
          state: 'waiting',
          place: 2,
          startedAt: ago(1.2),
        },
        {
          ...NO_STEPS,
          id: 'run-3',
          label: 'quality-check',
          kind: 'quality',
          state: 'failed',
          startedAt: ago(4),
          finishedAt: ago(3),
          step: 'lint',
          completedSteps: 3,
          totalSteps: 5,
        },
      ],
      background: [
        {
          id: 'task-1',
          kind: 'command',
          title: 'Run the whole gate on the final tree',
          command: 'bun run check > gate.log 2>&1',
          startedAt: ago(5.1),
        },
        {
          id: 'task-2',
          kind: 'watch',
          title: 'Gate stages',
          command: 'tail -f gate.log',
          startedAt: ago(5),
        },
      ],
    },
  },
  {
    name: 'notes-2025',
    agent: 'claude',
    project: 'notes',
    dir: '/Users/user/code/notes',
    model: SONNET,
    state: 'stopped',
    archived: true,
    context: 88,
  },
  {
    name: 'nightly-reports',
    machine: THERE,
    agent: 'claude',
    project: 'reports',
    dir: '/home/user/reports',
    model: OPUS,
    account: 'personal@example.com',
    state: 'working',
    context: 55,
    letters: 120,
    minutes: 8200,
    role: 'reports',
  },
  {
    name: 'log-triage',
    machine: THERE,
    agent: 'codex',
    project: 'reports',
    dir: '/home/user/reports',
    model: GPT,
    account: 'work@example.com',
    state: 'idle',
    sleeping: true,
    context: 21,
  },
];

export const digest = (text: string) =>
  new Bun.CryptoHasher('sha256').update(text).digest('hex');
/** The same words always give the same identifier. */
export const uuid = (name: string) => {
  const hex = digest(name);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const peerOf = (session: Invented): ManagedPeer => ({
  kind: 'managed',
  source: 'stitchmux',
  machine: session.machine ?? HERE,
  agent: session.agent,
  session: session.name,
  threadId: uuid(session.name),
});
export const isRunning = (session: Invented) =>
  !session.sleeping &&
  !session.archived &&
  session.state !== 'stopped' &&
  session.state !== 'blocked';

export const capabilities = (
  runtime: ManagedPeer['agent'],
): NonNullable<ControlRow['driverCapabilities']> => ({
  runtime,
  structured: true,
  creation: { noInference: true, inference: 'deferred', reason: 'delegated-input-only' },
  sleep: true,
  modelCatalog: true,
  modelSelection: true,
  approval: true,
  input: true,
  nativeStream: true,
  interrupt: true,
  resume: true,
  imageInput: true,
  selectionDefaults: true,
  turnOptions: true,
  turnSteering: true,
  history: true,
  fork: true,
  compaction: true,
  rollback: true,
  applicationPolicy: false,
  commandCatalog: true,
  permissionModes: true,
  fileCheckpoints: true,
  mcpControl: true,
});

/** A session in a terminal, as far as this file is concerned: its model can be changed and its turn stopped. */
const terminalCapabilities: NonNullable<ControlRow['driverCapabilities']> = {
  ...capabilities('claude'),
  structured: false,
  modelCatalog: false,
  modelSelection: false,
  terminalModel: true,
  terminalInterrupt: true,
  approval: false,
  input: false,
  nativeStream: false,
  interrupt: false,
  imageInput: false,
  selectionDefaults: false,
  turnOptions: false,
  turnSteering: false,
  history: false,
  fork: false,
  compaction: false,
  rollback: false,
  permissionModes: false,
  fileCheckpoints: false,
  mcpControl: false,
};

export const windows = (short: number, long: number) => [
  {
    key: 'five_hour',
    label: null,
    percent: short,
    windowMinutes: null,
    resetsAt: ago(-140),
    scope: null,
  },
  {
    key: 'seven_day',
    label: null,
    percent: long,
    windowMinutes: null,
    resetsAt: ago(-3 * 1440),
    scope: null,
  },
  {
    key: 'seven_day_opus',
    label: 'Opus',
    percent: Math.max(0, long - 20),
    windowMinutes: 10_080,
    resetsAt: ago(-3 * 1440),
    scope: 'Opus',
  },
];

export function controlRow(session: Invented): ControlRow {
  const native = !session.terminal;
  const provider =
    session.agent === 'codex'
      ? 'openai'
      : session.agent === 'antigravity'
        ? 'google'
        : 'anthropic';
  const model = { provider, model: session.model[0] };
  const selection: ControlRow['selection'] =
    session.agent === 'claude'
      ? { revision: 3, options: { runtime: 'claude', model, effort: 'high' } }
      : session.agent === 'codex'
        ? {
            revision: 1,
            options: { runtime: 'codex', model, mode: 'default', effort: 'medium' },
          }
        : session.agent === 'opencode'
          ? {
              revision: 2,
              options: {
                runtime: 'opencode',
                model: { provider: 'deepseek', model: 'deepseek-v4' },
                agent: 'build',
                variant: 'high',
              },
            }
          : null;
  return {
    identity: peerOf(session),
    registrationGeneration: uuid(`registration ${session.name}`),
    runtime: native ? (session.agent === 'codex' ? 'app-server' : 'native') : 'cli',
    pinned: session.pinned === true,
    memoryBytes: isRunning(session)
      ? 180_000_000 + session.name.length * 21_000_000
      : null,
    ...(native
      ? { driverCapabilities: capabilities(session.agent) }
      : session.agent === 'claude'
        ? { driverCapabilities: terminalCapabilities }
        : {}),
    state: session.sleeping ? 'stopped' : session.state,
    availability: 'live',
    reason: session.trouble ?? null,
    observedAt: ago(0),
    expiresAt: ago(-60),
    turn: isRunning(session)
      ? {
          id: `turn-${session.name}`,
          status: ['idle', 'stopped'].includes(session.state)
            ? 'completed'
            : 'inProgress',
          startedAt: ago(4),
        }
      : session.trouble
        ? {
            id: 'turn-failed',
            status: 'failed',
            startedAt: ago(90),
            error: { code: 'auth_required', message: session.trouble },
          }
        : null,
    model: session.model[0],
    ...(isRunning(session)
      ? { ongoing: session.ongoing ?? { background: [], runs: [], releases: [] } }
      : {}),
    selection: native ? selection : null,
    nativeSelection: null,
    ...(session.name === 'atlas-routes'
      ? {
          deliveryHold: {
            messageId: null,
            kind: 'rate-limited' as const,
            reason: 'The plan window is used up',
            since: ago(20),
          },
          usageLimit: { reason: 'The 5-hour window is used up', resetsAt: ago(-65) },
          startupPhase: 'ready' as const,
          stopState: 'unresponsive' as const,
        }
      : {}),
    ...(session.name === 'checkout-flow'
      ? {
          deliveryHold: {
            messageId: uuid('pending'),
            kind: 'working' as const,
            reason: 'the recipient is working right now',
            since: ago(2),
          },
        }
      : {}),
    capabilities: { message: true, start: true, interrupt: native, wait: true },
  };
}
