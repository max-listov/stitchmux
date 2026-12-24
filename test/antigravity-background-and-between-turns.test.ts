import { expect, test } from 'bun:test';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import {
  AntigravityBackgroundTracker,
  detectAntigravityQuotaError,
} from '../src/agent/antigravity/background.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { readControlNative } from '../src/control/nativeFeed.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { controlNativeStreamFrame } from '../src/control/schema/nativeStreamContract.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { stopControlBackgroundTask } from '../src/runtime/backgroundProcesses.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { stopSession } from '../src/session/lifecycle.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

test('AntigravityProjection tracks IsDaemon, non-daemon async commands, schedule waits, empty tool enrichment, and quota failures', () => {
  const f = antigravityFixture();
  try {
    const admitted = {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity' as const,
        id: crypto.randomUUID(),
        version: '1.5.19',
      },
    };
    const generation = admitted.registrationGeneration ?? crypto.randomUUID();
    const buf = new ContentBuffer(f.m, admitted, generation);
    const proj = new AntigravityProjection(f.m, admitted, buf, generation);
    proj.ready();
    const raw = { source: 'acp', type: 'session/update' };

    // 1. Turn starts daemon + async non-daemon run_command + schedule + manage_task list
    proj.startTurn('turn-1', '2026-11-29T09:00:00.000Z');
    proj.applyDelta({
      type: 'tool-call',
      turnId: 'turn-1',
      itemId: 'daemon-1',
      callId: 'daemon-1',
      toolName: 'run_command',
      input: {
        CommandLine: 'python3 -m http.server 8346',
        IsDaemon: true,
        WaitMsBeforeAsync: 500,
      },
      raw,
    });
    proj.applyDelta({
      type: 'tool-call',
      turnId: 'turn-1',
      itemId: 'async-1',
      callId: 'async-1',
      toolName: 'run_command',
      input: { CommandLine: 'sleep 12; echo bg-finished', WaitMsBeforeAsync: 500 },
      raw,
    });
    proj.applyDelta({
      type: 'tool-call',
      turnId: 'turn-1',
      itemId: 'sched-1',
      callId: 'sched-1',
      toolName: 'schedule',
      input: { DurationSeconds: 20, Prompt: 'check timer' },
      raw,
    });
    proj.applyDelta({
      type: 'tool-call',
      turnId: 'turn-1',
      itemId: 'manage-1',
      callId: 'manage-1',
      toolName: 'manage_task',
      input: { Action: 'list' },
      raw,
    });
    // Empty rawOutput on manage_task list is enriched from projection state
    proj.applyDelta({
      type: 'tool-result',
      turnId: 'turn-1',
      itemId: 'manage-1',
      callId: 'manage-1',
      toolName: 'manage_task',
      output: undefined,
      outcome: 'success',
      raw,
    });

    const manageRecord = buf.snapshot().baseline.find((r) => r.itemId === 'manage-1');
    expect(manageRecord?.kind).toBe('tool');
    expect(JSON.stringify(manageRecord?.tool?.output ?? {})).toContain(
      'python3 -m http.server 8346',
    );

    // Before turn-end: daemon is running; schedule is waiting with computed expectedAt
    expect(proj.snapshot().backgroundTasks).toHaveLength(1);
    expect(proj.snapshot().backgroundTasks?.[0]).toMatchObject({
      callId: 'daemon-1',
      command: 'python3 -m http.server 8346',
      isDaemon: true,
      state: 'running',
      endedAt: null,
    });
    expect(proj.snapshot().scheduledWaits?.[0]).toMatchObject({
      callId: 'sched-1',
      prompt: 'check timer',
      durationSeconds: 20,
      state: 'waiting',
      firedAt: null,
    });
    expect(proj.snapshot().scheduledWaits?.[0]?.expectedAt).not.toBeNull();

    // 2. turn-end promotes non-daemon async-1 to backgroundTasks[] and keeps daemon-1 running
    proj.applyDelta({
      type: 'turn-end',
      turnId: 'turn-1',
      itemId: 'turn-1:end',
      outcome: 'completed',
      raw,
    });
    expect(proj.snapshot().backgroundTasks).toHaveLength(2);
    expect(
      proj.snapshot().backgroundTasks?.find((t) => t.callId === 'daemon-1')?.state,
    ).toBe('running');
    expect(
      proj.snapshot().backgroundTasks?.find((t) => t.callId === 'async-1'),
    ).toMatchObject({
      callId: 'async-1',
      command: 'sleep 12; echo bg-finished',
      isDaemon: false,
      state: 'running',
    });

    // 3. Post-settle tool_call_update closes async-1 (even with generic toolName='tool' from external track)
    proj.applyPostSettleDelta({
      type: 'tool-result',
      turnId: 'external',
      itemId: 'async-1',
      callId: 'async-1',
      toolName: 'tool',
      output: { output: 'bg-finished', exit_code: 0 },
      outcome: 'success',
      raw,
    });
    expect(
      proj.snapshot().backgroundTasks?.find((t) => t.callId === 'async-1'),
    ).toMatchObject({
      state: 'exited',
      exitCode: 0,
      outputPreview: 'bg-finished',
    });
    expect(
      proj.snapshot().backgroundTasks?.find((t) => t.callId === 'async-1')?.endedAt,
    ).not.toBeNull();

    // 4. Post-settle schedule fires, then autonomous text arrives -> opens autonomous turn with reason 'timer'
    proj.applyPostSettleDelta({
      type: 'tool-result',
      turnId: 'external',
      itemId: 'sched-1',
      callId: 'sched-1',
      toolName: 'tool',
      output: undefined,
      outcome: 'success',
      raw,
    });
    expect(proj.snapshot().scheduledWaits?.[0]).toMatchObject({
      callId: 'sched-1',
      state: 'fired',
    });
    expect(proj.snapshot().scheduledWaits?.[0]?.firedAt).not.toBeNull();

    const opened = proj.applyPostSettleDelta({
      type: 'text',
      turnId: 'external',
      itemId: 'msg-auto-1',
      text: 'Timer fired, status checked.',
      raw,
    });
    expect(opened.openedAutonomousTurn).toBe(true);
    expect(proj.snapshot().turn).toMatchObject({
      status: 'inProgress',
      autonomous: true,
      wakeupReason: 'timer',
    });
    expect(proj.finalizeAutonomousTurn()).toBe(true);
    const autoTurn = proj.snapshot().turn;
    expect(autoTurn).toMatchObject({
      status: 'completed',
      autonomous: true,
      wakeupReason: 'timer',
    });
    const autoAssistant = buf
      .snapshot()
      .baseline.find((r) => r.kind === 'assistant' && r.turnId === autoTurn?.id);
    expect(autoAssistant?.complete).toBe(true);

    // 5. System stop notification closes remaining running daemon task
    proj.startTurn('turn-2', '2026-11-29T09:02:00.000Z');
    proj.applyDelta({
      type: 'text',
      turnId: 'turn-2',
      itemId: 'sys-1',
      text: 'All your subagents and background tasks have been stopped.',
      raw,
    });
    expect(
      proj.snapshot().backgroundTasks?.find((t) => t.callId === 'daemon-1')?.state,
    ).toBe('stopped');

    // 6. Quota error classifier positive + negative controls
    expect(
      detectAntigravityQuotaError(
        '⚠ Individual quota reached for this model. Resets in 1h47m',
        false,
      ),
    ).toContain('quota-exceeded');
    expect(
      detectAntigravityQuotaError(
        '⚠ Individual quota reached for this model. Resets in 1h47m',
        true,
      ),
    ).toBeNull();
    expect(
      detectAntigravityQuotaError('Here is the quota config file you asked for.', false),
    ).toBeNull();

    // 7. Process reconciliation marks running task exited once processes disappear past grace window
    const tracker = new AntigravityBackgroundTracker();
    tracker.recordToolCall(
      'bg-proc-1',
      'run_command',
      { CommandLine: 'node worker.js', IsDaemon: true },
      '/tmp',
      '2026-11-29T09:00:00.000Z',
    );
    expect(
      tracker.reconcileProcesses(
        [{ pid: 42424, command: 'node worker.js' }],
        Date.parse('2026-11-29T09:00:01.000Z'),
      ),
    ).toBe(true);
    expect(tracker.backgroundTasks[0]?.pid).toBe(42424);
    expect(tracker.reconcileProcesses([], Date.parse('2026-11-29T09:00:05.000Z'))).toBe(
      true,
    );
    expect(tracker.backgroundTasks[0]?.state).toBe('exited');
    expect(tracker.backgroundTasks[0]?.endedAt).toBe('2026-11-29T09:00:05.000Z');

    // 8. Native stream frame shedding gracefully sheds oversized backgroundTasks/scheduledWaits
    const oversizedTasks = Array.from({ length: 32 }, (_, idx) => ({
      callId: `bg-${idx}`,
      taskId: `task-${idx}`,
      command: `python3 -m http.server ${8000 + idx} ${'x'.repeat(800)}`,
      cwd: '/tmp/workspace',
      isDaemon: true,
      startedAt: '2026-11-29T09:00:00.000Z',
      state: 'running' as const,
      endedAt: null,
      exitCode: null,
      outputPath: null,
      outputPreview: 'y'.repeat(1_500),
      pid: null,
    }));
    const snap = buf.snapshot();
    const frame = controlNativeStreamFrame({
      protocol: snap.protocol,
      target: snap.target,
      registrationGeneration: snap.registrationGeneration,
      nativeId: snap.nativeId,
      generation: snap.generation,
      sequence: snap.sequence,
      status: 'live',
      reset: 'initial',
      baseline: snap.baseline,
      records: [],
      omittedRecords: 0,
      observedAt: '2026-11-29T09:00:00.000Z',
      expiresAt: '2026-11-29T09:00:05.000Z',
      pending: [],
      omittedPending: 0,
      selection: null,
      nativeSelection: null,
      backgroundTasks: oversizedTasks,
    });
    const parsedFrame = z
      .looseObject({ backgroundTasks: z.array(z.unknown()).optional() })
      .parse(JSON.parse(frame.data));
    expect((parsedFrame.backgroundTasks ?? []).length).toBeLessThan(32);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner surfaces quota failure, post-settle autonomous turn, background.stop control receipt, and stopSession cleanup', async () => {
  const f = antigravityFixture();
  const original = readFileSync(f.binPath, 'utf8');
  const patched = original.replace(
    `    if (text.includes('HOLD_FOR_CANCEL')) {`,
    `    if (text.includes('QUOTA_FAIL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ Individual quota reached. Resets in 1h47m' },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('POST_SETTLE_BG_AND_TIMER')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'bg-sleep-1',
            name: 'run_command',
            title: 'Run sleep',
            rawInput: { CommandLine: 'sleep 1; echo bg-done', WaitMsBeforeAsync: 500 },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sched-post-1',
            name: 'schedule',
            title: 'Schedule timer',
            rawInput: { DurationSeconds: 1, Prompt: 'check back' },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'bg-sleep-1',
              status: 'completed',
              rawOutput: { output: 'bg-done', exit_code: 0 },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: state.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'sched-post-1',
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
              content: { type: 'text', text: 'Autonomous wakeup completed.' },
            },
          },
        });
      }, 80);
      return;
    }
    if (text.includes('SPAWN_DAEMON_PROC')) {
      const child = Bun.spawn(['sleep', '60'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'daemon-live-1',
            name: 'run_command',
            title: 'Run sleep 60',
            rawInput: { CommandLine: 'sleep 60', IsDaemon: true, WaitMsBeforeAsync: 500 },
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
            content: { type: 'text', text: 'Started daemon pid ' + child.pid },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
  );
  expect(patched).not.toBe(original);
  writeFileSync(f.binPath, patched, 'utf8');
  chmodSync(f.binPath, 0o755);

  const errors: unknown[] = [];
  const owner = new AntigravityOwner(
    f.m,
    f.session,
    async (err) => {
      errors.push(err);
    },
    undefined,
    120,
  );
  const publisher = new ControlPublisher(f.m);
  const server = createControlServer(f.m, publisher);
  const client = createControlClient({ socket: controlSocket(f.m) });
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);
    const target = managedPeer(f.m.rcPrefix, admitted);

    // 1. Quota failure turn -> status: failed with quota-exceeded reason
    const quotaTurn = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: quotaTurn,
      nativeId: quotaTurn,
      text: 'QUOTA_FAIL',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (snap?.turn?.id === quotaTurn && snap.turn.status === 'failed') break;
      await Bun.sleep(25);
    }
    const quotaSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(quotaSnap?.turn).toMatchObject({ id: quotaTurn, status: 'failed' });
    expect(quotaSnap?.reason).toContain('quota-exceeded');

    // 2. Post-settle async command + timer + autonomous turn
    const postTurn = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: postTurn,
      nativeId: postTurn,
      text: 'POST_SETTLE_BG_AND_TIMER',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (snap?.turn?.autonomous === true && snap.turn.status === 'completed') break;
      await Bun.sleep(25);
    }
    const postNative = readControlNative(f.m, target, null);
    expect(
      postNative.backgroundTasks?.find((t) => t.callId === 'bg-sleep-1'),
    ).toMatchObject({
      state: 'exited',
      exitCode: 0,
      outputPreview: 'bg-done',
    });
    expect(
      postNative.scheduledWaits?.find((w) => w.callId === 'sched-post-1')?.state,
    ).toBe('fired');
    const finalPostSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(finalPostSnap?.turn).toMatchObject({
      autonomous: true,
      status: 'completed',
      wakeupReason: 'timer',
    });

    // 3. Live daemon process -> stopped via control client `background.stop` with receipt
    const daemonTurn = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: daemonTurn,
      nativeId: daemonTurn,
      text: 'SPAWN_DAEMON_PROC',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (snap?.turn?.id === daemonTurn && snap.turn.status === 'completed') break;
      await Bun.sleep(25);
    }
    const beforeStop = readControlNative(f.m, target, null);
    expect(
      beforeStop.backgroundTasks?.find((t) => t.callId === 'daemon-live-1')?.state,
    ).toBe('running');
    const textRecord = beforeStop.baseline.find(
      (r) => r.kind === 'assistant' && r.turnId === daemonTurn,
    );
    const pidMatch = textRecord?.text?.match(/Started daemon pid (\d+)/);
    const spawnedPid = pidMatch?.[1] ? Number.parseInt(pidMatch[1], 10) : null;
    expect(spawnedPid).not.toBeNull();

    const stopOpId = crypto.randomUUID();
    const receipt = await client['background.stop']({
      target,
      operationId: stopOpId,
      callId: 'daemon-live-1',
    });
    expect(receipt).toMatchObject({
      target,
      operationId: stopOpId,
      callId: 'daemon-live-1',
      stopped: true,
      remainingPids: [],
    });
    // Idempotent retry returns the same receipt
    const retryReceipt = await stopControlBackgroundTask(f.m, {
      target,
      operationId: stopOpId,
      callId: 'daemon-live-1',
    });
    expect(retryReceipt).toEqual(receipt);

    // Owner tick observes background-stop hint and marks task stopped
    await owner.tick();
    const afterStop = readControlNative(f.m, target, null);
    expect(
      afterStop.backgroundTasks?.find((t) => t.callId === 'daemon-live-1')?.state,
    ).toBe('stopped');

    // Verify stopSession cleans up any surviving background process cleanly
    const stopOutcome = await stopSession(f.m, admitted.name);
    expect(stopOutcome.remainingBackgroundPids ?? []).toEqual([]);
    if (spawnedPid !== null) {
      let alive = true;
      try {
        process.kill(spawnedPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
    expect(errors).toEqual([]);
  } finally {
    await client.close();
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
    await owner.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});
