import { expect, test } from 'bun:test';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import {
  CODEX_CONTENT_METHODS,
  observeCodexContent,
} from '../src/agent/codex/content.ts';
import { OpenCodeContentObserver } from '../src/agent/opencode/content.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { contentFrame } from '../src/content/read.ts';
import {
  CONTENT_FILE_MAX_BYTES,
  CONTENT_ITEM_BYTES,
  CONTENT_MAX_RECORDS,
  ContentSnapshotSchema,
} from '../src/content/schema.ts';
import { present, standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

function fixture() {
  const m = makeMachine({ rcPrefix: 'host-a' });
  const s = makeSession({
    agent: 'codex',
    runtime: 'app-server',
    registrationGeneration: crypto.randomUUID(),
  });
  const generation = crypto.randomUUID();
  return { m, s, generation, buffer: new ContentBuffer(m, s, generation) };
}

test('content append offsets preserve UTF-8 and answers beyond the old tail', () => {
  const { buffer, generation } = fixture();
  buffer.text('assistant', 'turn-a', 'item-a', '', 'replace');
  const cursor = { generation, sequence: buffer.snapshot().sequence };
  const expected = 'A🙂漢字'.repeat(1500);
  for (let i = 0; i < 1500; i++)
    buffer.text('assistant', 'turn-a', 'item-a', 'A🙂漢字', 'append');
  const live = contentFrame(buffer.snapshot(), cursor);
  expect(live.reset).toBe('gap');
  expect(live.baseline[0]?.text).toBe(expected);
  expect(live.baseline[0]?.totalBytes).toBe(Buffer.byteLength(expected));
  buffer.text('assistant', 'turn-a', 'item-a', expected, 'replace', true);
  const final = buffer.snapshot().baseline[0];
  expect(final).toMatchObject({
    complete: true,
    offsetBytes: 0,
    omittedBytes: 0,
    prefixKnown: true,
  });
  expect(final?.text).toBe(expected);
  expect(
    Buffer.byteLength(JSON.stringify(ContentSnapshotSchema.parse(buffer.snapshot()))),
  ).toBeLessThan(CONTENT_FILE_MAX_BYTES);
});

test('split surrogate pairs and completed replacements never double-append', () => {
  const { buffer } = fixture();
  buffer.text('assistant', 't', 'i', '', 'replace');
  buffer.text('assistant', 't', 'i', '\ud83d', 'append');
  buffer.text('assistant', 't', 'i', '\ude42', 'append');
  expect(buffer.snapshot().baseline[0]).toMatchObject({ text: '🙂', totalBytes: 4 });
  buffer.text('assistant', 't', 'i', '🙂', 'replace', true);
  const sequence = buffer.snapshot().sequence;
  buffer.text('assistant', 't', 'i', '🙂', 'replace', true);
  buffer.text('assistant', 't', 'i', 'late', 'append');
  buffer.text('assistant', 't', 'i', 'late stale started event', 'replace');
  expect(buffer.snapshot().sequence).toBe(sequence);
  expect(buffer.snapshot().baseline[0]?.text).toBe('🙂');
});

test('large output is explicitly truncated while terminal and requests survive a burst', () => {
  const { buffer, generation } = fixture();
  buffer.lifecycle('request', null, 'request-a', 'requested');
  buffer.lifecycle('terminal', 'prior', 'terminal-a', 'completed');
  for (let i = 0; i < 1000; i++)
    buffer.text('assistant', 'active', 'long', 'x'.repeat(1024), 'append');
  const snapshot = ContentSnapshotSchema.parse(buffer.snapshot());
  expect(snapshot.records.length).toBeLessThanOrEqual(CONTENT_MAX_RECORDS);
  expect(snapshot.baseline.some((item) => item.itemId === 'request-a')).toBe(true);
  expect(snapshot.baseline.some((item) => item.itemId === 'terminal-a')).toBe(true);
  const long = snapshot.baseline.find((item) => item.itemId === 'long');
  expect(Buffer.byteLength(long?.text ?? '')).toBe(CONTENT_ITEM_BYTES);
  expect(long?.omittedBytes).toBe(1024 * 1000 - CONTENT_ITEM_BYTES);
  expect(long?.complete).toBe(false);
  expect(long?.prefixKnown).toBe(false);
  expect(contentFrame(snapshot, { generation, sequence: 0 }).reset).toBe('gap');
  expect(
    contentFrame(snapshot, { generation: crypto.randomUUID(), sequence: 0 }).reset,
  ).toBe('generation');
  expect(
    contentFrame(snapshot, { generation, sequence: snapshot.sequence }).records,
  ).toEqual([]);
  expect(
    contentFrame(snapshot, { generation, sequence: snapshot.sequence + 1 }).reset,
  ).toBe('gap');
  buffer.resetContext();
  expect(
    contentFrame(buffer.snapshot(), { generation, sequence: snapshot.sequence }).reset,
  ).toBe('context');
});

test('truncated completed text rejects late deltas and stale started events', () => {
  const { buffer } = fixture();
  const text = '🙂'.repeat(20_000);
  buffer.text('assistant', 't', 'large', text, 'replace', true);
  const final = buffer.snapshot();
  expect(final.baseline[0]).toMatchObject({
    complete: false,
    totalBytes: 80_000,
    omittedBytes: 80_000 - CONTENT_ITEM_BYTES,
  });
  buffer.text('assistant', 't', 'large', 'LATE', 'append');
  buffer.text('assistant', 't', 'large', 'stale started', 'replace');
  expect(buffer.snapshot()).toEqual(final);
});

test('Codex allows assistant and explicit summary content but no private reasoning or tool output', () => {
  const { s, buffer } = fixture();
  const params = { threadId: s.uuid, turnId: 't', itemId: 'i', delta: 'PRIVATE_CANARY' };
  for (const method of [
    'item/reasoning/textDelta',
    'item/commandExecution/outputDelta',
    'item/fileChange/outputDelta',
  ])
    observeCodexContent(buffer, s.uuid, { method, params });
  observeCodexContent(buffer, s.uuid, {
    method: 'item/completed',
    params: {
      threadId: s.uuid,
      turnId: 't',
      item: { type: 'reasoning', id: 'hidden', text: 'PRIVATE_CANARY' },
    },
  });
  expect(buffer.snapshot().sequence).toBe(0);
  observeCodexContent(buffer, s.uuid, {
    method: 'item/agentMessage/delta',
    params: { ...params, delta: 'hello' },
  });
  observeCodexContent(buffer, s.uuid, {
    method: 'item/reasoning/summaryTextDelta',
    params: { ...params, delta: 'public summary', summaryIndex: 0 },
  });
  observeCodexContent(buffer, s.uuid, {
    method: 'item/agentMessage/delta',
    params: { ...params, threadId: crypto.randomUUID() },
  });
  expect(JSON.stringify(buffer.snapshot())).not.toContain('PRIVATE_CANARY');
  expect(buffer.snapshot().baseline.map((item) => item.kind)).toEqual([
    'assistant',
    'reasoning-summary',
  ]);
});

test('OpenCode only streams known assistant text parts and correlated native completion', () => {
  const { buffer } = fixture();
  const observer = new OpenCodeContentObserver(buffer, 'ses_a');
  observer.message({
    id: 'msg_a',
    sessionID: 'ses_a',
    role: 'assistant',
    parentID: 'msg_user',
    time: { created: 1 },
  });
  observer.part({
    id: 'reasoning',
    messageID: 'msg_a',
    sessionID: 'ses_a',
    type: 'reasoning',
    text: 'PRIVATE_CANARY',
  });
  observer.event({
    type: 'message.part.delta',
    properties: {
      sessionID: 'ses_a',
      messageID: 'msg_a',
      partID: 'reasoning',
      field: 'text',
      delta: 'PRIVATE_CANARY',
    },
  });
  observer.part({
    id: 'text',
    messageID: 'msg_a',
    sessionID: 'ses_a',
    type: 'text',
    text: '',
  });
  observer.event({
    type: 'message.part.delta',
    properties: {
      sessionID: 'ses_a',
      messageID: 'msg_a',
      partID: 'text',
      field: 'text',
      delta: 'hello',
    },
  });
  observer.message({
    id: 'msg_a',
    sessionID: 'ses_a',
    role: 'assistant',
    parentID: 'msg_user',
    time: { created: 1, completed: 2 },
    finish: 'tool-calls',
  });
  expect(buffer.snapshot().baseline.some((item) => item.kind === 'terminal')).toBe(false);
  observer.message({
    id: 'msg_a',
    sessionID: 'ses_a',
    role: 'assistant',
    parentID: 'msg_user',
    time: { created: 1, completed: 2 },
    finish: 'stop',
  });
  expect(buffer.snapshot().baseline.find((item) => item.itemId === 'text')?.text).toBe(
    'hello',
  );
  expect(buffer.snapshot().baseline.at(-1)).toMatchObject({
    kind: 'terminal',
    turnId: 'msg_user',
    status: 'completed',
  });
  expect(JSON.stringify(buffer.snapshot())).not.toContain('PRIVATE_CANARY');
});

test('Codex native Plan deltas reconcile to the authoritative completed plan', () => {
  const { s, buffer } = fixture();
  expect(CODEX_CONTENT_METHODS.has('item/plan/delta')).toBe(true);
  const params = { threadId: s.uuid, turnId: 'plan-turn', itemId: 'plan-item' };
  observeCodexContent(buffer, s.uuid, {
    method: 'item/plan/delta',
    params: { ...params, delta: 'Draft plan' },
  });
  expect(buffer.snapshot().baseline[0]?.text).toBe('Draft plan');
  const completed = {
    threadId: s.uuid,
    turnId: 'plan-turn',
    item: { type: 'plan', id: 'plan-item', text: 'Final plan' },
  };
  observeCodexContent(buffer, s.uuid, { method: 'item/completed', params: completed });
  expect(buffer.snapshot().baseline[0]).toMatchObject({
    kind: 'assistant',
    text: 'Final plan',
    complete: true,
  });
  const sequence = buffer.snapshot().sequence;
  observeCodexContent(buffer, s.uuid, { method: 'item/completed', params: completed });
  observeCodexContent(buffer, s.uuid, {
    method: 'item/plan/delta',
    params: { ...params, delta: 'late' },
  });
  expect(buffer.snapshot().sequence).toBe(sequence);
});

test('ContentBuffer.completeText finalizes open streaming text and preserves honest false on truncated baselines', () => {
  const { buffer } = fixture();
  buffer.text('assistant', 't1', 't1:msg', 'hello ', 'append');
  buffer.text('assistant', 't1', 't1:msg', 'world', 'append');
  expect(buffer.snapshot().baseline[0]).toMatchObject({
    itemId: 't1:msg',
    text: 'hello world',
    prefixKnown: true,
    omittedBytes: 0,
    complete: false,
  });

  buffer.completeText('t1');
  const afterComplete = buffer.snapshot();
  expect(afterComplete.baseline[0]).toMatchObject({
    itemId: 't1:msg',
    text: 'hello world',
    prefixKnown: true,
    omittedBytes: 0,
    complete: true,
  });
  expect(afterComplete.records.at(-1)).toMatchObject({
    itemId: 't1:msg',
    operation: 'append',
    text: '',
    complete: true,
  });
  // Idempotent on repeat and rejects late deltas after completion.
  const seq = afterComplete.sequence;
  buffer.completeText('t1');
  buffer.text('assistant', 't1', 't1:msg', ' late', 'append');
  expect(buffer.snapshot().sequence).toBe(seq);

  // Truncated baseline keeps complete: false honestly, yet marks stream terminal against late deltas.
  for (let i = 0; i < 1000; i++) {
    buffer.text('assistant', 't2', 't2:long', 'x'.repeat(1024), 'append');
  }
  buffer.completeText('t2');
  const truncated = buffer.snapshot();
  const longBaseline = truncated.baseline.find((item) => item.itemId === 't2:long');
  expect(longBaseline?.omittedBytes).toBeGreaterThan(0);
  expect(longBaseline?.prefixKnown).toBe(false);
  expect(longBaseline?.complete).toBe(false);
  const seq2 = truncated.sequence;
  buffer.completeText('t2');
  buffer.text('assistant', 't2', 't2:long', 'late', 'append');
  expect(buffer.snapshot().sequence).toBe(seq2);
});

test('AntigravityProjection and ClaudeNativeProjection finalize assistant items on completed turn-end but not on failed/interrupted', () => {
  const m = makeMachine({ rcPrefix: 'host-a' });
  const gen = crypto.randomUUID();
  const agySession = makeSession({
    name: 'agy-complete',
    agent: 'antigravity',
    runtime: 'native',
    registrationGeneration: gen,
    nativeSession: {
      runtime: 'antigravity',
      id: '11111111-1111-4111-8111-111111111111',
      version: '1.5.19',
    },
  });
  const agyBuf = new ContentBuffer(m, agySession, gen);
  const agyProj = new AntigravityProjection(
    m,
    {
      ...agySession,
      nativeSession: present(agySession.nativeSession, 'a session'),
    },
    agyBuf,
    gen,
  );
  const raw = { source: 'acp', type: 'agent_message_chunk' };

  agyProj.startTurn('turn-ok', new Date().toISOString());
  agyProj.applyDelta({
    type: 'text',
    turnId: 'turn-ok',
    itemId: 'message:1',
    text: 'first',
    raw,
  });
  agyProj.applyDelta({
    type: 'tool-call',
    turnId: 'turn-ok',
    itemId: 'call:1',
    callId: 'c1',
    toolName: 'read_file',
    input: { Path: '/tmp/a' },
    raw: { source: 'acp', type: 'tool_call' },
  });
  // Previous segment finalized as soon as tool call began.
  expect(
    agyBuf.snapshot().baseline.find((r) => r.itemId === 'turn-ok:message:1')?.complete,
  ).toBe(true);
  agyProj.applyDelta({
    type: 'tool-result',
    turnId: 'turn-ok',
    itemId: 'result:1',
    callId: 'c1',
    toolName: 'read_file',
    outcome: 'success',
    output: 'ok',
    raw: { source: 'acp', type: 'tool_call_update' },
  });
  agyProj.applyDelta({
    type: 'text',
    turnId: 'turn-ok',
    itemId: 'message:3',
    text: 'final',
    raw,
  });
  expect(
    agyBuf.snapshot().baseline.find((r) => r.itemId === 'turn-ok:message:3')?.complete,
  ).toBe(false);
  agyProj.applyDelta({
    type: 'turn-end',
    turnId: 'turn-ok',
    itemId: 'end',
    outcome: 'completed',
    raw: { source: 'acp', type: 'turn_end' },
  });
  const okAssistants = agyBuf
    .snapshot()
    .baseline.filter((r) => r.kind === 'assistant' && r.turnId === 'turn-ok');
  expect(
    okAssistants.map((r) => ({ id: r.itemId, complete: r.complete, text: r.text })),
  ).toEqual([
    { id: 'turn-ok:message:1', complete: true, text: 'first' },
    { id: 'turn-ok:message:3', complete: true, text: 'final' },
  ]);

  // Negative control: interrupted turn leaves its active streaming assistant item complete: false.
  agyProj.startTurn('turn-int', new Date().toISOString());
  agyProj.applyDelta({
    type: 'text',
    turnId: 'turn-int',
    itemId: 'message:1',
    text: 'partial',
    raw,
  });
  agyProj.applyDelta({
    type: 'turn-end',
    turnId: 'turn-int',
    itemId: 'end',
    outcome: 'interrupted',
    raw: { source: 'acp', type: 'turn_end' },
  });
  expect(
    agyBuf.snapshot().baseline.find((r) => r.itemId === 'turn-int:message:1')?.complete,
  ).toBe(false);

  // Same defect class in ClaudeNativeProjection: completed turn finalizes text, failed does not.
  const claudeSession = makeSession({
    name: 'claude-complete',
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: gen,
  });
  const claudeBuf = new ContentBuffer(m, claudeSession, gen);
  const claudeProj = new ClaudeNativeProjection();
  claudeProj.content = standIn({ buffer: claudeBuf, publish: () => undefined });
  claudeProj.turnId = 'c-ok';
  claudeProj.applyDelta({ type: 'text', turnId: 'c-ok', itemId: 't', text: 'done', raw });
  expect(
    claudeBuf.snapshot().baseline.find((r) => r.itemId === 'c-ok:text')?.complete,
  ).toBe(false);
  claudeProj.applyDelta({
    type: 'turn-end',
    turnId: 'c-ok',
    itemId: 'end',
    outcome: 'completed',
    raw,
  });
  expect(
    claudeBuf.snapshot().baseline.find((r) => r.itemId === 'c-ok:text')?.complete,
  ).toBe(true);

  claudeProj.turnId = 'c-fail';
  claudeProj.applyDelta({
    type: 'text',
    turnId: 'c-fail',
    itemId: 't',
    text: 'cut',
    raw,
  });
  claudeProj.applyDelta({
    type: 'turn-end',
    turnId: 'c-fail',
    itemId: 'end',
    outcome: 'failed',
    raw,
  });
  expect(
    claudeBuf.snapshot().baseline.find((r) => r.itemId === 'c-fail:text')?.complete,
  ).toBe(false);
});

test('a failed OpenCode turn carries its cause on the terminal content record', () => {
  const { buffer } = fixture();
  const observer = new OpenCodeContentObserver(buffer, 'ses_a');
  observer.message({
    id: 'msg_end',
    sessionID: 'ses_a',
    role: 'assistant',
    parentID: 'msg_user',
    time: { created: 1, completed: 2 },
    error: {
      name: 'provider.transport',
      data: { message: 'ECONNREFUSED: Unable to connect.' },
    },
  });
  const message = 'provider.transport: ECONNREFUSED: Unable to connect.';
  const terminal = buffer
    .snapshot()
    .baseline.find((record) => record.kind === 'terminal');
  expect(terminal).toMatchObject({
    status: 'failed',
    text: message,
    error: { code: 'runtime_error', message },
  });
  observer.message({
    id: 'msg_ok',
    sessionID: 'ses_a',
    role: 'assistant',
    parentID: 'msg_user2',
    finish: 'stop',
    time: { created: 3, completed: 4 },
  });
  const done = buffer.snapshot().baseline.find((record) => record.itemId === 'msg_ok');
  expect(done).toMatchObject({ status: 'completed', text: null });
  expect(done?.error).toBeUndefined();
});
