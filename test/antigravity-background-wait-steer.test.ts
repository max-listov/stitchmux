import { expect, spyOn, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import { z } from 'zod';
import {
  AntigravityBackgroundTracker,
  extractAntigravityBackgroundTaskInfo,
  extractAntigravityFinishedTaskIds,
} from '../src/agent/antigravity/background.ts';
import { AntigravityBackgroundTranscriptSync } from '../src/agent/antigravity/backgroundSync.ts';
import {
  AntigravityBackgroundWaitTracker,
  TranscriptTailStepReader,
} from '../src/agent/antigravity/backgroundWait.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { antigravityTranscriptPath } from '../src/agent/antigravity/transcript.ts';
import { computeStamp } from '../src/agent/launch/launchStamp.ts';
import { loadAckedIds } from '../src/chat/ackLog.ts';
import { buildEnvelope } from '../src/chat/compose.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import { appendMessageOnce, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { readContent } from '../src/content/read.ts';
import * as runtimeInput from '../src/runtime/input.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { isSafeForRuntimeBundleHandover } from '../src/session/handoverEligibility.ts';
import { appendSession } from '../src/session/registry.ts';
import { writeLaunchStamp } from '../src/session/status.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

const rawDelta = { source: 'acp', type: 'session/update' };

/** What the stand-in agent does with every prompt: it notes it, and holds a step until the test lets it go on. */
const agentPrelude = (
  stateFile: string,
) => `    appendFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ event: 'prompt', text }) + '\\n');
    const whenReleased = (step, run) => {
      const wait = setInterval(() => {
        if (!existsSync(${JSON.stringify(stateFile)} + '.' + step)) return;
        clearInterval(wait);
        run();
      }, 5);
    };
`;
const release = (stateFile: string, step: string): void =>
  writeFileSync(`${stateFile}.${step}`, '');

/** A real agent writes its steps after it got the message, so a test writes them after this. */
const prompted = (stateFile: string, text: string): boolean =>
  existsSync(stateFile) && readFileSync(stateFile, 'utf8').includes(text);

/** Ticks until it is seen. The bound is for a hang, not for a slow machine. */
async function tickUntil(owner: AntigravityOwner, seen: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!seen() && Date.now() < deadline) {
    await owner.tick();
    await Bun.sleep(20);
  }
}

test('AntigravityBackgroundWaitTracker enforces fail-closed positive and negative controls with transcript.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-bg-wait-'));
  try {
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'start' })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'old reply' })}\n`,
    );

    const reader = new TranscriptTailStepReader();
    expect(reader.read(transcript)).toEqual({
      exists: true,
      step: {
        stepIndex: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        hasToolCalls: false,
      },
    });
    expect(reader.read(join(dir, 'missing.jsonl'))).toEqual({ exists: false });

    const tracker = new AntigravityBackgroundWaitTracker();
    tracker.beginLogicalTurn(transcript, 1_000);

    // Emit text after baseline step 1, but transcript still points at old step 1 -> REFUSE.
    tracker.observeDelta(
      { type: 'text', turnId: 't1', itemId: 'm1', text: 'Waiting...', raw: rawDelta },
      1_100,
    );
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath: transcript,
      }),
    ).toBe(false);

    // Negative control: synchronous tool running (GENERIC RUNNING) -> REFUSE.
    appendFileSync(
      transcript,
      `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] })}\n${JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', content: 'running' })}\n`,
    );
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath: transcript,
      }),
    ).toBe(false);

    // Negative control: PLANNER_RESPONSE with tool_calls -> REFUSE.
    appendFileSync(
      transcript,
      `${JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }], content: 'reading' })}\n`,
    );
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath: transcript,
      }),
    ).toBe(false);

    // Negative control: PLANNER_RESPONSE still RUNNING -> REFUSE.
    appendFileSync(
      transcript,
      `${JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'RUNNING', content: 'streaming' })}\n`,
    );
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath: transcript,
      }),
    ).toBe(false);

    // Append terminal PLANNER_RESPONSE DONE without tool_calls (step 6 > baseline 1).
    appendFileSync(
      transcript,
      `${JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for subagent' })}\n`,
    );

    // Negative control: silence window not yet elapsed -> REFUSE.
    expect(
      tracker.canEnterBackgroundWait({
        now: 2_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath: transcript,
      }),
    ).toBe(false);

    // Negative control: no active background work -> REFUSE.
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: false,
        transcriptPath: transcript,
      }),
    ).toBe(false);

    // Positive control: all conditions satisfied -> ALLOW.
    expect(
      tracker.canEnterBackgroundWait({
        now: 3_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath: transcript,
      }),
    ).toBe(true);

    // Negative control: open foreground tool (read_file) -> REFUSE until tool-result + new text.
    const fgCall: ExecutorDelta = {
      type: 'tool-call',
      turnId: 't1',
      itemId: 'c1',
      callId: 'c1',
      toolName: 'read_file',
      input: { Path: '/tmp/a' },
      raw: rawDelta,
    };
    tracker.observeDelta(fgCall, 3_100);
    expect(tracker.awaitingSettle).toBe(false);
    expect(
      tracker.canEnterBackgroundWait({
        now: 5_000,
        settleMs: 1_500,
        hasActiveBackgroundWork: true,
        transcriptPath: transcript,
      }),
    ).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner opens input while waiting on background work, delivers deferred user mail via concurrent session/prompt without cancel, and keeps sync tools blocked', async () => {
  const f = antigravityFixture();
  const stateFile = join(f.dir, 'acp-probe-state.json');
  const original = readFileSync(f.binPath, 'utf8');
  const patched = original.replace(
    `    if (text.includes('HOLD_FOR_CANCEL')) {`,
    `${agentPrelude(stateFile)}    if (text.includes('WAIT_BACKGROUND_HOLD')) {
      if (!state.bgPrompts) state.bgPrompts = [];
      state.bgPrompts.push(id);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sched-wait-1',
            name: 'schedule',
            title: 'Run schedule',
            rawInput: { DurationSeconds: 60, Prompt: 'subagent done' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Waiting for background worker...' },
          },
        },
      });
      // Mirror agy acp 1.5.27: keep session/prompt open while schedule/subagent is active.
      return;
    }
    if (text.includes('CONCURRENT_USER_FOLLOWUP')) {
      // Mirror agy acp 1.5.27: immediately settle superseded prompt #1 with end_turn.
      if (state.bgPrompts && state.bgPrompts.length > 0) {
        const supersededId = state.bgPrompts.shift();
        send({ jsonrpc: '2.0', id: supersededId, result: { stopReason: 'end_turn' } });
      }
      state.bgPrompts = state.bgPrompts || [];
      state.bgPrompts.push(id);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'STEER_REPLY_OK' },
          },
        },
      });
      // After answering the user at once, the background wait completes and wakes the lead.
      whenReleased('timer', () => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'sched-wait-1',
              status: 'completed',
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'WAKEUP_REPLY_OK' },
            },
          },
        });
        const finalId = state.bgPrompts.shift();
        if (finalId !== undefined) {
          send({ jsonrpc: '2.0', id: finalId, result: { stopReason: 'end_turn' } });
        }
      });
      return;
    }
    if (text.includes('SYNC_TOOL_NO_REPLY')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sync-cmd-1',
            name: 'run_command',
            title: 'Run sync command',
            rawInput: { CommandLine: 'sleep 1', WaitMsBeforeAsync: 5000 },
          },
        },
      });
      whenReleased('sync-tool', () => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'sync-cmd-1',
              status: 'completed',
              rawOutput: { output: 'sync-done', exit_code: 0 },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'SYNC_DONE' },
            },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      });
      return;
    }
    if (text.includes('REFUSE_STEER_HOLD')) {
      state.refuseSteerId = id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sched-refuse-1',
            name: 'schedule',
            title: 'Run schedule',
            rawInput: { DurationSeconds: 60, Prompt: 'refuse test' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Waiting before refusal...' },
          },
        },
      });
      return;
    }
    if (text.includes('TRIGGER_STEER_REFUSAL')) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'concurrent prompt refused' } });
      setTimeout(() => {
        if (state.refuseSteerId !== undefined) {
          const orig = state.refuseSteerId;
          state.refuseSteerId = undefined;
          send({ jsonrpc: '2.0', id: orig, result: { stopReason: 'end_turn' } });
        }
      }, 100);
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
  );
  // Also count any session/cancel notifications to verify zero cancellations during concurrent steer.
  const patchedWithCancel = patched.replace(
    `if (msg.method === 'session/cancel') {`,
    `if (msg.method === 'session/cancel') {
      appendFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ event: 'cancel' }) + '\\n');`,
  );
  expect(patchedWithCancel).not.toBe(original);
  writeFileSync(f.binPath, patchedWithCancel, 'utf8');
  chmodSync(f.binPath, 0o755);

  const errors: unknown[] = [];
  const owner = new AntigravityOwner(
    f.m,
    f.session,
    async (err) => {
      errors.push(err);
    },
    undefined,
    80,
  );

  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);
    const target = managedPeer(f.m.rcPrefix, admitted);
    const sender = cliPrincipal(f.m.rcPrefix);

    const transcriptPath = antigravityTranscriptPath(admitted, f.m);
    if (!transcriptPath) throw new Error('expected transcriptPath');
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'init' })}\n`,
    );

    const deliverOnce = async () =>
      deliverNativeRuntimePending(
        f.m,
        admitted,
        loadLedger(f.m),
        loadCursors(f.m),
        loadAckedIds(f.m),
        false,
      );

    // 1. Send M1 which spawns background wait and keeps ACP session/prompt open.
    const m1 = buildEnvelope(sender, target, 'WAIT_BACKGROUND_HOLD', { defer: false });
    await appendMessageOnce(f.m, m1);
    expect(await deliverOnce()).toBe(1);
    await owner.tick();

    // Wait until M1 text arrives while ACP session/prompt stays open.
    await tickUntil(owner, () => {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      return snap?.scheduledWaits?.some((w) => w.callId === 'sched-wait-1') === true;
    });

    // Before transcript records PLANNER_RESPONSE DONE, session must stay working (fail-closed).
    await Bun.sleep(110);
    await owner.tick();
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.state).toBe('working');

    // Once Antigravity flushes PLANNER_RESPONSE DONE [no-tools], owner opens input (state: 'idle')
    // while keeping scheduledWaits live.
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'WAIT_BACKGROUND_HOLD' })}\n${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for background worker...' })}\n`,
    );
    const parked = () => {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      return snap?.state === 'idle' && snap.turn?.status === 'completed';
    };
    await tickUntil(owner, parked);
    const parkedSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(parkedSnap?.state).toBe('idle');
    expect(parkedSnap?.turn?.status).toBe('completed');
    expect(parkedSnap?.scheduledWaits?.[0]).toMatchObject({
      callId: 'sched-wait-1',
      state: 'waiting',
    });
    expect(readRuntimeInput(f.m, admitted)?.terminal).toBe('completed');

    // 2. Send deferred user message M2 while background wait is still active -> delivered immediately
    // via concurrent session/prompt (steerTurn) with zero session/cancel notifications.
    const m2 = buildEnvelope(sender, target, 'CONCURRENT_USER_FOLLOWUP', { defer: true });
    await appendMessageOnce(f.m, m2);
    expect(await deliverOnce()).toBe(1);
    await owner.tick();

    const said = (text: string) => {
      const feed = readContent(f.m, admitted);
      return [...(feed?.baseline ?? []), ...(feed?.records ?? [])].some((r) =>
        r.text?.includes(text),
      );
    };
    await tickUntil(owner, () => said('STEER_REPLY_OK'));
    expect(said('STEER_REPLY_OK')).toBe(true);

    // Mark M2's PLANNER_RESPONSE DONE so M2 parks back to idle before the timer wakes the lead.
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'CONCURRENT_USER_FOLLOWUP' })}\n${JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'STEER_REPLY_OK' })}\n`,
    );
    await tickUntil(owner, parked);
    expect(parked()).toBe(true);

    // 3. Background schedule finishes and wakes the lead inside the same ACP prompt -> autonomous turn.
    release(stateFile, 'timer');
    await tickUntil(
      owner,
      () =>
        parked() &&
        readManagedRuntimeStatus(f.m, admitted).snapshot?.turn?.autonomous === true &&
        said('WAKEUP_REPLY_OK'),
    );
    const finalSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(finalSnap?.state).toBe('idle');
    expect(finalSnap?.turn).toMatchObject({
      status: 'completed',
      autonomous: true,
      wakeupReason: 'timer',
    });
    expect(finalSnap?.scheduledWaits?.[0]).toMatchObject({
      callId: 'sched-wait-1',
      state: 'fired',
    });

    const events = readFileSync(stateFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) =>
        z
          .looseObject({ event: z.string(), text: z.string().optional() })
          .parse(JSON.parse(line)),
      );
    expect(events.filter((e) => e.event === 'cancel')).toHaveLength(0);
    expect(
      events.some(
        (e) => e.event === 'prompt' && e.text?.includes('CONCURRENT_USER_FOLLOWUP'),
      ),
    ).toBe(true);

    // 4. Negative control: synchronous tool call (no assistant text, GENERIC RUNNING) stays working.
    const m3 = buildEnvelope(sender, target, 'SYNC_TOOL_NO_REPLY', { defer: false });
    await appendMessageOnce(f.m, m3);
    expect(await deliverOnce()).toBe(1);
    await tickUntil(owner, () => prompted(stateFile, 'SYNC_TOOL_NO_REPLY'));
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 5, type: 'USER_INPUT', status: 'DONE', content: 'SYNC_TOOL_NO_REPLY' })}\n${JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'RUNNING', content: 'running' })}\n`,
    );
    await Bun.sleep(140);
    await owner.tick();
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.state).toBe('working');

    release(stateFile, 'sync-tool');
    await tickUntil(owner, parked);
    expect(parked()).toBe(true);

    // 5. Negative control: incompatible ACP agent refusing concurrent steer settles the message as failed
    // cleanly instead of wedging input.json.
    const m4 = buildEnvelope(sender, target, 'REFUSE_STEER_HOLD', { defer: false });
    await appendMessageOnce(f.m, m4);
    expect(await deliverOnce()).toBe(1);
    await tickUntil(owner, () => prompted(stateFile, 'REFUSE_STEER_HOLD'));
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 7, type: 'USER_INPUT', status: 'DONE', content: 'REFUSE_STEER_HOLD' })}\n${JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting before refusal...' })}\n`,
    );
    await tickUntil(owner, parked);
    expect(parked()).toBe(true);

    const refused = buildEnvelope(sender, target, 'TRIGGER_STEER_REFUSAL', {
      defer: true,
    });
    await appendMessageOnce(f.m, refused);
    expect(await deliverOnce()).toBe(1);
    // Keep the acceptance write in flight while the fake ACP server refuses the steer.
    // Publishing the failure first would let a late acceptance erase the terminal receipt.
    const write = runtimeInput.writeRuntimeInput;
    let writing = false;
    let overlapped = false;
    const slow = spyOn(runtimeInput, 'writeRuntimeInput').mockImplementation(
      async (m, s, input) => {
        if (input.phase !== 'accepted') return write(m, s, input);
        if (writing) overlapped = true;
        writing = true;
        try {
          await Bun.sleep(input.terminal === undefined ? 80 : 25);
          await write(m, s, input);
        } finally {
          writing = false;
        }
      },
    );
    try {
      await owner.tick();

      const failed = () =>
        readManagedRuntimeStatus(f.m, admitted).snapshot?.turn?.status === 'failed';
      await tickUntil(owner, failed);
      expect(failed()).toBe(true);
      expect(readRuntimeInput(f.m, admitted)?.terminal).toBe('failed');
      expect(readRuntimeInput(f.m, admitted)?.messageId).toBe(refused.id);
      expect(overlapped).toBe(false);
      expect(slow).toHaveBeenCalled();
    } finally {
      slow.mockRestore();
    }
    expect(errors).toHaveLength(0);
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('extractAntigravityBackgroundTaskInfo and AntigravityBackgroundTranscriptSync reject foreign stdout taskIds and require anchored own-session handoff', () => {
  const ownId = '37ae61fb-090e-4e4e-81ee-8b7672a4d814';
  const foreignId = '1ac0dddb-36cf-435f-85ea-fe00a13bed07';

  // Positive: anchored own-session handoff after optional Created At / Completed At headers.
  expect(
    extractAntigravityBackgroundTaskInfo(
      `Created At: 2026-12-10T12:46:03+04:00\nCompleted At: 2026-12-10T12:46:13+04:00\nTool is running as a background task with task id: ${ownId}/task-2256\nTask logs are available at: file:///tmp/task-2256.log\n`,
      ownId,
    ),
  ).toEqual({
    taskId: `${ownId}/task-2256`,
    outputPath: '/tmp/task-2256.log',
  });

  // Negative 1: foreign session UUID even at line start -> REFUSE.
  expect(
    extractAntigravityBackgroundTaskInfo(
      `Tool is running as a background task with task id: ${foreignId}/task-99\n`,
      ownId,
    ),
  ).toBeNull();

  // Negative 2: mid-stdout JSON dump echoing another session's transcript -> REFUSE.
  expect(
    extractAntigravityBackgroundTaskInfo(
      `{"text":"Tool is running as a background task with task id: ${foreignId}/task-1984\\nTask logs are available at: ..."}`,
      ownId,
    ),
  ).toBeNull();

  // Negative 3: mid-stdout mention of own session id (not anchored to line 1) -> REFUSE.
  expect(
    extractAntigravityBackgroundTaskInfo(
      `some command output\nTool is running as a background task with task id: ${ownId}/task-1\n`,
      ownId,
    ),
  ).toBeNull();

  // Finished task ID extraction scopes strictly to ownSessionId.
  expect(
    extractAntigravityFinishedTaskIds(
      `Task id "${foreignId}/task-99" finished with result\nTask id "${ownId}/task-2256" finished with result`,
      ownId,
    ),
  ).toEqual([`${ownId}/task-2256`]);

  // Tracker negative control: ordinary run_command stdout mentioning foreign taskId never populates backgroundTasks.
  const tracker = new AntigravityBackgroundTracker(ownId);
  tracker.recordToolCall(
    'cmd-transcript',
    'run_command',
    { CommandLine: 'stitchmux transcript host-a:other --json' },
    '/tmp',
    '2026-12-10T08:46:00.000Z',
  );
  const res = tracker.recordToolResult(
    'cmd-transcript',
    'run_command',
    {
      output: `{"output":"Tool is running as a background task with task id: ${foreignId}/task-1984\\nTask"}`,
    },
    'succeeded',
    '2026-12-10T08:46:01.000Z',
    [],
  );
  expect(res.changedTasks).toBe(false);
  expect(tracker.backgroundTasks).toEqual([]);
  expect(tracker.hasActiveBackgroundWork()).toBe(false);

  // Sync negative control: foreign taskId in GENERIC DONE neither promotes nor clears foreground tools.
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-bg-sync-'));
  try {
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'c-sync', name: 'run_command', args: { CommandLine: '"cat log"' } }] })}\n` +
        `${JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', tool_call_id: 'c-sync', content: `Tool is running as a background task with task id: ${foreignId}/task-99` })}\n`,
    );
    const sync = new AntigravityBackgroundTranscriptSync();
    const events = sync.poll({
      transcriptPath: transcript,
      ownSessionId: ownId,
      pendingCommands: [
        {
          callId: 'c-sync',
          command: 'cat log',
          canonicalInput: JSON.stringify({ CommandLine: 'cat log' }),
          cwd: '/tmp',
          isDaemon: false,
          startedAt: '2026-12-10T08:46:00.000Z',
        },
      ],
      hasRunningTasks: false,
      force: true,
    });
    expect(events.promoted).toEqual([]);
    expect(events.exited).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner detects backgrounded run_command from transcript.jsonl, opens idle for steerTurn, blocks bundle handover while running, and keeps sync run_command working', async () => {
  const f = antigravityFixture();
  const stateFile = join(f.dir, 'acp-bg-cmd-state.json');
  const original = readFileSync(f.binPath, 'utf8');
  const patched = original.replace(
    `    if (text.includes('HOLD_FOR_CANCEL')) {`,
    `${agentPrelude(stateFile)}    if (text.includes('BG_RUN_COMMAND_HOLD')) {
      if (!state.bgPrompts) state.bgPrompts = [];
      state.bgPrompts.push(id);
      // Mirror agy acp 1.5.27: run_command stays open in ACP while background task executes.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'bg-cmd-1',
            name: 'run_command',
            title: 'Run check',
            rawInput: { CommandLine: 'bun run check', WaitMsBeforeAsync: 5000 },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Running bun run check in background...' },
          },
        },
      });
      return;
    }
    if (text.includes('STEER_DURING_BG_CMD')) {
      if (state.bgPrompts && state.bgPrompts.length > 0) {
        const supersededId = state.bgPrompts.shift();
        send({ jsonrpc: '2.0', id: supersededId, result: { stopReason: 'end_turn' } });
      }
      state.bgPrompts = state.bgPrompts || [];
      state.bgPrompts.push(id);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'STEER_DURING_BG_CMD_OK' },
          },
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'bg-cmd-1',
              status: 'completed',
              rawOutput: { output: 'all checks passed', exit_code: 0 },
            },
          },
        });
        const finalId = state.bgPrompts.shift();
        if (finalId !== undefined) {
          send({ jsonrpc: '2.0', id: finalId, result: { stopReason: 'end_turn' } });
        }
      }, 250);
      return;
    }
    if (text.includes('SYNC_CMD_WITH_TEXT_HOLD')) {
      state.syncHoldId = id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sync-fg-1',
            name: 'run_command',
            title: 'Run sync command',
            rawInput: { CommandLine: 'sleep 2', WaitMsBeforeAsync: 10000 },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Still running synchronously...' },
          },
        },
      });
      whenReleased('sync-command', () => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'sync-fg-1',
              status: 'completed',
              rawOutput: { output: 'sync-ok', exit_code: 0 },
            },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      });
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
  );
  const patchedWithCancel = patched.replace(
    `if (msg.method === 'session/cancel') {`,
    `if (msg.method === 'session/cancel') {
      appendFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ event: 'cancel' }) + '\\n');`,
  );
  expect(patchedWithCancel).not.toBe(original);
  writeFileSync(f.binPath, patchedWithCancel);
  chmodSync(f.binPath, 0o755);

  const errors: unknown[] = [];
  const owner = new AntigravityOwner(
    f.m,
    f.session,
    async (err) => {
      errors.push(err);
    },
    undefined,
    60,
  );
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);
    const ownId = admitted.nativeSession?.id;
    expect(ownId).toBeTruthy();
    if (!ownId) throw new Error('expected nativeSession.id');
    const transcriptPath = antigravityTranscriptPath(admitted, f.m);
    if (!transcriptPath) throw new Error('expected Antigravity transcript path');
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'init' })}\n`,
    );

    const target = managedPeer(f.m.rcPrefix, admitted);
    const sender = cliPrincipal(f.m.rcPrefix);
    const deliverOnce = () =>
      deliverNativeRuntimePending(
        f.m,
        admitted,
        loadLedger(f.m),
        loadCursors(f.m),
        loadAckedIds(f.m),
        false,
      );

    // 1. Negative control: synchronous run_command (even with assistant text & PLANNER_RESPONSE DONE,
    //    but NO background-task GENERIC DONE in transcript.jsonl) stays working and never creates backgroundTasks.
    const mSync = buildEnvelope(sender, target, 'SYNC_CMD_WITH_TEXT_HOLD', {
      defer: false,
    });
    await appendMessageOnce(f.m, mSync);
    expect(await deliverOnce()).toBe(1);
    await tickUntil(owner, () => prompted(stateFile, 'SYNC_CMD_WITH_TEXT_HOLD'));
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'sync-fg-1', name: 'run_command', args: { CommandLine: '"sleep 2"' } }] })}\n` +
        `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Still running synchronously...' })}\n`,
    );
    await Bun.sleep(140);
    await owner.tick();
    const duringSync = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(duringSync?.state).toBe('working');
    expect(duringSync?.backgroundTasks ?? []).toEqual([]);

    const idle = () => readManagedRuntimeStatus(f.m, admitted).snapshot?.state === 'idle';
    release(stateFile, 'sync-command');
    await tickUntil(owner, idle);
    expect(idle()).toBe(true);

    // 2. Positive control: run_command transitions to background via transcript.jsonl GENERIC DONE
    //    while ACP keeps tool_call open -> backgroundTasks shows running, state enters idle,
    //    auto-handover is blocked by active-background-tasks, and queued mail delivers via steerTurn.
    const mBg = buildEnvelope(sender, target, 'BG_RUN_COMMAND_HOLD', { defer: false });
    await appendMessageOnce(f.m, mBg);
    expect(await deliverOnce()).toBe(1);
    await tickUntil(owner, () => prompted(stateFile, 'BG_RUN_COMMAND_HOLD'));

    const expectedTaskId = `${ownId}/task-2256`;
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'BG_RUN_COMMAND_HOLD' })}\n` +
        `${JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'bg-cmd-1', name: 'run_command', args: { CommandLine: '"bun run check"' } }] })}\n` +
        `${JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'DONE', tool_call_id: 'bg-cmd-1', content: `Created At: 2026-12-10T12:46:03+04:00\nCompleted At: 2026-12-10T12:46:13+04:00\nTool is running as a background task with task id: ${expectedTaskId}\nTask logs are available at: file:///tmp/task-2256.log` })}\n` +
        `${JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Running bun run check in background...' })}\n`,
    );

    await tickUntil(owner, idle);
    const parkedSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(parkedSnap?.state).toBe('idle');
    expect(parkedSnap?.backgroundTasks).toHaveLength(1);
    expect(parkedSnap?.backgroundTasks?.[0]).toMatchObject({
      callId: 'bg-cmd-1',
      taskId: expectedTaskId,
      command: 'bun run check',
      state: 'running',
      outputPath: '/tmp/task-2256.log',
    });

    // RuntimeBundleHandoverCoordinator invariant: running background task blocks auto-handover!
    writeLaunchStamp(
      admitted.name,
      computeStamp(admitted, f.m, 'stitchmux', {
        digest: '1111111111111111',
        mtimeMs: 1_000,
      }),
    );
    const handoverVerdict = isSafeForRuntimeBundleHandover(f.m, admitted, {
      cli: 'stitchmux',
      bundleInfo: { digest: 'ffffffffffffffff', mtimeMs: 2_000 },
    });
    expect(handoverVerdict).toEqual({
      eligible: false,
      reason: 'active-background-tasks',
    });

    // Queued deferred message delivers immediately via concurrent steerTurn without cancelling bg-cmd-1.
    const mFollowup = buildEnvelope(sender, target, 'STEER_DURING_BG_CMD', {
      defer: true,
    });
    await appendMessageOnce(f.m, mFollowup);
    expect(await deliverOnce()).toBe(1);
    await owner.tick();

    // Also emit SYSTEM_MESSAGE task completion and verify backgroundTasks transitions to exited.
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T08:47:47Z sender=${expectedTaskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${expectedTaskId}" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>` })}\n`,
    );

    await tickUntil(owner, () => {
      const tasks = readManagedRuntimeStatus(f.m, admitted).snapshot?.backgroundTasks;
      return (
        idle() &&
        tasks?.some((t) => t.callId === 'bg-cmd-1' && t.state === 'exited') === true
      );
    });
    const finalSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(finalSnap?.state).toBe('idle');
    expect(finalSnap?.backgroundTasks?.[0]).toMatchObject({
      callId: 'bg-cmd-1',
      taskId: expectedTaskId,
      state: 'exited',
      exitCode: 0,
    });
    const events = readFileSync(stateFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) =>
        z
          .looseObject({ event: z.string(), text: z.string().optional() })
          .parse(JSON.parse(line)),
      );
    expect(events.filter((e) => e.event === 'cancel')).toHaveLength(0);
    expect(
      events.some((e) => e.event === 'prompt' && e.text?.includes('STEER_DURING_BG_CMD')),
    ).toBe(true);
    expect(errors).toHaveLength(0);
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
