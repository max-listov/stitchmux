import { describe, expect, test } from 'bun:test';
import { managedSessionKey } from '../src/external/keys.ts';
import { unknownTurnState } from '../src/external/turnSchema.ts';
import type { ListRow } from '../src/inventory/rows.ts';
import { sessionDetails } from '../src/tui/dashboard/details.ts';
import { buildItems, externalSelectionKey, externalToRow } from '../src/tui/fleet.ts';
import { fmtAge } from '../src/tui/format.ts';
import { lineText } from '../src/tui/segments.ts';
import type { ExternalSession } from '../src/types.ts';

const MIN = 60_000;

function row(
  name: string,
  lastActivityMs: number | null,
  createdAt: string | null = null,
): ListRow {
  return {
    session: {
      name,
      dir: `/tmp/${name}`,
      uuid: `00000000-0000-4000-8000-${name.padStart(12, '0')}`,
      flags: [],
      archived: false,
      resumeText: 'continue',
      agent: 'claude',
      chatEnabled: false,
      promptModules: [],
    },
    running: true,
    sleeping: false,
    lifecycleError: null,
    stale: [],
    staleUnknown: null,
    turnStartedAt: null,
    ongoing: null,
    account: null,
    planLimits: null,
    profileView: null,
    profileName: null,
    costUsd: null,
    atPrompt: null,
    waitingFor: null,
    state: 'idle',
    model: null,
    modelId: null,
    effort: null,
    contextLabel: '-',
    context: {
      text: null,
      usedTokens: null,
      limitTokens: null,
      percent: null,
      rawLimitTokens: null,
      window: null,
    },
    uptimeText: '1h',
    uptimeSeconds: 3600,
    createdAt,
    tmux: null,
    lastMessage: null,
    letters: { total: 0, lastAt: null },
    lastActivityMs,
  };
}

function ext(
  dir: string,
  lastActivityMs: number | null,
  provider: 'claude' | 'codex' = 'codex',
): ExternalSession {
  const suffix = String(
    [...dir].reduce((sum, ch) => sum + (ch.codePointAt(0) ?? 0), 0),
  ).padStart(12, '0');
  return {
    key: `external:${provider}:host-A#11111111-0000-4000-8000-${suffix}`,
    plane: 'external',
    provider,
    host: 'host-A',
    threadId: `11111111-0000-4000-8000-${suffix}`,
    dir: `/tmp/${dir}`,
    path: `/tmp/${dir}.jsonl`,
    origin: provider === 'codex' ? 'vscode' : 'cli',
    storage: 'stored',
    writerEvidence: 'observed',
    turnState: unknownTurnState('codex-app-server'),
    writerRuntime: {
      kind: 'desktop',
      pid: 42,
      startTime: null,
      processGroup: null,
      reason: 'desktop owns the writer',
    },
    capabilities: {
      inspect: true,
      attemptAdopt: false,
      fork: false,
      terminateAndAdopt: false,
      releaseAtSource: true,
      reasons: ['release at source first'],
    },
    lastActivityMs,
    lastModel: null,
    usedTokens: null,
    lastMessage: null,
  };
}

describe('buildItems', () => {
  test('activityText is precomputed for managed and external', () => {
    const now = Date.now();
    const items = buildItems(
      [row('m', now - 5 * MIN), row('silent', null)],
      [ext('e', now)],
      'host-A',
    );
    const byName = new Map(items.map((it) => [it.row.session.name, it]));
    expect(byName.get('m')?.activityText).toBe('5m ago');
    expect(byName.get('silent')?.activityText).toBeNull();
    expect(byName.get('e·111111')?.activityText).toBe('now');
  });
});

describe('fleet route identity and external evidence', () => {
  test('external selection survives metadata churn but not route identity changes', () => {
    const original = ext('worktree', Date.now());
    const metadataChanged: ExternalSession = {
      ...original,
      dir: '/tmp/renamed',
      origin: 'app-server',
      lastActivityMs: null,
    };
    expect(externalSelectionKey(metadataChanged)).toBe(externalSelectionKey(original));
    expect(externalSelectionKey({ ...original, host: 'host-B' })).not.toBe(
      externalSelectionKey(original),
    );
    expect(externalSelectionKey({ ...original, provider: 'claude' })).not.toBe(
      externalSelectionKey(original),
    );
  });

  test('managed identity is host, provider and name, not the conversation', () => {
    const session = row('agent-A', Date.now()).session;
    const codexSession: typeof session = { ...session, agent: 'codex' };
    const key = managedSessionKey(codexSession, 'host-A');
    expect(
      managedSessionKey({ ...codexSession, uuid: crypto.randomUUID() }, 'host-A'),
    ).toBe(key);
    expect(key).not.toBe(managedSessionKey(codexSession, 'host-B'));
    expect(key).not.toBe(managedSessionKey(session, 'host-A'));
    expect(key).not.toBe(
      managedSessionKey({ ...codexSession, name: 'agent-B' }, 'host-A'),
    );
  });

  test('external row and card evidence preserve provider, full UUID, origin and capability reason', () => {
    const item = ext('worktree', Date.now());
    const row = externalToRow(item);
    expect(row.session.agent).toBe('codex');
    expect(row.session.uuid).toBe(item.threadId);
    expect(row.running).toBe(true);
    const shown = buildItems([], [item], 'host-A')[0];
    if (shown === undefined) throw new Error('the thread is not listed');
    const lines = sessionDetails(shown, 200, Date.now()).map(lineText);
    expect(lines.join('\n')).toContain(item.threadId);
    expect(lines.join('\n')).toContain('codex@host-A');
    expect(lines.join('\n')).toContain('origin   vscode');
    expect(lines.join('\n')).toContain('release at source first');
  });

  test('writer not observed is not presented as a running external writer', () => {
    const item = ext('worktree', Date.now());
    expect(
      externalToRow({ ...item, writerEvidence: 'none-observed', writerRuntime: null })
        .running,
    ).toBe(false);
  });
});

describe('fmtAge', () => {
  test('tiers: now / minutes / hours / days', () => {
    const now = Date.now();
    expect(fmtAge(now - 10_000)).toBe('now');
    expect(fmtAge(now - 5 * MIN)).toBe('5m ago');
    expect(fmtAge(now - 3 * 3600_000)).toBe('3h ago');
    expect(fmtAge(now - 2 * 86400_000)).toBe('2d ago');
  });
});
