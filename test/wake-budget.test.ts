import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { histFile } from '../src/agent/claude/resume.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import { resetWakeCoordinator, triggerSleepingWake } from '../src/chat/wakeDelivery.ts';
import { cmdWake } from '../src/commands/sleep.ts';
import { rcName } from '../src/config/machine.ts';
import { innerBudget } from '../src/control/operations/refusal.ts';
import { createControlOperations } from '../src/control/operations.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlMessageSchema } from '../src/control/schema/message.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { followConversation } from '../src/session/heal.ts';
import {
  loadSessions,
  updateSessionUuid,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import { type SleepRecord, SleepRecordSchema } from '../src/session/sleep/schema.ts';
import { clearSleepState, readSleep, writeSleep } from '../src/session/sleep/store.ts';
import { wakeSession, wakeSessionByName } from '../src/session/sleep/wake.ts';
import {
  WAKE_COMMAND_TIMEOUT_MS,
  WAKE_READY_BUDGET_MS,
  withinWakeBudget,
} from '../src/session/sleep/wakeBudget.ts';
import { hasTmuxSession, newTmuxSession } from '../src/tmux/tmux.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { shellQuote } from '../src/util/shellQuote.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { killTmuxServer, makeMachine, makeSession } from './helpers.ts';

const tempDirs: string[] = [];
const socketsToKill: Array<{ tmuxBin: string; socket: string; root: string }> = [];
let savedEnv: { config: string | undefined; stateDir: string | undefined } | null = null;

function mkRoot(prefix: string): string {
  const dir = realpathSync(mkdtempSync(`/tmp/${prefix}`));
  tempDirs.push(dir);
  return dir;
}

function setTestEnv(configPath: string, stateDir: string): void {
  if (savedEnv === null) {
    savedEnv = {
      config: process.env.STITCHMUX_CONFIG,
      stateDir: process.env.STITCHMUX_STATE_DIR,
    };
  }
  process.env.STITCHMUX_CONFIG = configPath;
  process.env.STITCHMUX_STATE_DIR = stateDir;
}

afterEach(async () => {
  resetWakeCoordinator();
  if (savedEnv !== null) {
    if (savedEnv.config === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = savedEnv.config;
    if (savedEnv.stateDir === undefined) delete process.env.STITCHMUX_STATE_DIR;
    else process.env.STITCHMUX_STATE_DIR = savedEnv.stateDir;
    savedEnv = null;
  }
  const leaks: unknown[] = [];
  for (const { tmuxBin, socket, root } of socketsToKill.splice(0)) {
    await killTmuxServer(tmuxBin, socket, root).catch((error: unknown) =>
      leaks.push(error),
    );
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (leaks.length > 0) throw leaks[0];
});

const TUI_EXIT = `// Like a real TUI, the fake ends when its terminal closes (its tmux server killed): an invisible
// SGR reset every half second fails on the closed pty. A fake that never touches its terminal
// outlives the server, and the supervisor waiting on it holds a pty for good.
process.stdout.on('error', () => process.exit(0));
setInterval(() => process.stdout.write('\\x1b[0m'), 500);`;

/**
 * A fake Claude TUI. `gated` paints its prompt only once the test writes `paint` beside it — a cold
 * start that lasts exactly as long as the test needs, however busy the machine is. `silent` never
 * paints.
 */
function writeFakeClaude(
  binDir: string,
  mode: { kind: 'gated' } | { kind: 'silent' },
): string {
  mkdirSync(binDir, { recursive: true });
  const fakeClaude = join(binDir, 'claude');
  const paint = join(binDir, 'paint');
  const body =
    mode.kind === 'silent'
      ? `process.on('SIGTERM', () => process.exit(0));\n${TUI_EXIT}\nsetInterval(() => {}, 1000);`
      : `import { existsSync } from 'node:fs';
process.on('SIGTERM', () => process.exit(0));
${TUI_EXIT}
const poll = setInterval(() => {
  if (!existsSync(${JSON.stringify(paint)})) return;
  clearInterval(poll);
  process.stdout.write('\\n'.repeat(20) + '\\x1b[90m────────────────────────────────────────\\x1b[0m\\n\\x1b[1m❯ \\x1b[0m\\n\\x1b[90m────────────────────────────────────────\\x1b[0m\\n\\x1b[2m  ? for shortcuts\\x1b[0m\\n');
}, 50);
setInterval(() => {}, 1000);`;
  writeFileSync(fakeClaude, `#!/usr/bin/env bun\n${body}\n`);
  chmodSync(fakeClaude, 0o755);
  return fakeClaude;
}

/** The raw sleep record, for a failure message. */
function readSleepFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    return String(error);
  }
}

/** Let the gated fake Claude of this test root paint its prompt. */
function paint(root: string): void {
  writeFileSync(join(root, 'bin', 'paint'), '');
}

/** The transport cap these tests set: `codexCorrelationTimeoutMs` 100 + 1000 ms. */
const TRANSPORT_CAP_MS = 1_100;

/**
 * Release the cold start only after a wake held to the transport cap has provably given up: the
 * wake writes `waking` inside its budget, so the cap has run out by `waking` + the cap. A slow
 * machine only lengthens the wait; it cannot let a capped wake see the prompt.
 */
async function paintPastTransportCap(m: MachineConfig, session: Session, root: string) {
  await waitForPhase(m, session, 'waking', WAKE_READY_BUDGET_MS);
  await Bun.sleep(TRANSPORT_CAP_MS + 400);
  paint(root);
}

/**
 * Every stage a TUI wake that never sees its prompt can be at. Which one the budget meets depends
 * on how far a busy machine got; that the refusal names the stage it was at is pinned below, on the
 * budget itself.
 */
const TUI_WAKE_STAGE = [
  'waiting for the previous process to exit',
  'waiting for the session lock',
  'starting the session',
  'waiting for the agent process to start',
  'waiting for the tmux session to start',
  'tmux session is up, waiting for the agent process to start',
  'agent process is running, waiting for its interactive UI to render',
]
  .map((stage) => stage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

function sleepingRecord(m: MachineConfig, s: Session): SleepRecord {
  const gen = s.registrationGeneration ?? crypto.randomUUID();
  const now = new Date().toISOString();
  return SleepRecordSchema.parse({
    target: managedPeer(m.rcPrefix, s),
    registrationGeneration: gen,
    operationId: crypto.randomUUID(),
    phase: 'sleeping',
    updatedAt: now,
    proof: {
      target: managedPeer(m.rcPrefix, s),
      registrationGeneration: gen,
      revision: 'b'.repeat(64),
      generation: null,
      eligible: true,
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      reason: null,
      observedAt: now,
      processes: [{ pid: 999_998, startTime: 'Tue Dec 01 10:00:00 2026' }],
    },
  });
}

/** Wait for the sleep record to reach `phase`; a wake rolled back to `sleeping` fails at once. */
async function waitForPhase(
  m: MachineConfig,
  session: Session,
  phase: SleepRecord['phase'],
  timeoutMs = 5_000,
): Promise<SleepRecord> {
  const deadline = Date.now() + timeoutMs;
  let waking = false;
  while (Date.now() < deadline) {
    const current = readSleep(m, session);
    if (current?.phase === phase) return current;
    if (current?.phase === 'waking') waking = true;
    else if (waking && current?.phase === 'sleeping')
      throw new Error(`sleep.json went back to 'sleeping' before reaching '${phase}'`);
    await Bun.sleep(40);
  }
  throw new Error(`sleep.json never reached phase '${phase}'`);
}

async function setupTuiSession(
  prefix: string,
  claudeMode: Parameters<typeof writeFakeClaude>[1],
  overrides: Partial<MachineConfig> = {},
) {
  const tmuxBin = Bun.which('tmux');
  if (!tmuxBin) throw new Error('tmux is required');
  const root = mkRoot(prefix);
  const socket = `stitchmux-${prefix}${process.pid}-${Date.now()}`;
  socketsToKill.push({ tmuxBin, socket, root });
  const fakeClaude = writeFakeClaude(join(root, 'bin'), claudeMode);
  const m = makeMachine({
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
    tmuxBin,
    tmuxSocket: socket,
    claudeBin: fakeClaude,
    ...overrides,
  });
  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, `${JSON.stringify(m)}\n`);
  setTestEnv(configPath, m.stateDir);
  const session = makeSession({
    name: 'slow-claude',
    agent: 'claude',
    dir: root,
    registrationGeneration: crypto.randomUUID(),
  });
  await writeSessionsUnlocked(m, [session]);
  await writeSleep(m, session, sleepingRecord(m, session));
  return { root, m, session, tmuxBin, socket };
}

test('wake ready budget outlives cold-start latency and remote command timeout outlives ready budget', () => {
  expect(WAKE_READY_BUDGET_MS).toBe(90_000);
  expect(WAKE_COMMAND_TIMEOUT_MS).toBeGreaterThan(WAKE_READY_BUDGET_MS);
});

test('a timed-out wake names the stage it was at when the budget ran out', async () => {
  const work = async (signal: AbortSignal, progress: { stage: string }) => {
    progress.stage = 'waiting for the agent process to start';
    await Bun.sleep(0);
    progress.stage = 'agent process is running, waiting for its interactive UI to render';
    await new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)),
    );
  };
  await expect(
    withinWakeBudget(
      makeMachine(),
      'agent-a',
      new AbortController().signal,
      { readyBudgetMs: 200 },
      work,
    ),
  ).rejects.toMatchObject({
    code: 'WAKE_PENDING',
    message:
      "Session 'agent-a' did not become ready within 0.2s: agent process is running, waiting for its interactive UI to render; retry",
  });
});

test('a wake stuck in a call that ignores the abort is refused when its budget ends, not when the call returns', async () => {
  // The wake loop awaits tmux and file reads that do not take its signal. Inside a control call
  // the caller's own deadline is tens of milliseconds behind the wake's: a refusal that waited for
  // such a call to return was overtaken by it and answered TIMEOUT instead of WAKE_PENDING.
  const started = Date.now();
  let finished = false;
  await expect(
    withinWakeBudget(
      makeMachine(),
      'agent-a',
      new AbortController().signal,
      { readyBudgetMs: 200 },
      async (_signal, progress) => {
        progress.stage = 'waiting for the agent process to start';
        await Bun.sleep(6_000);
        finished = true;
      },
    ),
  ).rejects.toMatchObject({ code: 'WAKE_PENDING' });
  expect({ finished, early: Date.now() - started < 3_000 }).toEqual({
    finished: false,
    early: true,
  });
});

test('cold-start claude TUI past the transport cap wakes via wakeSessionByName while wakeSession returns WAKE_PENDING with stage', async () => {
  // Transport budget = min(100 + 1000, 25000) = 1.1s; the fake claude paints only when told to.
  const { root, m, session, tmuxBin, socket } = await setupTuiSession(
    'wake-cold-',
    { kind: 'gated' },
    { codexCorrelationTimeoutMs: 100 },
  );

  await expect(
    wakeSession(
      m,
      {
        target: managedPeer(m.rcPrefix, session),
        registrationGeneration: session.registrationGeneration ?? '',
        operationId: crypto.randomUUID(),
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    code: 'WAKE_PENDING',
    message: expect.stringMatching(
      new RegExp(
        `^Session 'slow-claude' did not become ready within 1\\.1s: (${TUI_WAKE_STAGE}); retry$`,
      ),
    ),
  });

  // Reset to sleeping for the CLI-budget path: the same cold start, outlasting the same cap.
  Bun.spawnSync([tmuxBin, '-L', socket, 'kill-server'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  await writeSleep(m, session, sleepingRecord(m, session));

  const wake = wakeSessionByName(m, session.name);
  await paintPastTransportCap(m, session, root);
  const result = await wake;
  expect(result.woke).toBe(true);
  expect(readSleep(m, session)?.phase).toBe('awake');
  expect(await hasTmuxSession(m, session.name)).toBe(true);
}, 60_000);

test('daemon wakeDelivery wakes a cold-starting TUI session past the transport cap', async () => {
  // Transport budget = 1.1s; the prompt appears only after it — proves wakeDelivery uses the ready budget.
  const { root, m, session } = await setupTuiSession(
    'wake-delivery-',
    { kind: 'gated' },
    { codexCorrelationTimeoutMs: 100 },
  );
  await triggerSleepingWake(m, session, crypto.randomUUID(), Date.now());
  await paintPastTransportCap(m, session, root);
  // Bounded below the test's own timeout, so a wake that gave up reads as one, not as a hang.
  const awake = await waitForPhase(m, session, 'awake', 45_000);
  expect(awake.phase).toBe('awake');
  expect(await hasTmuxSession(m, session.name)).toBe(true);
}, 60_000);

test('unresponsive agent refuses WAKE_PENDING with exact stage and duration; exited agent fails cmdWake with exit 1', async () => {
  const silent = await setupTuiSession('wake-silent-', { kind: 'silent' });
  await expect(
    wakeSessionByName(silent.m, silent.session.name, { readyBudgetMs: 1_200 }),
  ).rejects.toMatchObject({
    code: 'WAKE_PENDING',
    message: expect.stringMatching(
      new RegExp(
        `^Session 'slow-claude' did not become ready within 1\\.2s: (${TUI_WAKE_STAGE}); retry$`,
      ),
    ),
  });

  const exited = await setupTuiSession('wake-exited-', { kind: 'silent' });
  // The host the wake finds already running ends by itself once the wake has begun: it waits for
  // the `waking` phase, then outlives it by far more than one turn of the wake loop (100 ms), so the
  // loop has seen it (`sawHost`) before it is gone. No test-side sleep decides who wins.
  const sleepFile = join(managedRuntimeRoot(exited.m, exited.session), 'sleep.json');
  await newTmuxSession(
    exited.m,
    exited.session.name,
    exited.root,
    [
      '/bin/sh',
      '-c',
      `until grep -q '"phase":"waking"' ${shellQuote(sleepFile)} 2>/dev/null; do sleep 0.05; done; sleep 5`,
    ],
    {},
  );
  const errLines: string[] = [];
  const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errLines.push(args.map(String).join(' '));
  });
  try {
    const code = await cmdWake([exited.session.name]);
    // A different refusal names the sleep record it read, so a recurrence says what changed it.
    expect(
      { code, err: errLines.join('\n') },
      `sleep.json: ${readSleepFile(sleepFile)}`,
    ).toEqual({
      code: 1,
      err: expect.stringContaining('exited before becoming ready'),
    });
    expect(errLines.join('\n')).toContain('cannot wake slow-claude:');
  } finally {
    errSpy.mockRestore();
  }
});

test('rolling sleep.json back to sleeping during an active wake refuses WAKE_FAILED instead of returning success', async () => {
  const { m, session } = await setupTuiSession('wake-rollback-', { kind: 'gated' });
  // Taken from the start: the wake can see the record and refuse before its write has returned.
  const outcome = wakeSessionByName(m, session.name).then(
    () => null,
    (error: unknown) => error,
  );

  const waking = await waitForPhase(m, session, 'waking');
  await writeSleep(m, session, {
    ...waking,
    phase: 'sleeping',
    updatedAt: new Date().toISOString(),
  });

  expect(await outcome).toMatchObject({
    code: 'WAKE_FAILED',
    message: expect.stringContaining("rolled back to 'sleeping'"),
  });
  expect(readSleep(m, session)?.phase).toBe('sleeping');
});

/** Another conversation of the session, ended later than the one it slept with. */
function laterConversation(m: MachineConfig, session: Session): string {
  const uuid = crypto.randomUUID();
  const path = histFile(session.dir, uuid, m.projectsDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    [
      { type: 'custom-title', customTitle: rcName(m, session.name) },
      {
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: { content: 'later' },
      },
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join(''),
  );
  return uuid;
}

test('a conversation that moved is followed once the wake is over, never under it', async () => {
  const { root, m, session } = await setupTuiSession(
    'wake-follow-',
    { kind: 'gated' },
    { projectsDir: join(realpathSync('/tmp'), `wake-follow-projects-${process.pid}`) },
  );
  tempDirs.push(m.projectsDir);
  const later = laterConversation(m, session);
  const waking = wakeSessionByName(m, session.name);
  await waitForPhase(m, session, 'waking');
  expect((await followConversation(m, session)).uuid).toBe(session.uuid);
  paint(root);
  expect((await waking).woke).toBe(true);
  expect(readSleep(m, session)?.phase).toBe('awake');
  expect((await followConversation(m, session)).uuid).toBe(later);
  expect(loadSessions(m)[0]?.uuid).toBe(later);
}, 60_000);

test('a wake outlives its registration being moved to another conversation', async () => {
  // The owner settles a session that is up but has not drawn yet, and then follows its conversation.
  const { root, m, session } = await setupTuiSession('wake-moved-', { kind: 'gated' });
  const waking = wakeSessionByName(m, session.name);
  await waitForPhase(m, session, 'waking');
  await updateSessionUuid(m, session.name, crypto.randomUUID());
  expect(readSleep(m, session)).toBeNull();
  paint(root);
  expect((await waking).woke).toBe(true);
  expect(await hasTmuxSession(m, session.name)).toBe(true);
}, 60_000);

test('a sleep record that is simply gone still refuses the wake', async () => {
  const { m, session } = await setupTuiSession('wake-gone-', { kind: 'gated' });
  const waking = wakeSessionByName(m, session.name);
  await waitForPhase(m, session, 'waking');
  clearSleepState(m, session);
  await expect(waking).rejects.toMatchObject({ code: 'SLEEP_SUPERSEDED' });
}, 60_000);

test('native session whose host exits during wake fails fast with WAKE_FAILED instead of waiting the whole budget', async () => {
  const tmuxBin = Bun.which('tmux');
  if (!tmuxBin) throw new Error('tmux is required');
  const root = mkRoot('wake-native-exit-');
  const socket = `stitchmux-native-exit-${process.pid}-${Date.now()}`;
  socketsToKill.push({ tmuxBin, socket, root });
  const m = makeMachine({
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
    tmuxBin,
    tmuxSocket: socket,
  });
  const session = makeSession({
    name: 'native-exiting',
    agent: 'codex',
    runtime: 'app-server',
    dir: root,
    registrationGeneration: crypto.randomUUID(),
  });
  await writeSessionsUnlocked(m, [session]);
  await writeSleep(m, session, sleepingRecord(m, session));

  // The host the wake finds running ends by itself once the wake has begun, three seconds after the
  // `waking` phase — thirty turns of the wake loop. Killed from here after a fixed pause, it could go
  // before the wake reached `startSession`, which then launched a fresh host that never reported.
  await newTmuxSession(
    m,
    session.name,
    root,
    [
      '/bin/sh',
      '-c',
      `until grep -q '"phase":"waking"' ${shellQuote(join(managedRuntimeRoot(m, session), 'sleep.json'))} 2>/dev/null; do sleep 0.05; done; sleep 3`,
    ],
    {},
  );

  const budgetMs = 15_000; // below the test's own bound, so a missed exit fails as WAKE_PENDING
  const began = performance.now();
  const wakePromise = wakeSessionByName(m, session.name, { readyBudgetMs: budgetMs });

  await expect(wakePromise).rejects.toMatchObject({
    code: 'WAKE_FAILED',
    message: "Session 'native-exiting' exited before becoming ready",
  });
  // Failing fast is "long before the budget", not a number of seconds a busy machine may exceed.
  expect(performance.now() - began).toBeLessThan(budgetMs / 2);
  expect(readSleep(m, session)?.phase).toBe('sleeping');
});

test('operations.message on a sleeping native session bounds wake to its remaining budget and returns WAKE_PENDING instead of TIMEOUT', async () => {
  const tmuxBin = Bun.which('tmux');
  if (!tmuxBin) throw new Error('tmux is required');
  const root = mkRoot('wake-msg-budget-');
  const socket = `stitchmux-msg-budget-${process.pid}-${Date.now()}`;
  socketsToKill.push({ tmuxBin, socket, root });
  const m = makeMachine({
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
    tmuxBin,
    tmuxSocket: socket,
  });
  const session = makeSession({
    name: 'native-sleep',
    agent: 'codex',
    runtime: 'app-server',
    dir: root,
    chatEnabled: true,
    registrationGeneration: crypto.randomUUID(),
  });
  await writeSessionsUnlocked(m, [session]);
  await writeSleep(m, session, sleepingRecord(m, session));
  await newTmuxSession(m, session.name, root, ['/bin/sleep', '10'], {});

  const control = createControlOperations(
    m,
    new ControlPublisher(m),
    new ExternalStatusPublisher(m.rcPrefix),
  );
  const input = ControlMessageSchema.parse({
    target: managedPeer(m.rcPrefix, session),
    registrationGeneration: session.registrationGeneration,
    messageId: crypto.randomUUID(),
    body: 'hello sleeping native',
    defer: false,
    notBefore: null,
    task: null,
    images: [],
    communicationAuthorization,
  });

  const outerTimeout = AbortSignal.timeout(8_000);
  // Room for the call to reach the wake on a loaded machine: admission, the registry lock and the
  // first SESSION_SLEEPING take hundreds of milliseconds at load 60, and a call that spends its
  // whole budget before the wake begins rightly answers TIMEOUT.
  const remaining = innerBudget(Date.now() + 3_000);
  // The budget the refusal names (under three seconds) is the remaining one, not the transport cap;
  // the outer 8 s deadline would have ended the call as TIMEOUT instead.
  await expect(
    control.operations.message(input, cliPrincipal(m.rcPrefix), outerTimeout, remaining),
  ).rejects.toMatchObject({
    code: 'WAKE_PENDING',
    message: expect.stringMatching(
      /Session 'native-sleep' did not become ready within [0-2](\.\d)?s: .+native runtime.+; retry/,
    ),
  });
});

test('remote sleep/wake/pin/unpin forwarding warns about unknown execution when transport fails', async () => {
  const root = mkRoot('wake-forward-writes-');
  writeFileSync(join(root, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o700 });
  const forwardModule = join(import.meta.dir, '..', 'src', 'fleet', 'forward.ts');
  const m = makeMachine({
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
    fleet: { 'host-b': 'alias-b' },
  });
  for (const verb of ['wake', 'sleep', 'pin', 'unpin']) {
    const script = `import { forwardIfRemote } from ${JSON.stringify(forwardModule)};
      const r = await forwardIfRemote('host-b:api', ${JSON.stringify(verb)}, [], { m: ${JSON.stringify(m)}, timeoutMs: 2000 });
      if (!r.done || r.code === 0) process.exit(2);`;
    const proc = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited, stderr).toBe(0);
    expect(stderr).toContain('execution is unknown; do not blindly repeat the command');
  }
});
