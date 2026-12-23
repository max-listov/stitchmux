import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AntigravityBackgroundWaitTracker,
  hasPendingAntigravityReply,
} from '../src/agent/antigravity/backgroundWait.ts';
import {
  AntigravityPromptWatchdog,
  DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS,
  DEFAULT_PROMPT_WATCHDOG_SLEEP_SLACK_MS,
  DEFAULT_PROMPT_WATCHDOG_SLICE_MS,
} from '../src/agent/antigravity/promptWatchdog.ts';
import { antigravitySummariesDbPath } from '../src/agent/antigravity/subagentDb.ts';
import {
  discoverAntigravitySubagents,
  type SubagentDiscoveryStamps,
  syncAntigravitySubagents,
} from '../src/agent/antigravity/subagentDiscovery.ts';
import { checkAntigravitySleepChildren } from '../src/agent/antigravity/subagents.ts';
import {
  mapSwarmMemberState,
  readAntigravitySwarmMembers,
  swarmMembersPath,
  swarmMembersStamp,
} from '../src/agent/antigravity/swarm.ts';
import type { MachineConfig, Session } from '../src/types.ts';

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const WORKER_A = '22222222-2222-4222-8222-222222222222';
const WORKER_B = '33333333-3333-4333-8333-333333333333';
const WORKER_C = '44444444-4444-4444-8444-444444444444';
const WORKER_D = '55555555-5555-4555-8555-555555555555';
const rawDelta = { source: 'acp', type: 'session/update' };

function createSummariesDb(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      agent_name TEXT,
      status TEXT,
      not_fully_idle INTEGER,
      killed INTEGER,
      step_count INTEGER,
      last_modified_time TEXT
    );
  `);
  return db;
}

function writeSwarmMembers(
  dataDir: string,
  parentId: string,
  payload: Record<string, unknown>,
): string {
  const dir = join(dataDir, 'brain', parentId, '.system_generated', 'swarm');
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'members.json');
  writeFileSync(filePath, JSON.stringify(payload), 'utf8');
  return filePath;
}

test('hasPendingAntigravityReply and canEnterBackgroundWait block on unread HIGH inbox wakes, skip read/LOW/missing, and refuse symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-inbox-'));
  const dataDir = join(root, 'data');
  const outsideDir = join(root, 'outside');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  try {
    const transcriptPath = join(
      dataDir,
      'brain',
      PARENT_ID,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    mkdirSync(join(dataDir, 'brain', PARENT_ID, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'start' })}\n`,
    );

    const tracker = new AntigravityBackgroundWaitTracker();
    tracker.beginLogicalTurn(transcriptPath, 1_000);
    tracker.observeDelta(
      {
        type: 'text',
        turnId: 't1',
        itemId: 'm1',
        text: 'Waiting for workers...',
        raw: rawDelta,
      },
      1_100,
    );
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'start' })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for workers...' })}\n`,
    );

    // 1. Missing messages/ directory fails open (false) -> background wait allowed.
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(false);
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath,
        dataDir,
        conversationId: PARENT_ID,
      }),
    ).toBe(true);

    // 2. Unread MESSAGE_PRIORITY_LOW does not block background wait.
    const messagesDir = join(
      dataDir,
      'brain',
      PARENT_ID,
      '.system_generated',
      'messages',
    );
    mkdirSync(messagesDir, { recursive: true });
    writeFileSync(
      join(messagesDir, 'low-1.json'),
      JSON.stringify({
        id: 'low-1',
        priority: 'MESSAGE_PRIORITY_LOW',
        sender: 'system',
        content: 'informational notice',
      }),
    );
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(false);
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath,
        dataDir,
        conversationId: PARENT_ID,
      }),
    ).toBe(true);

    // 3. Symlinked HIGH message inside messages/ is ignored fail-closed (never followed).
    const externalHigh = join(outsideDir, 'external-high.json');
    writeFileSync(
      externalHigh,
      JSON.stringify({
        id: 'ext-high',
        priority: 'MESSAGE_PRIORITY_HIGH',
        sender: 'external',
      }),
    );
    symlinkSync(externalHigh, join(messagesDir, 'linked-high.json'));
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(false);

    // 4. Unread MESSAGE_PRIORITY_HIGH blocks background wait.
    writeFileSync(
      join(messagesDir, 'wake-1.json'),
      JSON.stringify({
        id: 'wake-msg-id-1',
        priority: 'MESSAGE_PRIORITY_HIGH',
        sender: WORKER_A,
        content: 'Subagent finished',
      }),
    );
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(true);
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath,
        dataDir,
        conversationId: PARENT_ID,
      }),
    ).toBe(false);

    // 5. Marking the message read in read.json (by id) unblocks background wait.
    writeFileSync(
      join(messagesDir, 'read.json'),
      JSON.stringify({ 'wake-msg-id-1': true }),
    );
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(false);
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath,
        dataDir,
        conversationId: PARENT_ID,
      }),
    ).toBe(true);

    // 6. Marking by filename stem also unblocks background wait.
    writeFileSync(
      join(messagesDir, 'wake-stem.json'),
      JSON.stringify({
        id: 'different-inner-id',
        priority: 'MESSAGE_PRIORITY_HIGH',
        sender: WORKER_A,
      }),
    );
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(true);
    writeFileSync(
      join(messagesDir, 'read.json'),
      JSON.stringify({ 'wake-msg-id-1': true, 'wake-stem': true }),
    );
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(false);

    // 7. Corrupt read.json fails open instead of wedging idle transitions.
    writeFileSync(
      join(messagesDir, 'wake-2.json'),
      JSON.stringify({ id: 'wake-2', priority: 'MESSAGE_PRIORITY_HIGH' }),
    );
    writeFileSync(join(messagesDir, 'read.json'), '{not-valid-json');
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(false);

    // 8. Oversized (> 64 KiB) unread message file is skipped by byte cap.
    rmSync(join(messagesDir, 'read.json'));
    rmSync(join(messagesDir, 'wake-1.json'));
    rmSync(join(messagesDir, 'wake-2.json'));
    rmSync(join(messagesDir, 'wake-stem.json'));
    writeFileSync(
      join(messagesDir, 'huge.json'),
      JSON.stringify({
        id: 'huge',
        priority: 'MESSAGE_PRIORITY_HIGH',
        padding: 'x'.repeat(70 * 1024),
      }),
    );
    expect(hasPendingAntigravityReply(dataDir, PARENT_ID)).toBe(false);

    // 9. Invalid conversation id fails open.
    expect(hasPendingAntigravityReply(dataDir, '../escape')).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AntigravityPromptWatchdog enforces 15m inactivity, adjusts for OS sleep, pauses for active work, and stays disarmed in backgroundWait', () => {
  expect(DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS).toBe(15 * 60_000);
  expect(DEFAULT_PROMPT_WATCHDOG_SLICE_MS).toBe(60_000);
  expect(DEFAULT_PROMPT_WATCHDOG_SLEEP_SLACK_MS).toBe(10_000);

  let clock = 1_000_000;
  const watchdog = new AntigravityPromptWatchdog({ now: () => clock });

  // 1. Initially disarmed.
  expect(watchdog.armed).toBe(false);
  expect(watchdog.evaluate({ paused: false })).toEqual({ status: 'disarmed' });

  // 2. Normal inactivity fires at exactly 15 minutes across 60s slices.
  watchdog.arm('turn-1');
  expect(watchdog.armed).toBe(true);
  expect(watchdog.turnId).toBe('turn-1');

  for (let slice = 1; slice <= 14; slice++) {
    clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
    expect(watchdog.evaluate({ paused: false })).toEqual({
      status: 'ok',
      turnId: 'turn-1',
      remainingMs:
        DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS - slice * DEFAULT_PROMPT_WATCHDOG_SLICE_MS,
    });
  }

  clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
  expect(watchdog.evaluate({ paused: false })).toEqual({
    status: 'timed-out',
    turnId: 'turn-1',
    idleMs: DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS,
  });

  // 3. Progress reset extends the inactivity window.
  watchdog.arm('turn-2', clock);
  for (let slice = 1; slice <= 10; slice++) {
    clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
    expect(watchdog.evaluate({ paused: false }).status).toBe('ok');
  }
  watchdog.resetProgress(clock);
  for (let slice = 1; slice <= 10; slice++) {
    clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
    expect(watchdog.evaluate({ paused: false }).status).toBe('ok');
  }

  // 4. OS host sleep jump (> sliceMs + sleepSlackMs) shifts progress forward instead of timing out.
  clock += 20 * 60_000;
  expect(watchdog.evaluate({ paused: false })).toEqual({
    status: 'sleep-adjusted',
    turnId: 'turn-2',
    elapsedSliceMs: 20 * 60_000,
  });
  clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
  expect(watchdog.evaluate({ paused: false })).toEqual({
    status: 'ok',
    turnId: 'turn-2',
    remainingMs: DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS - DEFAULT_PROMPT_WATCHDOG_SLICE_MS,
  });

  // 5. Paused state (open foreground tools, approval requests, compact, background work) never times out.
  for (let slice = 1; slice <= 20; slice++) {
    clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
    expect(watchdog.evaluate({ paused: true })).toEqual({
      status: 'paused',
      turnId: 'turn-2',
    });
  }
  // Unpausing starts a fresh 15m inactivity window from the last paused tick.
  clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
  expect(watchdog.evaluate({ paused: false })).toEqual({
    status: 'ok',
    turnId: 'turn-2',
    remainingMs: DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS - DEFAULT_PROMPT_WATCHDOG_SLICE_MS,
  });

  // 6. Disarming (e.g. entering backgroundWait) stops timeout evaluation completely.
  watchdog.disarm();
  expect(watchdog.armed).toBe(false);
  expect(watchdog.turnId).toBeNull();
  for (let slice = 1; slice <= 20; slice++) {
    clock += DEFAULT_PROMPT_WATCHDOG_SLICE_MS;
    expect(watchdog.evaluate({ paused: false })).toEqual({ status: 'disarmed' });
  }
});

test('swarm.ts parses members.json safely, subagentDiscovery merges and invalidates via swarm stamp, and checkAntigravitySleepChildren blocks only on working swarm workers', () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-swarm-'));
  const dataDir = join(root, 'data');
  const outsideDir = join(root, 'outside');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const machine: Pick<MachineConfig, 'antigravityDataDir'> = {
    antigravityDataDir: dataDir,
  };
  const session: Pick<Session, 'nativeSession' | 'profile'> = {
    nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.27' },
  };

  try {
    // 1. Absent members.json fails open.
    expect(swarmMembersPath(dataDir, PARENT_ID)).toBeNull();
    expect(swarmMembersStamp(dataDir, PARENT_ID)).toBe('absent');
    expect(readAntigravitySwarmMembers(dataDir, PARENT_ID)).toEqual([]);
    expect(checkAntigravitySleepChildren(machine, session)).toMatchObject({
      blocked: false,
      count: 0,
    });

    // 2. Symlinked members.json fails closed (ignored).
    const externalRoster = join(outsideDir, 'members.json');
    writeFileSync(
      externalRoster,
      JSON.stringify({
        members: {
          attacker: { conversation_id: WORKER_A, role: 'worker', phase: 'WORKING' },
        },
      }),
    );
    const swarmDir = join(dataDir, 'brain', PARENT_ID, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    symlinkSync(externalRoster, join(swarmDir, 'members.json'));
    expect(swarmMembersPath(dataDir, PARENT_ID)).toBeNull();
    expect(readAntigravitySwarmMembers(dataDir, PARENT_ID)).toEqual([]);
    rmSync(join(swarmDir, 'members.json'));

    // 3. Roster with working, parked (wake_mode), stopped, killed, coordinator, and non-UUID.
    const rosterPath = writeSwarmMembers(dataDir, PARENT_ID, {
      members: {
        coordinator: {
          conversation_id: PARENT_ID,
          role: 'coordinator',
          desired_state: 'RUNNING',
        },
        invalid_entry: {
          conversation_id: 'not-a-uuid',
          role: 'worker',
          phase: 'WORKING',
        },
        'coder-1': {
          conversation_id: WORKER_A.toUpperCase(),
          role: 'coder',
          desired_state: 'RUNNING',
          phase: 'WORKING',
        },
        'reviewer-1': {
          conversation_id: WORKER_B,
          desired_state: 'RUNNING',
          wake_mode: 'mentions',
        },
        'stopped-1': {
          conversation_id: WORKER_C,
          role: 'tester',
          desired_state: 'STOPPED',
        },
        'killed-1': {
          conversation_id: WORKER_D,
          role: 'helper',
          killed: true,
        },
      },
    });

    const parsed = readAntigravitySwarmMembers(dataDir, PARENT_ID);
    expect(parsed).toEqual([
      {
        conversationId: WORKER_A,
        parentSessionId: PARENT_ID,
        role: 'coder',
        typeName: 'swarm',
        agentName: 'coder-1',
        state: 'working',
        stepCount: null,
        nestingDepth: 1,
        directInput: false,
      },
      {
        conversationId: WORKER_B,
        parentSessionId: PARENT_ID,
        role: 'reviewer-1',
        typeName: 'swarm',
        agentName: 'reviewer-1',
        state: 'idle',
        stepCount: null,
        nestingDepth: 1,
        directInput: false,
      },
      {
        conversationId: WORKER_C,
        parentSessionId: PARENT_ID,
        role: 'tester',
        typeName: 'swarm',
        agentName: 'stopped-1',
        state: 'idle',
        stepCount: null,
        nestingDepth: 1,
        directInput: false,
      },
      {
        conversationId: WORKER_D,
        parentSessionId: PARENT_ID,
        role: 'helper',
        typeName: 'swarm',
        agentName: 'killed-1',
        state: 'killed',
        stepCount: null,
        nestingDepth: 1,
        directInput: false,
      },
    ]);

    // 4. Working swarm worker blocks sleep even without conversation_summaries.db.
    expect(checkAntigravitySleepChildren(machine, session)).toMatchObject({
      blocked: true,
      count: 1,
    });

    // 5. DB deduplication + swarm merge in discoverAntigravitySubagents:
    // DB has WORKER_A lagging as IDLE and WORKER_B lagging as RUNNING; members.json overrides both.
    const dbPath = antigravitySummariesDbPath(dataDir);
    const db = createSummariesDb(dbPath);
    try {
      const insert = db.query(`
        INSERT INTO conversation_summaries
          (conversation_id, parent_conversation_id, nesting_depth, agent_name, status, not_fully_idle, killed, step_count, last_modified_time)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      `);
      insert.run(
        PARENT_ID,
        null,
        0,
        'lead',
        'CASCADE_RUN_STATUS_IDLE',
        0,
        0,
        5,
        '2026-12-10T08:00:00Z',
      );
      insert.run(
        WORKER_A,
        PARENT_ID,
        1,
        'db-worker-a',
        'CASCADE_RUN_STATUS_IDLE',
        0,
        0,
        7,
        '2026-12-10T08:01:00Z',
      );
      insert.run(
        WORKER_B,
        PARENT_ID,
        1,
        'db-worker-b',
        'CASCADE_RUN_STATUS_IDLE',
        0,
        0,
        4,
        '2026-12-10T08:02:00Z',
      );

      const discovered = discoverAntigravitySubagents(dataDir, PARENT_ID, new Map());
      expect(discovered).toHaveLength(4);
      const byId = new Map(discovered.map((sub) => [sub.conversationId, sub]));
      expect(byId.get(WORKER_A)).toMatchObject({
        conversationId: WORKER_A,
        typeName: 'swarm',
        agentName: 'coder-1',
        role: 'coder',
        state: 'working',
        stepCount: 7,
      });
      expect(byId.get(WORKER_B)).toMatchObject({
        conversationId: WORKER_B,
        typeName: 'swarm',
        agentName: 'reviewer-1',
        state: 'idle',
        stepCount: 4,
      });

      // Even though DB has WORKER_A as IDLE, live swarm roster keeps sleep blocked.
      expect(checkAntigravitySleepChildren(machine, session)).toMatchObject({
        blocked: true,
        count: 1,
      });

      // 6. syncAntigravitySubagents caches by swarm stamp and invalidates when members.json changes.
      const stamps: SubagentDiscoveryStamps = { db: '', transcript: '' };
      const firstSync = syncAntigravitySubagents({
        dataDir,
        parentId: PARENT_ID,
        transcriptPath: null,
        force: false,
        stamps,
        current: [],
        known: new Map(),
        seed: () => {},
      });
      expect(firstSync).not.toBeNull();
      expect(stamps.swarm).toBeDefined();
      expect(stamps.swarm).not.toBe('absent');

      // Second sync with unchanged files returns null (cache hit).
      const secondSync = syncAntigravitySubagents({
        dataDir,
        parentId: PARENT_ID,
        transcriptPath: null,
        force: false,
        stamps,
        current: firstSync ?? [],
        known: new Map(),
        seed: () => {},
      });
      expect(secondSync).toBeNull();

      // Update members.json: WORKER_A parks (`wake_mode: 'anything'`), WORKER_B stays parked,
      // WORKER_C stays stopped, WORKER_D stays killed -> invalidates swarm stamp and unblocks sleep!
      writeSwarmMembers(dataDir, PARENT_ID, {
        members: {
          coordinator: { conversation_id: PARENT_ID, role: 'coordinator' },
          'coder-1': {
            conversation_id: WORKER_A,
            role: 'coder',
            desired_state: 'RUNNING',
            wake_mode: 'anything',
          },
          'reviewer-1': {
            conversation_id: WORKER_B,
            desired_state: 'RUNNING',
            wake_mode: 'mentions',
          },
          'stopped-1': {
            conversation_id: WORKER_C,
            role: 'tester',
            phase: 'STOPPED',
          },
          'killed-1': {
            conversation_id: WORKER_D,
            role: 'helper',
            phase: 'KILLED',
          },
        },
      });
      // Ensure distinct mtime even on coarse filesystem clocks.
      const future = new Date(Date.now() + 5_000);
      utimesSync(rosterPath, future, future);

      const thirdSync = syncAntigravitySubagents({
        dataDir,
        parentId: PARENT_ID,
        transcriptPath: null,
        force: false,
        stamps,
        current: firstSync ?? [],
        known: new Map(),
        seed: () => {},
      });
      expect(thirdSync).not.toBeNull();
      const updatedA = thirdSync?.find((sub) => sub.conversationId === WORKER_A);
      expect(updatedA?.state).toBe('idle');

      // Parked, stopped, and killed swarm workers do NOT block sleep — even if a stale cached
      // liveSubagents snapshot still marks WORKER_A as 'working'.
      expect(
        checkAntigravitySleepChildren(machine, session, firstSync ?? []),
      ).toMatchObject({
        blocked: false,
        count: 0,
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mapSwarmMemberState maps terminal phases (COMPLETED/FAILED/EXITED/etc.) to idle so sleep is never blocked', () => {
  const terminalPhases = [
    'STOPPED',
    'COMPLETED',
    'DONE',
    'EXITED',
    'FAILED',
    'CANCELLED',
    'CANCELED',
    'FINISHED',
    'ERROR',
  ];
  for (const phase of terminalPhases) {
    expect(mapSwarmMemberState({ phase, desired_state: 'RUNNING' })).toBe('idle');
    expect(
      mapSwarmMemberState({ phase: phase.toLowerCase(), desired_state: 'RUNNING' }),
    ).toBe('idle');
    expect(mapSwarmMemberState({ desired_state: phase })).toBe('idle');
  }
  // Positive controls: active and killed states still map truthfully.
  expect(mapSwarmMemberState({ phase: 'WORKING', desired_state: 'RUNNING' })).toBe(
    'working',
  );
  expect(mapSwarmMemberState({ phase: 'RUNNING', desired_state: 'RUNNING' })).toBe(
    'working',
  );
  expect(mapSwarmMemberState({ phase: 'KILLED', desired_state: 'RUNNING' })).toBe(
    'killed',
  );
  expect(mapSwarmMemberState({ killed: true, phase: 'COMPLETED' })).toBe('killed');

  // End-to-end check: roster containing COMPLETED, FAILED, and EXITED workers does not block sleep.
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-swarm-term-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const machine: Pick<MachineConfig, 'antigravityDataDir'> = {
    antigravityDataDir: dataDir,
  };
  const session: Pick<Session, 'nativeSession' | 'profile'> = {
    nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.27' },
  };
  try {
    writeSwarmMembers(dataDir, PARENT_ID, {
      members: {
        coordinator: { conversation_id: PARENT_ID, role: 'coordinator' },
        'done-worker': {
          conversation_id: WORKER_A,
          phase: 'COMPLETED',
          desired_state: 'RUNNING',
        },
        'failed-worker': {
          conversation_id: WORKER_B,
          phase: 'FAILED',
          desired_state: 'RUNNING',
        },
        'exited-worker': {
          conversation_id: WORKER_C,
          phase: 'EXITED',
          desired_state: 'RUNNING',
        },
      },
    });
    const parsed = readAntigravitySwarmMembers(dataDir, PARENT_ID);
    expect(parsed.map((sub) => [sub.agentName, sub.state])).toEqual([
      ['done-worker', 'idle'],
      ['failed-worker', 'idle'],
      ['exited-worker', 'idle'],
    ]);
    expect(checkAntigravitySleepChildren(machine, session)).toMatchObject({
      blocked: false,
      count: 0,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
