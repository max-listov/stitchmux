import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriver } from 'stitchkit/agent-executor/acp';
import { createStubAcpSession } from 'stitchkit/agent-executor/testing';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import {
  AntigravityToolOutputBackfill,
  canonicalToolArgs,
} from '../src/agent/antigravity/toolOutputBackfill.ts';
import { antigravityTranscriptPath } from '../src/agent/antigravity/transcript.ts';
import { readContent } from '../src/content/read.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { present, standIn } from './helpers/present.ts';

function toolCallDelta(
  turnId: string,
  callId: string,
  toolName: string,
  input: Record<string, string | number | boolean | null>,
): Extract<ExecutorDelta, { type: 'tool-call' }> {
  return {
    type: 'tool-call',
    turnId,
    itemId: `call:${callId}`,
    raw: { source: 'acp', type: 'tool_call' },
    callId,
    toolName,
    input,
  };
}

function toolResultDelta(
  turnId: string,
  callId: string,
  toolName: string,
  output?: string,
): Extract<ExecutorDelta, { type: 'tool-result' }> {
  return {
    type: 'tool-result',
    turnId,
    itemId: `result:${callId}`,
    raw: { source: 'acp', type: 'tool_call_update' },
    callId,
    toolName,
    outcome: 'success',
    ...(output === undefined ? {} : { output }),
  };
}

function transcriptEntries(lines: readonly Record<string, unknown>[]): string {
  return `${lines.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

test('AntigravityToolOutputBackfill recovers missing ACP output immediately and via delayed poll, while staying fail-closed on mismatches and pre-turn history', () => {
  const f = antigravityFixture();
  try {
    const session = {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity' as const,
        id: crypto.randomUUID(),
        version: '1.5.27',
      },
    };
    const transcriptPath = present(
      antigravityTranscriptPath(session, f.m),
      'a transcript path',
    );
    mkdirSync(dirname(transcriptPath), { recursive: true });

    // Pre-existing turn from earlier history with the exact same query as a future call.
    writeFileSync(
      transcriptPath,
      transcriptEntries([
        {
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T10:00:00Z',
          tool_calls: [
            { name: 'search_web', args: { query: JSON.stringify('same query') } },
          ],
        },
        {
          step_index: 11,
          type: 'GENERIC',
          created_at: '2026-12-09T10:00:01Z',
          content:
            'Created At: 2026-12-09T14:00:01+04:00\nCompleted At: 2026-12-09T14:00:02+04:00\nOLD RESULT FROM EARLIER TURN',
        },
      ]),
    );

    const backfill = new AntigravityToolOutputBackfill();
    backfill.seedBaseline(transcriptPath);

    // Negative control 1: pre-turn history at step <= baselineStepIndex is NEVER matched.
    backfill.recordCall(
      toolCallDelta('t1', 'call-same', 'search_web', { query: 'same query' }),
    );
    expect(
      backfill.resolveOnResult(
        toolResultDelta('t1', 'call-same', 'search_web'),
        transcriptPath,
        1_000,
      ),
    ).toBeUndefined();
    expect(backfill.hasPending()).toBe(true);

    // Negative control 2: a newer transcript pair with DIFFERENT arguments must NOT match fail-closed.
    appendFileSync(
      transcriptPath,
      transcriptEntries([
        {
          step_index: 20,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T11:00:00Z',
          tool_calls: [
            { name: 'search_web', args: { query: JSON.stringify('different query') } },
          ],
        },
        {
          step_index: 21,
          type: 'GENERIC',
          created_at: '2026-12-09T11:00:01Z',
          content: 'Created At: 2026-12-09T15:00:01+04:00\nWRONG QUERY SUMMARY',
        },
      ]),
    );
    utimesSync(
      transcriptPath,
      new Date(Date.now() + 2_000),
      new Date(Date.now() + 2_000),
    );
    expect(backfill.pollPending(transcriptPath, 2_000)).toEqual([]);

    // Positive control 1 (delayed poll): once the matching pair flushes to disk, pollPending recovers
    // it with timestamp headers stripped and clears pending.
    appendFileSync(
      transcriptPath,
      transcriptEntries([
        {
          step_index: 22,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T11:00:02Z',
          tool_calls: [
            { name: 'search_web', args: { query: JSON.stringify('same query') } },
            { name: 'run_command', args: { CommandLine: JSON.stringify('echo hi') } },
          ],
        },
        {
          step_index: 23,
          type: 'GENERIC',
          created_at: '2026-12-09T11:00:03Z',
          content:
            'Created At: 2026-12-09T15:00:03+04:00\nCompleted At: 2026-12-09T15:00:05+04:00\nThe search returned fresh song summary.\nSources:\n[1] example.org',
        },
        {
          step_index: 24,
          type: 'GENERIC',
          created_at: '2026-12-09T11:00:04Z',
          content: 'Command exited with code 0.\n\nhi',
        },
      ]),
    );
    utimesSync(
      transcriptPath,
      new Date(Date.now() + 4_000),
      new Date(Date.now() + 4_000),
    );
    const polled = backfill.pollPending(transcriptPath, 3_000);
    expect(polled).toHaveLength(1);
    expect(polled[0]).toMatchObject({
      turnId: 't1',
      callId: 'call-same',
      toolName: 'search_web',
      outcome: 'succeeded',
      output: 'The search returned fresh song summary.\nSources:\n[1] example.org',
    });
    expect(backfill.hasPending()).toBe(false);

    // Negative control 3: a second call with the same args does NOT re-claim step 23.
    backfill.recordCall(
      toolCallDelta('t1', 'call-same-2', 'search_web', { query: 'same query' }),
    );
    expect(
      backfill.resolveOnResult(
        toolResultDelta('t1', 'call-same-2', 'search_web'),
        transcriptPath,
        4_000,
      ),
    ).toBeUndefined();
    backfill.clearCall('call-same-2');

    // Positive control 2 (immediate resolve): when transcript already has the result on tool-result,
    // resolveOnResult returns it directly even if object key order differs.
    appendFileSync(
      transcriptPath,
      transcriptEntries([
        {
          step_index: 25,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T11:01:00Z',
          tool_calls: [
            {
              name: 'search_web',
              args: {
                domain: JSON.stringify('example.com'),
                query: JSON.stringify('key order'),
              },
            },
          ],
        },
        {
          step_index: 26,
          type: 'GENERIC',
          created_at: '2026-12-09T11:01:01Z',
          content: 'Completed At: 2026-12-09T15:01:02+04:00\nImmediate summary',
        },
      ]),
    );
    backfill.recordCall(
      toolCallDelta('t1', 'call-immediate', 'search_web', {
        query: 'key order',
        domain: 'example.com',
      }),
    );
    expect(
      backfill.resolveOnResult(
        toolResultDelta('t1', 'call-immediate', 'search_web'),
        transcriptPath,
        5_000,
      ),
    ).toBe('Immediate summary');
    expect(backfill.hasPending()).toBe(false);

    // Negative control 4: non-empty ACP output is NEVER overridden and never queues pending work.
    backfill.recordCall(
      toolCallDelta('t1', 'call-acp-ok', 'run_command', { CommandLine: 'echo hi' }),
    );
    expect(
      backfill.resolveOnResult(
        toolResultDelta('t1', 'call-acp-ok', 'run_command', 'native ACP stdout'),
        transcriptPath,
        6_000,
      ),
    ).toBeUndefined();
    expect(backfill.hasPending()).toBe(false);

    // Negative control 5: missing/unreadable transcript fails softly without throwing.
    backfill.recordCall(
      toolCallDelta('t1', 'call-missing', 'search_web', { query: 'x' }),
    );
    expect(
      backfill.resolveOnResult(
        toolResultDelta('t1', 'call-missing', 'search_web'),
        '/nonexistent/path/transcript.jsonl',
        7_000,
      ),
    ).toBeUndefined();
    expect(canonicalToolArgs({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner backfills missing search_web output into live content.json while preserving non-empty ACP outputs', async () => {
  const f = antigravityFixture();
  const threadId = f.session.nativeSession?.id ?? crypto.randomUUID();
  const session = {
    ...f.session,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity' as const, id: threadId, version: '1.5.27' },
  };
  await appendSession(f.m, session);
  const transcriptPath = present(
    antigravityTranscriptPath(session, f.m),
    'a transcript path',
  );
  mkdirSync(dirname(transcriptPath), { recursive: true });
  writeFileSync(transcriptPath, '');

  const stubSession = createStubAcpSession({
    nativeThreadId: threadId,
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [] },
      { id: 'mode', category: 'mode', currentValue: 'default', options: [] },
    ],
    startTurn: async ({ turnId }) => {
      async function* deltas(): AsyncGenerator<ExecutorDelta> {
        yield toolCallDelta(turnId, 'call-web-1', 'search_web', {
          query: 'track lyrics',
        });
        yield toolCallDelta(turnId, 'call-cmd-1', 'run_command', {
          CommandLine: 'echo native',
        });
        // ACP omits rawOutput for search_web and emits it before transcript.jsonl flushes.
        yield toolResultDelta(turnId, 'call-web-1', 'search_web');
        // ACP includes rawOutput for run_command — must remain intact.
        yield toolResultDelta(
          turnId,
          'call-cmd-1',
          'run_command',
          'ACP native command output',
        );
        // Now agy flushes transcript.jsonl before turn-end.
        writeFileSync(
          transcriptPath,
          transcriptEntries([
            {
              step_index: 5,
              type: 'PLANNER_RESPONSE',
              created_at: '2026-12-09T13:27:28Z',
              tool_calls: [
                { name: 'search_web', args: { query: JSON.stringify('track lyrics') } },
                {
                  name: 'run_command',
                  args: { CommandLine: JSON.stringify('echo native') },
                },
              ],
            },
            {
              step_index: 6,
              type: 'GENERIC',
              created_at: '2026-12-09T13:27:45Z',
              content:
                'Created At: 2026-12-09T17:27:45+04:00\nCompleted At: 2026-12-09T17:27:51+04:00\nThe search returned the matched track summary.',
            },
            {
              step_index: 7,
              type: 'GENERIC',
              created_at: '2026-12-09T13:27:46Z',
              content: 'Transcript copy that must not override ACP output',
            },
          ]),
        );
        yield {
          type: 'turn-end',
          turnId,
          itemId: `${turnId}:end`,
          raw: { source: 'acp', type: 'turn-end' },
          outcome: 'completed',
        };
      }
      return {
        turnId,
        deltas: deltas(),
        interrupt: async () => undefined,
        respond: async () => undefined,
      };
    },
  });

  const owner = new AntigravityOwner(
    f.m,
    session,
    async () => undefined,
    () =>
      standIn<AcpDriver>({
        open: async () => stubSession,
      }),
  );

  try {
    await owner.open();
    const admitted = owner.identity;
    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turnId,
      nativeId: turnId,
      text: 'find the track',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      await owner.tick();
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (snap?.turn?.id === turnId && snap.turn.status === 'completed') break;
      await Bun.sleep(25);
    }

    const initial = readContent(f.m, admitted);
    const full = readContent(f.m, admitted, {
      generation: initial.generation,
      sequence: 0,
    });
    const webRecords = full.records.filter(
      (r) => r.kind === 'tool' && r.tool?.callId === 'call-web-1',
    );
    const cmdRecords = full.records.filter(
      (r) => r.kind === 'tool' && r.tool?.callId === 'call-cmd-1',
    );
    expect(webRecords.length).toBeGreaterThanOrEqual(2);
    expect(webRecords.at(-1)?.tool?.output).toBe(
      'The search returned the matched track summary.',
    );
    expect(cmdRecords.at(-1)?.tool?.output).toBe('ACP native command output');
    const webBaseline = initial.baseline.find(
      (r) => r.kind === 'tool' && r.tool?.callId === 'call-web-1',
    );
    expect(webBaseline?.tool?.output).toBe(
      'The search returned the matched track summary.',
    );
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
