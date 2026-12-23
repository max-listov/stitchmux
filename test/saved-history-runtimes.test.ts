import { expect, test } from 'bun:test';
import { buildAntigravitySavedHistory } from '../src/agent/antigravity/savedHistory.ts';
import { buildClaudeSavedHistory } from '../src/agent/claude/savedHistory.ts';
import { codexSavedHistory } from '../src/agent/codex/savedHistory.ts';
import { buildOpenCodeSavedHistory } from '../src/agent/opencode/savedHistory.ts';
import {
  baseSavedRecord,
  createSavedHistoryCollector,
} from '../src/content/savedHistoryCollector.ts';
import { CONTENT_MAX_RECORDS } from '../src/content/schema.ts';
import { RecordedNativeHistorySchema } from '../src/control/schema/native.ts';

test('antigravity savedHistory replays multi-turn replies, tool results, usage, turnModels, bindings, and skips active turn terminal', () => {
  const turn1 = '98e4ada2-11f9-445c-891a-03a24498606a';
  const turn2 = '426ee125-9d39-4850-9fb7-95e0d6dad0e9';
  const steerOp = '11111111-2222-4333-8444-555555555555';
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-21T08:36:06Z',
      content: `<USER_REQUEST>\n[application input via stitchmux/app:example@host-a · application: example · channel: relay · attributed author: human · id: ${turn1}] Hello\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-21T08:36:08Z',
      model: 'gemini-4-neon-high',
      input_tokens: 400,
      cache_read_tokens: 1600,
      output_tokens: 120,
      thinking: 'Inspecting project files',
      tool_calls: [{ id: 'call_1', name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      created_at: '2026-12-21T08:36:09Z',
      status: 'DONE',
      content: 'Created At: 2026-12-21T12:36:09+04:00\nShowing lines 1-3',
    }),
    JSON.stringify({
      step_index: 3,
      type: 'USER_INPUT',
      created_at: '2026-12-21T08:36:10Z',
      content: `<USER_REQUEST>\n[application input via stitchmux/app:example@host-a · application: example · channel: relay · attributed author: human · id: ${steerOp}] Change direction\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-21T08:36:12Z',
      model: 'gemini-4-neon-high',
      input_tokens: 200,
      cache_read_tokens: 2000,
      output_tokens: 80,
      content: 'First reply after steer',
    }),
    JSON.stringify({
      step_index: 5,
      type: 'USER_INPUT',
      created_at: '2026-12-21T09:00:00Z',
      content: `<USER_REQUEST>\n[application input via stitchmux/app:example@host-a · application: example · channel: relay · attributed author: human · id: ${turn2}] Second turn\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-21T09:00:05Z',
      model: 'gemini-4-carbon-high',
      input_tokens: 100,
      output_tokens: 50,
      content: 'In-flight reply',
    }),
  ];

  const out = RecordedNativeHistorySchema.parse(
    buildAntigravitySavedHistory(lines, {
      activeTurnId: turn2,
      steerTurns: new Map([[steerOp, turn1]]),
    }),
  );

  expect(out.bindings).toEqual([
    { messageId: turn1, turnId: turn1 },
    { messageId: `steer:${steerOp}`, turnId: turn1 },
    { messageId: turn2, turnId: turn2 },
  ]);
  expect(out.turnModels).toEqual([
    { turnId: turn1, model: 'gemini-4-neon-high', provider: 'antigravity' },
    { turnId: turn2, model: 'gemini-4-carbon-high', provider: 'antigravity' },
  ]);
  const turn1Records = out.records.filter((r) => r.turnId === turn1);
  expect(turn1Records.map((r) => r.kind)).toEqual([
    'reasoning-summary',
    'tool',
    'assistant',
    'usage',
    'terminal',
  ]);
  expect(turn1Records.find((r) => r.kind === 'tool')?.tool?.outcome).toBe('succeeded');
  expect(turn1Records.find((r) => r.kind === 'assistant')?.text).toBe(
    'First reply after steer',
  );
  const turn1Usage = JSON.parse(
    turn1Records.find((r) => r.kind === 'usage')?.text ?? '{}',
  );
  expect(turn1Usage).toMatchObject({
    scope: 'run',
    inputTokens: 4200,
    cachedInputTokens: 3600,
    outputTokens: 200,
    totalTokens: 4400,
  });
  expect(turn1Records.find((r) => r.kind === 'terminal')?.itemId).toBe(`${turn1}:end`);
  // Active turn must NOT emit a premature completed terminal.
  expect(out.records.some((r) => r.turnId === turn2 && r.kind === 'terminal')).toBe(
    false,
  );
});

test('claude savedHistory replays turns, tools, results, deduplicated usage, turnModels, and bindings cleanly', () => {
  const turn1 = '0f1be4da-372f-4731-941d-2140861664fa';
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: turn1,
      timestamp: '2026-12-21T09:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Check tests' }] },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-1',
      timestamp: '2026-12-21T09:01:02Z',
      message: {
        id: 'msg_step_1',
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 50,
          output_tokens: 40,
        },
        content: [
          { type: 'thinking', thinking: 'Running test command' },
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Bash',
            input: { command: 'bun test' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'u-res-1',
      timestamp: '2026-12-21T09:01:03Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: 'boom',
            is_error: true,
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-2-partial',
      timestamp: '2026-12-21T09:01:04Z',
      message: {
        id: 'msg_step_2',
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 120, cache_read_input_tokens: 600, output_tokens: 10 },
        content: [],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-2',
      timestamp: '2026-12-21T09:01:05Z',
      message: {
        id: 'msg_step_2',
        role: 'assistant',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 120, cache_read_input_tokens: 600, output_tokens: 30 },
        content: [{ type: 'text', text: 'Found one failing test.' }],
      },
    }),
  ];

  const out = RecordedNativeHistorySchema.parse(buildClaudeSavedHistory(lines));
  expect(out.bindings).toEqual([{ messageId: turn1, turnId: turn1 }]);
  expect(out.turnModels).toEqual([
    { turnId: turn1, model: 'claude-opus-5-5', provider: 'claude' },
  ]);
  expect(out.records.map((r) => r.kind)).toEqual([
    'reasoning-summary',
    'tool',
    'assistant',
    'usage',
    'terminal',
  ]);
  expect(out.records[1]?.tool?.outcome).toBe('failed');
  expect(out.records[1]?.tool?.output).toBe('boom');
  expect(out.records[2]?.text).toBe('Found one failing test.');
  const usage = JSON.parse(out.records[3]?.text ?? '{}');
  expect(usage).toMatchObject({
    scope: 'run',
    inputTokens: 1370,
    cachedInputTokens: 1100,
    cacheCreationInputTokens: 50,
    outputTokens: 70,
    totalTokens: 1440,
  });
  expect(out.records[4]?.itemId).toBe(`${turn1}:end`);
});

test('codex savedHistory captures turn_context models and token_count session usage', () => {
  const h = codexSavedHistory();
  const at = '2026-12-21T09:10:00.000Z';
  h.visit({
    timestamp: at,
    type: 'session_meta',
    payload: { id: 'sess-1', model_provider: 'openai' },
  });
  h.visit({
    timestamp: at,
    type: 'turn_context',
    payload: { turn_id: 'turn-1', model: 'gpt-5.4' },
  });
  h.visit({
    timestamp: at,
    type: 'event_msg',
    payload: { turn_id: 'turn-1', type: 'task_started' },
  });
  h.visit({
    timestamp: at,
    type: 'event_msg',
    payload: {
      turn_id: 'turn-1',
      type: 'item_completed',
      item: { id: 'msg-1', type: 'AgentMessage', content: [{ text: 'Done' }] },
    },
  });
  h.visit({
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 2000,
          cached_input_tokens: 1500,
          output_tokens: 150,
          total_tokens: 2150,
        },
      },
    },
  });
  h.visit({
    timestamp: at,
    type: 'event_msg',
    payload: { turn_id: 'turn-1', type: 'task_complete' },
  });
  const out = RecordedNativeHistorySchema.parse(h.read());
  expect(out.turnModels).toEqual([
    { turnId: 'turn-1', model: 'gpt-5.4', provider: 'openai' },
  ]);
  const usageRecord = out.records.find((r) => r.kind === 'usage');
  expect(usageRecord?.itemId).toBe('turn-1:usage');
  expect(JSON.parse(usageRecord?.text ?? '{}')).toMatchObject({
    scope: 'session',
    inputTokens: 2000,
    cachedInputTokens: 1500,
    outputTokens: 150,
    totalTokens: 2150,
  });
});

test('opencode savedHistory projects user bindings, tools, assistant replies, and skips active terminal', () => {
  const msg1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const out = RecordedNativeHistorySchema.parse(
    buildOpenCodeSavedHistory(
      [
        {
          turnId: 'oc-1',
          itemId: 'u-1',
          kind: 'user',
          text: `[application input via stitchmux/app:example@host-a · application: example · channel: relay · attributed author: human · id: ${msg1}] Hi`,
          omittedBytes: 0,
          images: [],
          omittedImages: 0,
          status: 'completed',
          tool: null,
        },
        {
          turnId: 'oc-1',
          itemId: 'a-1',
          kind: 'assistant',
          text: 'Hello from OpenCode',
          omittedBytes: 0,
          images: [],
          omittedImages: 0,
          status: 'completed',
          tool: null,
        },
        {
          turnId: 'oc-2',
          itemId: 'a-2',
          kind: 'assistant',
          text: 'Working...',
          omittedBytes: 0,
          images: [],
          omittedImages: 0,
          status: 'inProgress',
          tool: null,
        },
      ],
      { activeTurnId: 'oc-2', nowIso: '2026-12-21T09:15:00.000Z' },
    ),
  );
  expect(out.bindings).toEqual([{ messageId: msg1, turnId: 'oc-1' }]);
  expect(out.records.map((r) => `${r.turnId}:${r.kind}`)).toEqual([
    'oc-1:assistant',
    'oc-2:assistant',
    'oc-1:terminal',
  ]);
});

test('savedHistoryCollector evicts reasoning and tools before assistant answers when capped', () => {
  const c = createSavedHistoryCollector();
  const at = '2026-12-21T09:00:00.000Z';
  c.push({
    ...baseSavedRecord('t-1', 't-1:text', at),
    kind: 'assistant',
    operation: 'replace',
    text: 'Early answer that must survive',
    totalBytes: 30,
  });
  for (let i = 0; i < CONTENT_MAX_RECORDS + 20; i += 1) {
    c.push({
      ...baseSavedRecord('t-2', `call-${i}`, at),
      kind: 'tool',
      operation: 'lifecycle',
      status: 'completed',
      tool: {
        callId: `call-${i}`,
        name: 'read_file',
        lifecycle: 'completed',
        outcome: 'succeeded',
        exitCode: null,
      },
    });
  }
  const out = RecordedNativeHistorySchema.parse(c.read());
  expect(out.records.length).toBeLessThanOrEqual(CONTENT_MAX_RECORDS);
  expect(out.omitted).toBeGreaterThan(0);
  expect(out.records.some((r) => r.itemId === 't-1:text')).toBe(true);
});
