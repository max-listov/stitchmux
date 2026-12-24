import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { AntigravityBackgroundWaitTracker } from '../src/agent/antigravity/backgroundWait.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { antigravityTranscriptPath } from '../src/agent/antigravity/transcript.ts';
import { loadAckedIds } from '../src/chat/ackLog.ts';
import { buildEnvelope } from '../src/chat/compose.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { appendMessageOnce, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { readContent } from '../src/content/read.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

const rawDelta = { source: 'acp' as const, type: 'session_update' };

describe('Antigravity dropped ACP tool-result reconciliation and projection cleanup', () => {
  test('tracker reconciles zombie openForegroundTools on confirmed PLANNER_RESPONSE DONE and stays fail-closed on GENERIC RUNNING or missing transcript', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stitchmux-agy-dropped-tool-'));
    try {
      const transcript = join(dir, 'transcript.jsonl');
      writeFileSync(
        transcript,
        `${JSON.stringify({ step_index: 100, type: 'USER_INPUT', status: 'DONE' })}\n`,
      );

      const tracker = new AntigravityBackgroundWaitTracker();
      tracker.beginLogicalTurn(transcript, 1_000);

      // Step 101: fast read_file receives tool-call but ACP never sends tool-result.
      tracker.observeDelta(
        {
          type: 'tool-call',
          turnId: 't1',
          itemId: 'call-read-1',
          callId: 'call-read-1',
          toolName: 'read_file',
          input: { Path: '/repo/a.ts' },
          raw: rawDelta,
        },
        1_100,
      );
      expect(tracker.hasOpenForegroundTools).toBe(true);
      expect(tracker.awaitingSettle).toBe(false);

      // Next planner steps proceed: reasoning -> invoke_subagent -> final assistant text.
      tracker.observeDelta(
        {
          type: 'reasoning',
          turnId: 't1',
          itemId: 'r1',
          text: 'Spawning workers',
          raw: rawDelta,
        },
        1_200,
      );
      tracker.observeDelta(
        {
          type: 'tool-call',
          turnId: 't1',
          itemId: 'call-sub-1',
          callId: 'call-sub-1',
          toolName: 'invoke_subagent',
          input: { TypeName: 'research', Role: 'Auditor' },
          raw: rawDelta,
        },
        1_300,
      );
      tracker.observeDelta(
        {
          type: 'tool-result',
          turnId: 't1',
          itemId: 'call-sub-1',
          callId: 'call-sub-1',
          toolName: 'invoke_subagent',
          outcome: 'success',
          output: 'Subagent started',
          raw: rawDelta,
        },
        1_400,
      );
      tracker.observeDelta(
        {
          type: 'text',
          turnId: 't1',
          itemId: 'msg-1',
          text: 'Waiting for subagents.',
          raw: rawDelta,
        },
        1_500,
      );
      // Assistant text arrived -> awaitingSettle is true so settle check can verify transcript.
      expect(tracker.awaitingSettle).toBe(true);
      expect(tracker.hasOpenForegroundTools).toBe(true);

      // Negative control 1a: transcript shows GENERIC RUNNING (real synchronous tool still running).
      appendFileSync(
        transcript,
        `${JSON.stringify({ step_index: 101, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] })}\n` +
          `${JSON.stringify({ step_index: 102, type: 'GENERIC', status: 'RUNNING', content: '' })}\n`,
      );
      expect(
        tracker.canEnterBackgroundWait({
          now: 4_000,
          settleMs: 1_500,
          hasActiveBackgroundWork: true,
          transcriptPath: transcript,
        }),
      ).toBe(false);

      // Negative control 1b: transcript ends on PLANNER_RESPONSE with pending tool_calls.
      appendFileSync(
        transcript,
        `${JSON.stringify({ step_index: 103, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] })}\n`,
      );
      expect(
        tracker.canEnterBackgroundWait({
          now: 4_000,
          settleMs: 1_500,
          hasActiveBackgroundWork: true,
          transcriptPath: transcript,
        }),
      ).toBe(false);

      // Negative control 2: transcript missing / unavailable with open foreground tools -> strictly fail-closed.
      expect(
        tracker.canEnterBackgroundWait({
          now: 4_000,
          settleMs: 1_500,
          hasActiveBackgroundWork: true,
          transcriptPath: null,
        }),
      ).toBe(false);
      expect(
        tracker.canEnterBackgroundWait({
          now: 4_000,
          settleMs: 1_500,
          hasActiveBackgroundWork: true,
          transcriptPath: join(dir, 'missing.jsonl'),
        }),
      ).toBe(false);

      // Positive control: transcript confirms terminal PLANNER_RESPONSE DONE (tool_calls: []) -> ALLOW!
      appendFileSync(
        transcript,
        `${JSON.stringify({ step_index: 104, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] })}\n`,
      );
      expect(
        tracker.canEnterBackgroundWait({
          now: 4_000,
          settleMs: 1_500,
          hasActiveBackgroundWork: true,
          transcriptPath: transcript,
        }),
      ).toBe(true);

      // Compatibility with terminal tool-call updates + subsequent tool-result (stitchkit pair):
      // never adds an already-completed tool-call to openForegroundTools.
      tracker.beginLogicalTurn(transcript, 5_000);
      tracker.observeDelta(
        {
          type: 'tool-call',
          turnId: 't2',
          itemId: 'call-fast-1',
          callId: 'call-fast-1',
          toolName: 'read_file',
          input: { Path: '/repo/fast.ts' },
          provider: {
            schemaVersion: 1,
            provider: 'acp',
            data: { status: 'completed', title: 'Read fast.ts' },
          },
          raw: rawDelta,
        },
        5_100,
      );
      expect(tracker.hasOpenForegroundTools).toBe(false);
      tracker.observeDelta(
        {
          type: 'tool-result',
          turnId: 't2',
          itemId: 'call-fast-1',
          callId: 'call-fast-1',
          toolName: 'read_file',
          outcome: 'success',
          output: 'file contents',
          raw: rawDelta,
        },
        5_110,
      );
      expect(tracker.hasOpenForegroundTools).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AntigravityProjection closes dangling running foreground tools on backgroundWait/turn-end while keeping active background run_command open and supporting terminal tool-call + tool-result pair', () => {
    const f = antigravityFixture();
    try {
      const session = {
        ...f.session,
        nativeSession: {
          runtime: 'antigravity' as const,
          id: crypto.randomUUID(),
          version: '1.5.28',
        },
      };
      const buffer = new ContentBuffer(f.m, session, crypto.randomUUID());
      const proj = new AntigravityProjection(f.m, session, buffer, crypto.randomUUID());
      proj.ready();
      proj.startTurn('turn-1', new Date().toISOString());

      // Fast read_file drops tool-result.
      proj.applyDelta({
        type: 'tool-call',
        turnId: 'turn-1',
        itemId: 'call-read-zombie',
        callId: 'call-read-zombie',
        toolName: 'read_file',
        input: { Path: '/repo/foo.ts' },
        raw: rawDelta,
      });
      // Terminal tool-call (already completed) followed by explicit tool-result (stitchkit fix compat).
      proj.applyDelta({
        type: 'tool-call',
        turnId: 'turn-1',
        itemId: 'call-fast-pair',
        callId: 'call-fast-pair',
        toolName: 'read_file',
        input: { Path: '/repo/bar.ts' },
        provider: {
          schemaVersion: 1,
          provider: 'acp',
          data: { status: 'completed', title: 'Read bar.ts' },
        },
        raw: rawDelta,
      });
      proj.applyDelta({
        type: 'tool-result',
        turnId: 'turn-1',
        itemId: 'call-fast-pair',
        callId: 'call-fast-pair',
        toolName: 'read_file',
        outcome: 'success',
        output: 'bar contents',
        raw: rawDelta,
      });
      // Real background run_command promoted to backgroundTasks.
      proj.applyDelta({
        type: 'tool-call',
        turnId: 'turn-1',
        itemId: 'call-bg-cmd',
        callId: 'call-bg-cmd',
        toolName: 'run_command',
        input: { CommandLine: 'bun run check' },
        raw: rawDelta,
      });
      proj.promoteBackgroundCommand({
        callId: 'call-bg-cmd',
        taskId: `${session.nativeSession.id}/task-1`,
        outputPath: '/tmp/task-1.log',
        nowIso: new Date().toISOString(),
      });

      expect(proj.completeTurnForBackgroundWait('turn-1')).toBe(true);
      const records = buffer.snapshot().records;

      const zombieLatest = records
        .filter((r) => r.kind === 'tool' && r.itemId === 'call-read-zombie')
        .at(-1);
      expect(zombieLatest?.complete).toBe(true);
      expect(zombieLatest?.tool).toMatchObject({
        callId: 'call-read-zombie',
        name: 'read_file',
        lifecycle: 'completed',
        outcome: 'unknown',
      });
      // Preserves original input payload across lifecycle merge.
      expect(zombieLatest?.tool?.input).toContain('/repo/foo.ts');

      // Terminal tool-call + tool-result pair ends cleanly with real output and succeeded outcome.
      const pairLatest = records
        .filter((r) => r.kind === 'tool' && r.itemId === 'call-fast-pair')
        .at(-1);
      expect(pairLatest?.tool).toMatchObject({
        callId: 'call-fast-pair',
        lifecycle: 'completed',
        outcome: 'succeeded',
        output: 'bar contents',
      });

      // Active background run_command remains running (NOT falsely closed).
      const bgLatest = records
        .filter((r) => r.kind === 'tool' && r.itemId === 'call-bg-cmd')
        .at(-1);
      expect(bgLatest?.tool?.lifecycle).toBe('running');
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  test('AntigravityOwner enters backgroundWait, closes stuck read_file in content.json, and delivers deferred mail via steerTurn despite dropped tool-result', async () => {
    const f = antigravityFixture();
    const stateFile = join(f.dir, 'acp-dropped-state.json');
    const childId = '11111111-2222-4333-8444-555555555555';
    const original = readFileSync(f.binPath, 'utf8');
    const patched = original.replace(
      `    if (text.includes('HOLD_FOR_CANCEL')) {`,
      `    if (text.includes('DROPPED_TOOL_RESULT_BG_WAIT')) {
      const statePath = ${JSON.stringify(stateFile)};
      if (!state.bgPrompts) state.bgPrompts = [];
      state.bgPrompts.push(id);
      appendFileSync(statePath, JSON.stringify({ event: 'prompt', text }) + '\\n');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_dropped_read_1',
            name: 'read_file',
            title: 'read_file',
            kind: 'read',
            status: 'in_progress',
            rawInput: { Path: '/repo/dropped.ts' },
          },
        },
      });
      // Deliberately omit tool_call_update(completed) for call_dropped_read_1!
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Launching background worker now.' },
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
            toolCallId: 'call_sub_1',
            name: 'invoke_subagent',
            title: 'invoke_subagent',
            kind: 'other',
            status: 'in_progress',
            rawInput: { TypeName: 'research', Role: 'Auditor' },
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
            toolCallId: 'call_sub_1',
            name: 'invoke_subagent',
            title: 'invoke_subagent',
            status: 'completed',
            rawOutput: 'Subagent started. conversationId: ${childId}',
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
            content: { type: 'text', text: 'Subagent launched; waiting for report.' },
          },
        },
      });
      return;
    }
    if (text.includes('STEER_AFTER_DROPPED_TOOL')) {
      const statePath = ${JSON.stringify(stateFile)};
      appendFileSync(statePath, JSON.stringify({ event: 'prompt', text }) + '\\n');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Received follow-up immediately!' },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      if (Array.isArray(state.bgPrompts)) {
        for (const parkedId of state.bgPrompts.splice(0)) {
          send({ jsonrpc: '2.0', id: parkedId, result: { stopReason: 'end_turn' } });
        }
      }
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
    );
    expect(patched).not.toBe(original);
    writeFileSync(f.binPath, patched);
    chmodSync(f.binPath, 0o755);

    const errors: unknown[] = [];
    const owner = new AntigravityOwner(
      f.m,
      f.session,
      async (error) => {
        errors.push(error);
      },
      undefined,
      120,
    );
    try {
      await owner.open();
      const admitted = owner.identity;
      await appendSession(f.m, admitted);
      await seedNativeSelection(f.m, admitted, {
        runtime: 'antigravity',
        model: { provider: 'antigravity', model: 'gemini-3-flash' },
      });

      const transcriptPath = antigravityTranscriptPath(admitted, f.m);
      if (!transcriptPath) throw new Error('expected transcriptPath');
      mkdirSync(dirname(transcriptPath), { recursive: true });
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE' })}\n`,
      );
      // Seed conversation_summaries.db with a running child subagent so subagent discovery reports
      // active background work (`state: 'working'`).
      const db = new Database(join(f.dataDir, 'conversation_summaries.db'));
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          parent_conversation_id text NOT NULL DEFAULT "",
          nesting_depth integer NOT NULL DEFAULT 1,
          agent_name text NOT NULL DEFAULT "",
          status text NOT NULL DEFAULT "",
          not_fully_idle numeric NOT NULL DEFAULT 0,
          killed numeric NOT NULL DEFAULT 0,
          step_count integer NOT NULL DEFAULT 0,
          last_modified_time datetime NOT NULL DEFAULT ""
        );
      `);
      db.query(
        `INSERT INTO conversation_summaries (
          conversation_id, parent_conversation_id, nesting_depth, agent_name,
          status, not_fully_idle, killed, step_count, last_modified_time
        ) VALUES (?1, ?2, 1, 'research', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, 2, '2026-12-10T18:13:00Z')`,
      ).run(childId, admitted.nativeSession?.id ?? '');
      db.close();

      const target = managedPeer(f.m.rcPrefix, admitted);
      const sender = {
        kind: 'cli' as const,
        source: 'stitchmux' as const,
        machine: f.m.rcPrefix,
      };
      const deliverOnce = () =>
        deliverNativeRuntimePending(
          f.m,
          admitted,
          loadLedger(f.m),
          loadCursors(f.m),
          loadAckedIds(f.m),
          false,
        );

      const m1 = buildEnvelope(sender, target, 'DROPPED_TOOL_RESULT_BG_WAIT', {
        defer: true,
      });
      await appendMessageOnce(f.m, m1);
      expect(await deliverOnce()).toBe(1);
      await owner.tick();

      // Wait until the lead has processed the ACP deltas and is working.
      let workingSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      for (let i = 0; i < 400; i++) {
        await owner.tick();
        workingSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
        if (workingSnap?.state === 'working') break;
        await Bun.sleep(25);
      }
      expect(workingSnap?.state).toBe('working');

      // While transcript.jsonl still shows GENERIC RUNNING (no terminal PLANNER_RESPONSE DONE yet),
      // owner stays strictly working even past settleMs!
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }] })}\n` +
          `${JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', content: '' })}\n`,
      );
      await Bun.sleep(200);
      await owner.tick();
      expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.state).toBe('working');

      // Now transcript.jsonl records completed steps + invoke_subagent + terminal PLANNER_RESPONSE DONE (tool_calls: []).
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'call_sub_1', name: 'invoke_subagent', args: JSON.stringify({ TypeName: 'research', Role: 'Auditor' }) }] })}\n` +
          `${JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'DONE', content: `Subagent started.\nconversationId: ${childId}` })}\n` +
          `${JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'Subagent launched; waiting for report.' })}\n`,
      );

      let parkedSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      for (let i = 0; i < 400; i++) {
        await owner.tick();
        parkedSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
        if (parkedSnap?.state === 'idle') break;
        await Bun.sleep(25);
      }
      expect(parkedSnap?.state).toBe('idle');

      // Verify content.json closed the dangling read_file (no longer stuck in lifecycle: 'running').
      const content = readContent(f.m, admitted);
      const readToolLatest = content.baseline.find(
        (r) => r.kind === 'tool' && r.itemId === 'call_dropped_read_1',
      );
      expect(readToolLatest?.complete).toBe(true);
      expect(readToolLatest?.tool?.lifecycle).toBe('completed');

      // Deferred follow-up message delivers immediately via steerTurn without cancelling subagents.
      const m2 = buildEnvelope(sender, target, 'STEER_AFTER_DROPPED_TOOL', {
        defer: true,
      });
      await appendMessageOnce(f.m, m2);
      expect(await deliverOnce()).toBe(1);
      await owner.tick();

      let finalSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      for (let i = 0; i < 400; i++) {
        await owner.tick();
        finalSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
        const events = readFileSync(stateFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) =>
            z
              .looseObject({ event: z.string(), text: z.string().optional() })
              .parse(JSON.parse(line)),
          );
        if (
          finalSnap?.state === 'idle' &&
          events.some(
            (e) => e.event === 'prompt' && e.text?.includes('STEER_AFTER_DROPPED_TOOL'),
          )
        ) {
          break;
        }
        await Bun.sleep(25);
      }
      const events = readFileSync(stateFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) =>
          z
            .looseObject({ event: z.string(), text: z.string().optional() })
            .parse(JSON.parse(line)),
        );
      expect(
        events.some(
          (e) => e.event === 'prompt' && e.text?.includes('STEER_AFTER_DROPPED_TOOL'),
        ),
      ).toBe(true);
      expect(errors).toHaveLength(0);
    } finally {
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
