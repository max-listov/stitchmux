import { NO_LETTERS } from '../../src/chat/letters.ts';
import type { ListRow } from '../../src/inventory/rows.ts';
import type { ProfileView } from '../../src/quota/view.ts';
import { buildItems, type FleetItem } from '../../src/tui/fleet.ts';
import type { ExternalSession, Session } from '../../src/types.ts';
import { makeSession } from '../helpers.ts';
import { standIn } from './present.ts';

/** A row of the inventory; awake and idle unless told otherwise. */
export function listRow(
  session: Partial<Session> & { name: string },
  over: Partial<ListRow> = {},
): ListRow {
  return {
    session: makeSession(session),
    running: true,
    sleeping: false,
    state: 'idle',
    lifecycleError: null,
    model: 'Opus 5.6',
    modelId: 'claude-opus-5-6',
    effort: null,
    account: null,
    planLimits: null,
    profileView: null,
    profileName: null,
    costUsd: null,
    contextLabel: '120k/1.0M 12%',
    context: {
      text: '120k/1.0M 12%',
      usedTokens: 120_000,
      limitTokens: 1_000_000,
      percent: 12,
      rawLimitTokens: 1_000_000,
      window: null,
    },
    uptimeText: '3h20m',
    uptimeSeconds: 12_000,
    createdAt: null,
    tmux: null,
    lastMessage: null,
    letters: NO_LETTERS,
    lastActivityMs: null,
    stale: [],
    staleUnknown: null,
    turnStartedAt: null,
    ongoing: null,
    atPrompt: null,
    waitingFor: null,
    ...over,
  };
}

export const ASLEEP: Partial<ListRow> = {
  running: false,
  sleeping: true,
  state: 'stopped',
};

export function profileView(home: string | null, label: string): ProfileView {
  return {
    key: `claude:${home ?? 'default'}`,
    provider: 'claude',
    account: standIn<NonNullable<ProfileView['account']>>({ label }),
    limits: null,
    error: null,
    attemptedAt: null,
    home,
    name: home === null ? 'default' : (home.split('-').at(-1) ?? home),
    label: null,
    subscribedAt: null,
    paidUntil: null,
    sessions: [],
    identityChanged: false,
    loginExpiresAt: null,
    signedOutAt: null,
  };
}

/** Two projects, two profiles, two harnesses and every state a list has to tell apart. */
export function sampleRows(): ListRow[] {
  const second = {
    profileView: profileView('/Users/user/.claude-2', 'second@example.com'),
  };
  const first = { profileView: profileView(null, 'first@example.com') };
  return [
    listRow({ name: 'site-b', dir: '/w/site' }, { ...ASLEEP, ...second }),
    listRow({ name: 'site-a', dir: '/w/site' }, { state: 'working', ...first }),
    listRow({ name: 'docs-a', dir: '/w/docs' }, { ...ASLEEP, ...first }),
    listRow({ name: 'docs-b', dir: '/w/docs' }, second),
    listRow(
      { name: 'docs-codex', dir: '/w/docs', agent: 'codex' },
      { atPrompt: 'trust this folder' },
    ),
    listRow({ name: 'loose', dir: '/w/loose' }, { running: false, state: 'stopped' }),
    listRow(
      { name: 'docs-old', dir: '/w/docs', archived: true },
      { running: false, state: 'stopped' },
    ),
  ];
}

const PROJECTS = new Map<string, string | null>([
  ['/w/site', 'site'],
  ['/w/docs', 'docs'],
  ['/w/loose', null],
]);

export const sampleItems = (
  rows: readonly ListRow[] = sampleRows(),
  external: readonly ExternalSession[] = [],
): FleetItem[] => buildItems(rows, external, 'host-a', PROJECTS);
