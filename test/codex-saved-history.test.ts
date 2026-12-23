import { expect, test } from 'bun:test';
import { codexSavedHistory } from '../src/agent/codex/savedHistory.ts';
import { ContentRecordSchema } from '../src/content/schema.ts';

test('recorded items keep turn and tool identity and omit private reasoning and service initialization', () => {
  const h = codexSavedHistory();
  const event = (turn_id: string, type: string, item?: unknown) =>
    h.visit({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: { turn_id, type, item },
    });
  for (const turn of ['bootstrap', 'human']) {
    event(turn, 'task_started');
    event(turn, 'item_completed', {
      id: `u-${turn}`,
      type: 'UserMessage',
      client_id: turn,
      content: [
        {
          text:
            turn === 'bootstrap'
              ? 'Initialize this managed session. Reply READY briefly, without using tools or contacting other sessions.'
              : 'Reply READY',
        },
      ],
    });
    event(turn, 'item_completed', {
      id: `a-${turn}`,
      type: 'AgentMessage',
      content: [{ text: 'READY' }],
    });
    event(turn, 'item_completed', {
      id: `t-${turn}`,
      type: 'ImageView',
      path: '/not-opened',
    });
    event(turn, 'item_completed', {
      id: `r-${turn}`,
      type: 'Reasoning',
      content: [{ text: 'secret' }],
    });
    event(turn, 'task_complete');
  }
  const out = h.read();
  expect(out.bindings).toEqual([{ messageId: 'human', turnId: 'human' }]);
  expect(out.records.map((r) => ContentRecordSchema.parse(r).itemId)).toEqual([
    'a-human',
    't-human',
    'terminal:human',
  ]);
  expect(out.records[0]?.text).toBe('READY');
  expect(out.records[1]?.tool?.outcome).toBe('unknown');
  expect(JSON.stringify(out)).not.toContain('secret');
});
