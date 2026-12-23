import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAntigravityTranscript } from '../src/agent/antigravity/transcript.ts';
import { TranscriptCompactionSchema, TranscriptMessageSchema } from '../src/client.ts';

describe('Antigravity CHECKPOINT compaction metrics and PLANNER_RESPONSE usage', () => {
  test('auto-compaction CHECKPOINT -> tool-only PLANNER_RESPONSE preserves post-compaction usage once and fills compaction metrics', () => {
    const lines = [
      JSON.stringify({
        step_index: 3390,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: 'tool output',
      }),
      JSON.stringify({
        step_index: 3391,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        input_tokens: 2080,
        cache_read_tokens: 511946,
        output_tokens: 4907,
        content: '# Compaction summary',
      }),
      JSON.stringify({
        step_index: 3392,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:46Z',
        input_tokens: 24954,
        cache_read_tokens: 20618,
        output_tokens: 312,
        thinking: 'Checking state after compaction',
        tool_calls: [
          {
            id: 'call-1',
            name: 'read_file',
            args: JSON.stringify({ Path: '/repo/a.ts' }),
          },
          {
            id: 'call-2',
            name: 'read_file',
            args: JSON.stringify({ Path: '/repo/b.ts' }),
          },
        ],
      }),
    ];

    const parsed = parseAntigravityTranscript(lines, 1);
    for (const msg of parsed) {
      expect(() => TranscriptMessageSchema.parse(msg)).not.toThrow();
    }

    const checkpoint = parsed.find((m) => m.rawType === 'CHECKPOINT');
    const expectedCompaction = {
      stepsSummarized: 3391,
      beforeTokens: 514026,
      afterTokens: 45572,
      summaryTokens: 4907,
      durationMs: 45000,
    };
    expect(checkpoint?.compaction).toEqual(expectedCompaction);
    expect(TranscriptCompactionSchema.parse(checkpoint?.compaction)).toEqual(
      expectedCompaction,
    );

    const thinking = parsed.find((m) => m.kind === 'thinking');
    const calls = parsed.filter((m) => m.kind === 'tool_call');
    expect(calls).toHaveLength(2);
    expect(thinking?.usage).toBeNull();
    // Usage attaches once to the first tool_call and is never duplicated onto sibling tool calls.
    expect(calls[0]?.usage).toEqual({
      inputTokens: 24954,
      outputTokens: 312,
      cacheReadTokens: 20618,
      cacheCreationTokens: 0,
    });
    expect(calls[1]?.usage).toBeNull();
  });

  test('manual /compact CHECKPOINT -> USER_INPUT -> PLANNER_RESPONSE keeps durationMs null across idle wait and keeps usage on text message', () => {
    const lines = [
      JSON.stringify({
        step_index: 955,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-09T13:55:04Z',
        input_tokens: 3168,
        cache_read_tokens: 511650,
        output_tokens: 5763,
        content: '# First checkpoint',
      }),
      JSON.stringify({
        step_index: 956,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T13:55:48Z',
        input_tokens: 8834,
        cache_read_tokens: 17788,
        output_tokens: 499,
        thinking: 'Only thinking step',
      }),
      JSON.stringify({
        step_index: 1562,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-09T18:30:38Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1563,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-09T18:30:38Z',
        input_tokens: 2281,
        cache_read_tokens: 508761,
        output_tokens: 4489,
        content: '# Manual checkpoint',
      }),
      // User returns 41 minutes later.
      JSON.stringify({
        step_index: 1564,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-09T19:11:57Z',
        content: '<USER_REQUEST>\nContinue working\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1565,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T19:11:58Z',
        input_tokens: 11304,
        cache_read_tokens: 15738,
        output_tokens: 453,
        tool_calls: [{ id: 'call-after', name: 'read_file', args: '{}' }],
        content: 'Continuing now.',
      }),
    ];

    const parsed = parseAntigravityTranscript(lines, 1);
    const checkpoints = parsed.filter((m) => m.rawType === 'CHECKPOINT');
    expect(checkpoints).toHaveLength(2);

    // First checkpoint: immediate thinking-only PLANNER_RESPONSE attaches usage to thinking.
    expect(checkpoints[0]?.compaction).toEqual({
      stepsSummarized: 955,
      beforeTokens: 514818,
      afterTokens: 26622,
      summaryTokens: 5763,
      durationMs: 44000,
    });
    const firstThinking = parsed.find((m) => m.id === 'agy-956:thinking');
    expect(firstThinking?.usage).toEqual({
      inputTokens: 8834,
      outputTokens: 499,
      cacheReadTokens: 17788,
      cacheCreationTokens: 0,
    });

    // Second checkpoint: intervening USER_INPUT keeps durationMs null (never 41 minutes),
    // while stepsSummarized counts steps strictly between step 955 and step 1563, and afterTokens
    // reflects the next PLANNER_RESPONSE.
    expect(checkpoints[1]?.compaction).toEqual({
      stepsSummarized: 607,
      beforeTokens: 511042,
      afterTokens: 27042,
      summaryTokens: 4489,
      durationMs: null,
    });

    // Text-bearing PLANNER_RESPONSE keeps usage on kind='message' only (not duplicated on tool_call).
    const callAfter = parsed.find((m) => m.id === 'call-after');
    const textAfter = parsed.find((m) => m.id === 'agy-1565:text');
    expect(callAfter?.usage).toBeNull();
    expect(textAfter?.usage).toEqual({
      inputTokens: 11304,
      outputTokens: 453,
      cacheReadTokens: 15738,
      cacheCreationTokens: 0,
    });
  });

  test('sliced windows resolve prior checkpoint from managed file and fail closed when boundary is unobserved or checkpoint is unfinished', () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-ckpt-'));
    try {
      const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const logsDir = join(root, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const transcriptPath = join(logsDir, 'transcript.jsonl');

      const allLines = [
        JSON.stringify({
          step_index: 2463,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-10T09:50:53Z',
          input_tokens: 2889,
          cache_read_tokens: 511717,
          output_tokens: 5898,
          content: '# Earlier checkpoint outside tail window',
        }),
        JSON.stringify({
          step_index: 2887,
          source: 'SYSTEM',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-10T10:48:16Z',
          content: 'done',
        }),
        JSON.stringify({
          step_index: 2888,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-10T10:48:17Z',
          input_tokens: 3905,
          cache_read_tokens: 509979,
          output_tokens: 5903,
          content: '# Latest checkpoint inside tail window',
        }),
        JSON.stringify({
          step_index: 2889,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-10T10:49:02Z',
          input_tokens: 36392,
          cache_read_tokens: 0,
          output_tokens: 518,
          tool_calls: [{ id: 'call-tail', name: 'read_file', args: '{}' }],
        }),
      ];
      writeFileSync(transcriptPath, `${allLines.join('\n')}\n`);

      // Positive control: sliced window starting at line 2 with source.path recovers step 2463.
      const tailSlice = allLines.slice(1);
      const withPath = parseAntigravityTranscript(tailSlice, 2, undefined, undefined, 2, {
        path: transcriptPath,
      });
      const tailCkpt = withPath.find((m) => m.id === 'agy-2888');
      expect(tailCkpt?.compaction).toEqual({
        stepsSummarized: 424,
        beforeTokens: 513884,
        afterTokens: 36392,
        summaryTokens: 5903,
        durationMs: 45000,
      });

      // Negative control 1: sliced window WITHOUT source.path never fabricates stepsSummarized = 2888.
      const withoutPath = parseAntigravityTranscript(
        tailSlice,
        2,
        undefined,
        undefined,
        2,
      );
      expect(withoutPath.find((m) => m.id === 'agy-2888')?.compaction).toEqual({
        stepsSummarized: null,
        beforeTokens: 513884,
        afterTokens: 36392,
        summaryTokens: 5903,
        durationMs: 45000,
      });

      // Negative control 2: symlinked transcript path is rejected fail-closed (stepsSummarized: null).
      const symlinkPath = join(root, 'linked-transcript.jsonl');
      symlinkSync(transcriptPath, symlinkPath);
      const withSymlink = parseAntigravityTranscript(
        tailSlice,
        2,
        undefined,
        undefined,
        2,
        {
          path: symlinkPath,
        },
      );
      expect(
        withSymlink.find((m) => m.id === 'agy-2888')?.compaction?.stepsSummarized,
      ).toBeNull();

      // Negative control 3: trailing completed CHECKPOINT without next turn and RUNNING CHECKPOINT
      // leave unobserved fields null (never zero).
      const trailing = parseAntigravityTranscript(
        [
          JSON.stringify({
            step_index: 50,
            source: 'SYSTEM',
            type: 'CHECKPOINT',
            status: 'DONE',
            created_at: '2026-12-10T11:00:00Z',
            input_tokens: 1000,
            cache_read_tokens: 499000,
            output_tokens: 4000,
            content: '# Trailing done checkpoint',
          }),
          JSON.stringify({
            step_index: 51,
            source: 'SYSTEM',
            type: 'CHECKPOINT',
            status: 'RUNNING',
            created_at: '2026-12-10T11:05:00Z',
            content: '',
          }),
        ],
        1,
      );
      expect(trailing[0]?.compaction).toEqual({
        stepsSummarized: 50,
        beforeTokens: 500000,
        afterTokens: null,
        summaryTokens: 4000,
        durationMs: null,
      });
      expect(trailing[1]?.compaction).toEqual({
        stepsSummarized: 0,
        beforeTokens: null,
        afterTokens: null,
        summaryTokens: null,
        durationMs: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
