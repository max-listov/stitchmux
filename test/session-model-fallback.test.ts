import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { histFile } from '../src/agent/claude/resume.ts';
import { extractMetrics } from '../src/commands/statusLine.ts';
import { UNSEEN } from '../src/events/observe.ts';
import { ListItemSchema } from '../src/inventory/listSchema.ts';
import { collectRows, toListItem } from '../src/inventory/rows.ts';
import { projectMonitoringRow } from '../src/monitoring/project.ts';
import { MonitoringPublisher } from '../src/monitoring/publish.ts';
import { readMonitoringStatus } from '../src/monitoring/read.ts';
import {
  MonitoringRowReadSchema,
  MonitoringRowSchema,
} from '../src/monitoring/schema.ts';
import {
  metricsPath,
  readMetricsFile,
  writeMetricsFile,
} from '../src/session/metricsFile.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { clearStatus } from '../src/session/status.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { makeMachine, makeSession } from './helpers.ts';

const tempDirs: string[] = [];
const sessionNames: string[] = [];

afterEach(() => {
  for (const name of sessionNames.splice(0)) clearStatus(name);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): { m: MachineConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-model-fallback-'));
  tempDirs.push(dir);
  const m = makeMachine({
    stateDir: dir,
    projectsDir: join(dir, 'projects'),
    codexSessionsDir: join(dir, 'codex-sessions'),
    rcPrefix: 'host-a',
  });
  return { m, dir };
}

function trackSession(overrides: Partial<Session> & { dir: string }): Session {
  const name = overrides.name ?? `agent-${crypto.randomUUID().slice(0, 8)}`;
  sessionNames.push(name);
  return makeSession({
    name,
    uuid: overrides.uuid ?? crypto.randomUUID(),
    ...overrides,
  });
}

async function listRowFor(
  m: MachineConfig,
  s: Session,
  startedAtSec: number | undefined,
  pane = '❯\n? for shortcuts',
) {
  await writeSessionsUnlocked(m, [s]);
  const [row] = await collectRows(m, {
    only: s.name,
    observation: {
      created: startedAtSec === undefined ? new Map() : new Map([[s.name, startedAtSec]]),
      agentPanes: new Map(),
      panes: startedAtSec === undefined ? new Map() : new Map([[s.name, pane]]),
    },
  });
  if (row === undefined) throw new Error(`missing row for ${s.name}`);
  return { row, item: ListItemSchema.parse(toListItem(m, row)) };
}

async function publishedMonitoringRowFor(
  m: MachineConfig,
  s: Session,
  startedAtSec: number | undefined,
  pane: string | null = '❯\n? for shortcuts',
) {
  const publisher = new MonitoringPublisher();
  publisher.begin(m);
  const direct = projectMonitoringRow(m, s, startedAtSec, pane, UNSEEN);
  publisher.sample(m, s, startedAtSec, pane, UNSEEN);
  await publisher.publish(m);
  const read = readMonitoringStatus(m);
  expect(read.status).toBe('live');
  const fromSnapshot = read.snapshot?.sessions.find((row) => row.name === s.name);
  if (fromSnapshot === undefined) throw new Error(`missing monitoring row for ${s.name}`);
  return { direct, fromSnapshot };
}

describe('session model fallback from status-line metrics and typed modelReason', () => {
  test('positive: running Claude TUI session with 0 assistant turns falls back to fresh status-line metrics (including multi-day idle at SessionStart)', async () => {
    const { m, dir } = fixture();
    const fiveDaysAgoSec = Math.floor((Date.now() - 5 * 86_400_000) / 1000);
    const cases = [
      { id: 'claude-opus-5-5', display: 'Opus 5.5' },
      { id: 'claude-fable-5-2', display: 'Fable 5.2' },
    ] as const;

    for (const tc of cases) {
      const s = trackSession({ dir, agent: 'claude' });
      // JSONL exists at SessionStart with bookkeeping only — 0 assistant turns.
      const history = histFile(s.dir, s.uuid, m.projectsDir);
      mkdirSync(dirname(history), { recursive: true });
      writeFileSync(history, `${JSON.stringify({ type: 'bridge-session' })}\n`);

      // Status-line wrote metrics 2 seconds after SessionStart (5 days ago — still valid for this life).
      const metrics = extractMetrics(
        JSON.stringify({
          model: { id: tc.id, display_name: tc.display },
          context_window: { current_usage: null, context_window_size: 1_000_000 },
        }),
        fiveDaysAgoSec * 1000 + 2_000,
      );
      expect(metrics).not.toBeNull();
      if (metrics === null) throw new Error('expected metrics');
      await writeMetricsFile(s.name, metrics);

      const { row, item } = await listRowFor(m, s, fiveDaysAgoSec);
      expect(row.modelId).toBe(tc.id);
      expect(row.model).toBe(tc.display);
      expect(row.modelReason).toBeNull();
      expect(item.modelId).toBe(tc.id);
      expect(item.model).toBe(tc.display);
      expect(item.modelReason).toBeNull();

      const { direct, fromSnapshot } = await publishedMonitoringRowFor(
        m,
        s,
        fiveDaysAgoSec,
      );
      expect(direct.model).toBe(tc.id);
      expect(direct.modelReason).toBeNull();
      expect(fromSnapshot.model).toBe(tc.id);
      expect(fromSnapshot.modelReason).toBeNull();
    }
  });

  test('precedence: transcript assistant turn remains authoritative over status-line metrics', async () => {
    const { m, dir } = fixture();
    const startedSec = Math.floor(Date.now() / 1000) - 30;
    const s = trackSession({ dir, agent: 'claude' });
    const history = histFile(s.dir, s.uuid, m.projectsDir);
    mkdirSync(dirname(history), { recursive: true });
    writeFileSync(
      history,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'hello' }],
        },
      })}\n`,
    );
    await writeMetricsFile(s.name, {
      ts: startedSec * 1000 + 1_000,
      usedTokens: 100_000,
      contextSizeTokens: 1_000_000,
      model: 'Fable 5.2',
      modelId: 'claude-fable-5-2',
      costUsd: null,
      renders: 1,
      rendersSince: startedSec * 1000 + 1_000,
      rateLimits: null,
    });

    const { item } = await listRowFor(m, s, startedSec);
    expect(item.modelId).toBe('claude-opus-5-5');
    expect(item.model).toBe('Opus 5.5');
    expect(item.modelReason).toBeNull();

    const { fromSnapshot } = await publishedMonitoringRowFor(m, s, startedSec);
    expect(fromSnapshot.model).toBe('claude-opus-5-5');
    expect(fromSnapshot.modelReason).toBeNull();
  });

  test('a model and effort chosen between turns are known before the next answer', async () => {
    const { m, dir } = fixture();
    const answeredMs = Date.now() - 20_000;
    const startedSec = Math.floor(answeredMs / 1000) - 30;
    const s = trackSession({ dir, agent: 'claude' });
    const history = histFile(s.dir, s.uuid, m.projectsDir);
    mkdirSync(dirname(history), { recursive: true });
    writeFileSync(
      history,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(answeredMs).toISOString(),
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'hello' }],
        },
      })}\n`,
    );
    const drawn = extractMetrics(
      JSON.stringify({
        model: { id: 'claude-haiku-5-5', display_name: 'Haiku 5.5' },
        effort: { level: 'low' },
      }),
      answeredMs + 5_000,
    );
    if (drawn === null) throw new Error('expected metrics');
    await writeMetricsFile(s.name, drawn);

    const { item } = await listRowFor(m, s, startedSec);
    expect(item).toMatchObject({
      modelId: 'claude-haiku-5-5',
      model: 'Haiku 5.5',
      effort: 'low',
    });
    const { fromSnapshot } = await publishedMonitoringRowFor(m, s, startedSec);
    expect(fromSnapshot.model).toBe('claude-haiku-5-5');

    // Drawn by the process before this one: it says nothing of the session that runs now.
    const { item: restarted } = await listRowFor(m, s, Math.floor(Date.now() / 1000) - 5);
    expect(restarted.modelId).toBe('claude-opus-5-5');
    expect(restarted).not.toHaveProperty('effort');
  });

  test('regression: legacy .metrics.json without modelId still populates model (Opus 5.5, Fable 5.2, and raw id) with modelReason null', async () => {
    const { m, dir } = fixture();
    const startedSec = Math.floor(Date.now() / 1000) - 10;
    const legacyCases = [
      { rawModel: 'Opus 5.5', expectedList: 'Opus 5.5', expectedMon: 'Opus 5.5' },
      { rawModel: 'Fable 5.2', expectedList: 'Fable 5.2', expectedMon: 'Fable 5.2' },
      {
        rawModel: 'claude-fable-5-2',
        expectedList: 'Fable 5.2',
        expectedMon: 'claude-fable-5-2',
      },
    ] as const;

    for (const tc of legacyCases) {
      const s = trackSession({ dir, agent: 'claude' });
      const file = metricsPath(s.name);
      mkdirSync(dirname(file), { recursive: true });
      // Explicitly omit `modelId` to simulate an on-disk file written by an older release.
      writeFileSync(
        file,
        JSON.stringify({
          ts: startedSec * 1000 + 500,
          usedTokens: null,
          contextSizeTokens: 1_000_000,
          model: tc.rawModel,
          costUsd: null,
          renders: 1,
          rendersSince: startedSec * 1000 + 500,
          rateLimits: null,
        }),
      );
      expect(readMetricsFile(s.name)).toMatchObject({
        model: tc.rawModel,
        modelId: null,
      });

      const { item } = await listRowFor(m, s, startedSec);
      expect(item.modelId).toBeNull();
      expect(item.model).toBe(tc.expectedList);
      expect(item.modelReason).toBeNull();

      const { fromSnapshot } = await publishedMonitoringRowFor(m, s, startedSec);
      expect(fromSnapshot.model).toBe(tc.expectedMon);
      expect(fromSnapshot.modelReason).toBeNull();
    }
  });

  test('negative: stopped session reports model null and modelReason stopped (even if stale metrics exist on disk)', async () => {
    const { m, dir } = fixture();
    const s = trackSession({ dir, agent: 'claude' });
    await writeMetricsFile(s.name, {
      ts: Date.now(),
      usedTokens: 50_000,
      contextSizeTokens: 1_000_000,
      model: 'Opus 5.5',
      modelId: 'claude-opus-5-5',
      costUsd: null,
      renders: 1,
      rendersSince: Date.now(),
      rateLimits: null,
    });

    const { item } = await listRowFor(m, s, undefined);
    expect(item.running).toBe(false);
    expect(item.state).toBe('stopped');
    expect(item.model).toBeNull();
    expect(item.modelId).toBeNull();
    expect(item.modelReason).toBe('stopped');

    const { fromSnapshot } = await publishedMonitoringRowFor(m, s, undefined, null);
    expect(fromSnapshot.state).toBe('stopped');
    expect(fromSnapshot.model).toBeNull();
    expect(fromSnapshot.modelReason).toBe('stopped');
  });

  test('negative: blocked session reports model null and modelReason blocked', async () => {
    const { m, dir } = fixture();
    const s = trackSession({ dir, agent: 'claude' });
    mkdirSync(join(m.stateDir, 'lifecycle-blocks'), { recursive: true });
    writeFileSync(
      join(m.stateDir, 'lifecycle-blocks', `${s.name}.json`),
      JSON.stringify({
        name: s.name,
        agent: s.agent,
        uuid: s.uuid,
        error: 'missing conversation transcript',
        at: new Date().toISOString(),
      }),
    );

    const { item } = await listRowFor(m, s, undefined);
    expect(item.state).toBe('blocked');
    expect(item.model).toBeNull();
    expect(item.modelId).toBeNull();
    expect(item.modelReason).toBe('blocked');

    const { fromSnapshot } = await publishedMonitoringRowFor(m, s, undefined, null);
    expect(fromSnapshot.state).toBe('blocked');
    expect(fromSnapshot.model).toBeNull();
    expect(fromSnapshot.modelReason).toBe('blocked');
  });

  test('negative: running Claude TUI with 0 assistant turns and missing or pre-restart stale metrics reports metrics-unavailable', async () => {
    const { m, dir } = fixture();
    const startedSec = Math.floor(Date.now() / 1000);

    // 1) Missing metrics file.
    const missing = trackSession({ dir, agent: 'claude' });
    const missingList = await listRowFor(m, missing, startedSec);
    expect(missingList.item.model).toBeNull();
    expect(missingList.item.modelId).toBeNull();
    expect(missingList.item.modelReason).toBe('metrics-unavailable');

    const missingMon = await publishedMonitoringRowFor(m, missing, startedSec);
    expect(missingMon.fromSnapshot.model).toBeNull();
    expect(missingMon.fromSnapshot.modelReason).toBe('metrics-unavailable');

    // 2) Stale metrics file written before the current session life started (e.g. leftover across crash/restart).
    const stale = trackSession({ dir, agent: 'claude' });
    await writeMetricsFile(stale.name, {
      ts: (startedSec - 60) * 1000,
      usedTokens: 100_000,
      contextSizeTokens: 1_000_000,
      model: 'Opus 5.5',
      modelId: 'claude-opus-5-5',
      costUsd: null,
      renders: 1,
      rendersSince: (startedSec - 60) * 1000,
      rateLimits: null,
    });
    const staleList = await listRowFor(m, stale, startedSec);
    expect(staleList.item.model).toBeNull();
    expect(staleList.item.modelId).toBeNull();
    expect(staleList.item.modelReason).toBe('metrics-unavailable');

    const staleMon = await publishedMonitoringRowFor(m, stale, startedSec);
    expect(staleMon.fromSnapshot.model).toBeNull();
    expect(staleMon.fromSnapshot.modelReason).toBe('metrics-unavailable');
  });

  test('negative: distinct no-assistant-turn reason when metrics are fresh without model or for non-status-line providers', async () => {
    const { m, dir } = fixture();
    const startedSec = Math.floor(Date.now() / 1000) - 5;

    // 1) Running Claude TUI with fresh status-line metrics carrying no model fields.
    const claudeEmptyMetrics = trackSession({ dir, agent: 'claude' });
    await writeMetricsFile(claudeEmptyMetrics.name, {
      ts: startedSec * 1000 + 1_000,
      usedTokens: null,
      contextSizeTokens: 1_000_000,
      model: null,
      modelId: null,
      costUsd: null,
      renders: 1,
      rendersSince: startedSec * 1000 + 1_000,
      rateLimits: null,
    });
    const claudeList = await listRowFor(m, claudeEmptyMetrics, startedSec);
    expect(claudeList.item.model).toBeNull();
    expect(claudeList.item.modelReason).toBe('no-assistant-turn');
    const claudeMon = await publishedMonitoringRowFor(m, claudeEmptyMetrics, startedSec);
    expect(claudeMon.fromSnapshot.model).toBeNull();
    expect(claudeMon.fromSnapshot.modelReason).toBe('no-assistant-turn');

    // 2) Running Codex TUI session with 0 turns yet (does not use Claude status-line metrics).
    const codexFresh = trackSession({ dir, agent: 'codex' });
    const codexList = await listRowFor(m, codexFresh, startedSec, '› ');
    expect(codexList.item.model).toBeNull();
    expect(codexList.item.modelReason).toBe('no-assistant-turn');
    const codexMon = await publishedMonitoringRowFor(m, codexFresh, startedSec, '› ');
    expect(codexMon.fromSnapshot.model).toBeNull();
    expect(codexMon.fromSnapshot.modelReason).toBe('no-assistant-turn');
  });

  test('schema compatibility: MonitoringRowSchema requires modelReason while MonitoringRowReadSchema and ListItemSchema accept legacy rows without it', () => {
    const { m, dir } = fixture();
    const s = trackSession({ dir, agent: 'claude' });
    const row = projectMonitoringRow(m, s, undefined, null, UNSEEN);
    expect(MonitoringRowSchema.parse(row).modelReason).toBe('stopped');

    const { modelReason: _omitted, ...legacyRow } = row;
    expect(MonitoringRowSchema.safeParse(legacyRow).success).toBe(false);
    expect(MonitoringRowReadSchema.parse(legacyRow).modelReason).toBeUndefined();
  });
});

/** Claude's own status line counts its percentage of the window it compacts at, not of this one. */
const NARROW_PANE = '  Opus 5.6 · 470.0k/1.0M 47%  sess\n❯\n? for shortcuts';

test('context is the tokens of the last response of the whole window, not the percentage on screen', async () => {
  const { m, dir } = fixture();
  const s = trackSession({ dir, agent: 'claude' });
  const started = Math.floor(Date.now() / 1000) - 60;
  const history = histFile(s.dir, s.uuid, m.projectsDir);
  mkdirSync(dirname(history), { recursive: true });
  const usage = {
    input_tokens: 2,
    cache_creation_input_tokens: 48_279,
    cache_read_input_tokens: 139_719,
  };
  writeFileSync(
    history,
    `${JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', model: 'claude-opus-5-6', content: [], usage },
    })}\n`,
  );
  // Before the status line has reported: tokens of the transcript, the limit on the screen.
  const measured = { usedTokens: 188_000, limitTokens: 1_000_000, percent: 19 };
  expect((await listRowFor(m, s, started, NARROW_PANE)).item.context).toMatchObject(
    measured,
  );
  const { direct } = await publishedMonitoringRowFor(m, s, started, NARROW_PANE);
  expect(direct.contextPercent).toBe(19);

  const reported = extractMetrics(
    JSON.stringify({
      model: { id: 'claude-opus-5-6' },
      context_window: {
        current_usage: { ...usage, input_tokens: 12_002 },
        used_percentage: 50,
        context_window_size: 1_000_000,
      },
    }),
    Date.now(),
  );
  if (reported === null) throw new Error('expected metrics');
  await writeMetricsFile(s.name, reported);
  const { row } = await listRowFor(m, s, started, NARROW_PANE);
  expect(row.contextLabel).toBe('200k/1.0M 20%');
});
