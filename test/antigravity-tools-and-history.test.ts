import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import { readAntigravityModels } from '../src/agent/antigravity/catalog.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { parseAntigravityTranscript } from '../src/agent/antigravity/transcript.ts';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import { customMessageContent, customToolEvent } from '../src/agent/custom/content.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import { buildToolPayload } from '../src/content/toolPayload.ts';
import { TOOL_PAYLOAD_LIMITS, ToolObservationSchema } from '../src/content/toolSchema.ts';
import {
  antigravityContextApi,
  antigravityHistoryEntry,
} from '../src/context/antigravity.ts';
import { readNativeHistory } from '../src/context/service.ts';
import { readControlNative } from '../src/control/nativeFeed.ts';
import { controlNativeStreamFrame } from '../src/control/schema/nativeStreamContract.ts';
import {
  controlNativeStreamFrameBytes,
  STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
} from '../src/control/schema/nativeStreamWire.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { present, standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ID = '22222222-2222-4222-8222-222222222222';

test('bounded ToolObservation redacts secrets, caps oversized >32 KiB payloads, and stays within native stream ceilings', () => {
  const hugeContent = 'A'.repeat(40_000);
  const payload = buildToolPayload({
    toolName: 'write_file',
    title: 'Write config',
    input: {
      Content: hugeContent,
      Path: '/Users/user/project/src/config.ts',
      apiKey: 'sk-ant-1234567890abcdefghijklmnop',
      password: 'top-secret-password',
      nested: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
        input_tokens: 1234,
      },
    },
    output: `Done. API_TOKEN=supersecret12345 Bearer anothersecrettoken999\n${'B'.repeat(40_000)}`,
  });

  const observation = ToolObservationSchema.parse({
    callId: 'call-huge',
    name: 'write_file',
    lifecycle: 'completed',
    outcome: 'succeeded',
    exitCode: null,
    ...payload,
  });

  expect(observation.summary).toBe('/Users/user/project/src/config.ts');
  expect(observation.locations).toEqual([{ path: '/Users/user/project/src/config.ts' }]);
  expect(observation.kind).toBe('edit');
  expect(observation.inputTruncated).toBe(true);
  expect(observation.outputTruncated).toBe(true);
  expect(Buffer.byteLength(observation.input ?? '')).toBeLessThanOrEqual(
    TOOL_PAYLOAD_LIMITS.inputMaxBytes,
  );
  expect(Buffer.byteLength(observation.output ?? '')).toBeLessThanOrEqual(
    TOOL_PAYLOAD_LIMITS.outputMaxBytes,
  );
  // Short structural keys survive leaf shrinking even when Content is 40 KiB.
  expect(observation.input).toContain('/Users/user/project/src/config.ts');
  expect(observation.input).toContain('"input_tokens":1234');
  // Secrets never leak into any field.
  const json = JSON.stringify(observation);
  expect(json).not.toContain('sk-ant-1234567890');
  expect(json).not.toContain('top-secret-password');
  expect(json).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  expect(json).not.toContain('supersecret12345');
  expect(json).not.toContain('anothersecrettoken999');
  expect(json).toContain('[REDACTED]');
  expect(Buffer.byteLength(json)).toBeLessThan(6 * 1024);

  // Positive control: invoke_subagent preserves full multi-KB Prompt without truncating at 2048 B.
  const subagentPrompt =
    'Review the module implementation and the failure boundaries:\n' +
    Array.from(
      { length: 40 },
      (_, i) => `${i + 1}. Check scenario #${i + 1} for edge cases and regressions.`,
    ).join('\n');
  expect(Buffer.byteLength(subagentPrompt)).toBeGreaterThan(
    TOOL_PAYLOAD_LIMITS.inputMaxBytes,
  );
  expect(Buffer.byteLength(subagentPrompt)).toBeLessThan(
    TOOL_PAYLOAD_LIMITS.promptInputMaxBytes,
  );
  const subagentPayload = buildToolPayload({
    toolName: 'invoke_subagent',
    input: {
      TypeName: 'research',
      Role: 'Impl Validator #2',
      Prompt: subagentPrompt,
    },
  });
  const subagentObs = ToolObservationSchema.parse({
    callId: 'call-subagent-full',
    name: 'invoke_subagent',
    lifecycle: 'completed',
    outcome: 'succeeded',
    exitCode: null,
    ...subagentPayload,
  });
  expect(subagentObs.inputTruncated).toBeUndefined();
  expect(JSON.parse(subagentObs.input ?? '{}')).toEqual({
    TypeName: 'research',
    Role: 'Impl Validator #2',
    Prompt: subagentPrompt,
  });

  // Oversized >12 KiB invoke_subagent Prompt shrinks smoothly inside promptInputMaxBytes (not crushed to 256 B) and redacts secrets.
  const hugeSubagentPrompt = `Bearer secret_token_should_redact_999\n${'A detailed breakdown of requirements and checks. '.repeat(350)}`;
  const hugeSubagentPayload = buildToolPayload({
    toolName: 'invoke_subagent',
    input: {
      TypeName: 'research',
      Role: 'Large Prompt Auditor',
      Prompt: hugeSubagentPrompt,
    },
  });
  const hugeSubagentObs = ToolObservationSchema.parse({
    callId: 'call-subagent-huge',
    name: 'invoke_subagent',
    lifecycle: 'completed',
    outcome: 'succeeded',
    exitCode: null,
    ...hugeSubagentPayload,
  });
  expect(hugeSubagentObs.inputTruncated).toBe(true);
  expect(Buffer.byteLength(hugeSubagentObs.input ?? '')).toBeLessThanOrEqual(
    TOOL_PAYLOAD_LIMITS.promptInputMaxBytes,
  );
  expect(Buffer.byteLength(hugeSubagentObs.input ?? '')).toBeGreaterThan(6 * 1024);
  expect(hugeSubagentObs.input).not.toContain('secret_token_should_redact_999');
  expect(hugeSubagentObs.input).toContain('[REDACTED]');
  expect(JSON.parse(hugeSubagentObs.input ?? '{}').Role).toBe('Large Prompt Auditor');

  // Frame-level verification: a snapshot carrying 16 max-sized tool records fits strictly inside
  // the 32 KiB chunk / 64 KiB line ceilings via shedding without throwing unrepresentable.
  const m = makeMachine({ rcPrefix: 'host-a' });
  const s = makeSession({
    name: 'agent-a',
    agent: 'antigravity',
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.18' },
  });
  const gen = crypto.randomUUID();
  const buffer = new ContentBuffer(m, s, gen);
  for (let i = 0; i < 16; i++) {
    buffer.tool('turn-1', `call-${i}`, {
      ...observation,
      callId: `call-${i}`,
    });
  }
  const snap = buffer.snapshot();
  const frame = controlNativeStreamFrame({
    protocol: snap.protocol,
    target: snap.target,
    registrationGeneration: snap.registrationGeneration,
    nativeId: snap.nativeId,
    generation: snap.generation,
    sequence: snap.sequence,
    omittedRecords: snap.omittedRecords,
    status: snap.status,
    records: snap.records,
    baseline: snap.baseline,
    reset: 'initial',
    observedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    pending: [],
    omittedPending: 0,
    selection: null,
    nativeSelection: null,
  });
  expect(Buffer.byteLength(frame.data)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  );
  expect(controlNativeStreamFrameBytes(frame)).toBeLessThanOrEqual(
    STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  );
});

test('ContentBuffer.tool() merges running metadata into completed and keeps positions payload-free', () => {
  const m = makeMachine({ rcPrefix: 'host-a' });
  const s = makeSession({
    name: 'agent-a',
    agent: 'antigravity',
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.18' },
  });
  const buffer = new ContentBuffer(m, s, crypto.randomUUID());

  buffer.tool('turn-1', 'call-1', {
    callId: 'call-1',
    name: 'read_file',
    lifecycle: 'running',
    outcome: 'unknown',
    exitCode: null,
    title: 'Read README',
    summary: '/Users/user/project/README.md',
    kind: 'read',
    locations: [{ path: '/Users/user/project/README.md', line: 1 }],
    input: JSON.stringify({ Path: '/Users/user/project/README.md', StartLine: 1 }),
  });

  // tool-result arrives carrying only completion outcome and output (no title/summary/input).
  buffer.tool('turn-1', 'call-1', {
    callId: 'call-1',
    name: 'read_file',
    lifecycle: 'completed',
    outcome: 'succeeded',
    exitCode: null,
    output: 'line 1\nline 2',
  });

  const finalRecord = buffer.snapshot().baseline.find((item) => item.itemId === 'call-1');
  expect(finalRecord?.tool).toEqual({
    callId: 'call-1',
    name: 'read_file',
    lifecycle: 'completed',
    outcome: 'succeeded',
    exitCode: null,
    title: 'Read README',
    summary: '/Users/user/project/README.md',
    kind: 'read',
    locations: [{ path: '/Users/user/project/README.md', line: 1 }],
    input: JSON.stringify({ Path: '/Users/user/project/README.md', StartLine: 1 }),
    output: 'line 1\nline 2',
  });

  // Verify the internal positions map strips payloads so 256 evicted slots stay lightweight.
  const positions: Map<string, { tool: object | null }> = Reflect.get(
    buffer,
    'positions',
  );
  const posTool = [...positions.values()][0]?.tool;
  expect(posTool).toEqual({
    callId: 'call-1',
    name: 'read_file',
    lifecycle: 'completed',
    outcome: 'succeeded',
    exitCode: null,
  });
  expect(posTool).not.toHaveProperty('input');
  expect(posTool).not.toHaveProperty('output');
});

test('Claude, Custom and Antigravity projections populate bounded ToolObservation fields including specialized tools', () => {
  const m = makeMachine({ rcPrefix: 'host-a' });
  const gen = crypto.randomUUID();

  // Claude native projection
  const claudeSession = makeSession({
    name: 'claude-a',
    agent: 'claude',
    runtime: 'native',
    registrationGeneration: gen,
  });
  const claudeBuffer = new ContentBuffer(m, claudeSession, gen);
  const claudeProj = new ClaudeNativeProjection();
  claudeProj.turnId = 'turn-c';
  claudeProj.content = standIn({ buffer: claudeBuffer, publish: () => undefined });
  const raw = { source: 'claude', type: 'tool' };
  claudeProj.applyDelta({
    type: 'tool-call',
    turnId: 'turn-c',
    itemId: 'i1',
    callId: 'c1',
    toolName: 'Read',
    input: { file_path: '/Users/user/project/src/app.ts' },
    raw,
  });
  claudeProj.applyDelta({
    type: 'tool-result',
    turnId: 'turn-c',
    itemId: 'i2',
    callId: 'c1',
    toolName: 'Read',
    outcome: 'success',
    output: 'export const ok = true;',
    raw,
  });
  expect(claudeBuffer.snapshot().baseline[0]?.tool).toMatchObject({
    name: 'Read',
    summary: '/Users/user/project/src/app.ts',
    kind: 'read',
    locations: [{ path: '/Users/user/project/src/app.ts' }],
    output: 'export const ok = true;',
  });

  // Custom runtime projection
  const customSession = makeSession({
    name: 'custom-a',
    agent: 'custom',
    runtime: 'native',
    registrationGeneration: gen,
  });
  const customBuffer = new ContentBuffer(m, customSession, gen);
  customToolEvent(customBuffer, {
    conversationId: 'conv-1',
    runId: 'run-1',
    emittedAt: new Date().toISOString(),
    type: 'tool-status',
    eventId: 'ev-1',
    snapshotVersion: 1,
    callId: 'cust-1',
    toolName: 'run_command',
    status: 'started',
    input: { command: 'bun test' },
  });
  customMessageContent(
    customBuffer,
    standIn({
      id: 'msg-1',
      conversationId: 'conv-1',
      runId: 'run-1',
      role: 'assistant',
      status: 'completed',
      createdAt: new Date().toISOString(),
      parts: [
        {
          type: 'tool-call',
          callId: 'cust-1',
          toolName: 'run_command',
          input: { command: 'bun test' },
        },
        {
          type: 'tool-result',
          callId: 'cust-1',
          toolName: 'run_command',
          outcome: 'success',
          output: { exitCode: 0, stdout: 'all pass' },
        },
      ],
    }),
  );
  expect(
    customBuffer.snapshot().baseline.find((r) => r.itemId === 'cust-1')?.tool,
  ).toMatchObject({
    name: 'run_command',
    summary: 'bun test',
    kind: 'execute',
    exitCode: 0,
    outcome: 'succeeded',
  });

  // Antigravity specialized tools (ask_question, schedule, run_workflow, swarm)
  const agySession = makeSession({
    name: 'agy-a',
    agent: 'antigravity',
    runtime: 'native',
    registrationGeneration: gen,
    nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.18' },
  });
  const agyBuffer = new ContentBuffer(m, agySession, gen);
  const agyProj = new AntigravityProjection(
    m,
    {
      ...agySession,
      nativeSession: present(agySession.nativeSession, 'a session'),
    },
    agyBuffer,
    gen,
  );
  type ToolCallDelta = Extract<ExecutorDelta, { type: 'tool-call' }>;
  const specialized: Array<[string, ToolCallDelta['input'], string]> = [
    ['ask_question', { questions: [{ question: 'Pick a target?' }] }, 'Pick a target?'],
    [
      'schedule',
      { CronExpression: '*/5 * * * *', Prompt: 'Check build' },
      '*/5 * * * * · Check build',
    ],
    ['run_workflow', { Description: 'Fan out tests' }, 'Fan out tests'],
    ['swarm', { action: 'add', name: 'worker-1' }, 'add worker-1'],
  ];
  for (const [idx, [toolName, input, expectedSummary]] of specialized.entries()) {
    const callId = `spec-${idx}`;
    const callDelta: ToolCallDelta = {
      type: 'tool-call',
      turnId: 'turn-s',
      itemId: callId,
      callId,
      toolName,
      input,
      raw: { source: 'acp', type: 'tool_call' },
    };
    agyProj.applyDelta(callDelta);
    const rec = agyBuffer.snapshot().baseline.find((r) => r.itemId === callId);
    expect(rec?.tool?.summary).toBe(expectedSummary);
    expect(rec?.tool?.input).toBe(JSON.stringify(input));
  }
});

test('parseAntigravityTranscript decodes args, folds GENERIC outputs, fills tool text, and parses SYSTEM_MESSAGE', () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-28T01:00:00Z',
      content: 'Inspect src/a.ts and run tests',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-28T01:00:01Z',
      thinking: 'Check file and command',
      tool_calls: [
        {
          name: 'read_file',
          // Antigravity stores each arg field as its own JSON-encoded string
          args: {
            Path: '"/Users/user/project/src/a.ts"',
            StartLine: '10',
            EndLine: '20',
          },
        },
        {
          name: 'run_command',
          // Double-encoded outer JSON string
          args: JSON.stringify(JSON.stringify({ CommandLine: 'bun test src/a.test.ts' })),
        },
        {
          name: 'invoke_subagent',
          args: { Role: '"Worker A"', TypeName: '"self"', Prompt: '"Check edge case"' },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-28T01:00:02Z',
      content:
        'Created At: 2026-11-28T09:00:01+08:00\nCompleted At: 2026-11-28T09:00:02+08:00\nexport const x = 1;\nexport const y = 2;',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'ERROR',
      created_at: '2026-11-28T01:00:03Z',
      content:
        'Created At: 2026-11-28T09:00:02+08:00\nCompleted At: 2026-11-28T09:00:03+08:00\nCommand exited with code 1',
      error: 'exit 1',
    }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-28T01:00:04Z',
      content: `Created At: 2026-11-28T09:00:03+08:00\nCompleted At: 2026-11-28T09:00:04+08:00\nCreated the following subagent:\n{\n  "conversationId": "${CHILD_ID}"\n}`,
    }),
    JSON.stringify({
      step_index: 5,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-28T01:00:05Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-28T01:00:05Z sender=${CHILD_ID} priority=MESSAGE_PRIORITY_HIGH content=Subagent finished!\n</SYSTEM_MESSAGE>`,
    }),
  ];

  const messages = parseAntigravityTranscript(lines, 1);
  const tools = messages.filter((msg) => msg.kind === 'tool_call');
  expect(tools).toHaveLength(3);

  // 1. read_file: decoded args, concise target text, folded GENERIC output
  expect(tools[0]).toMatchObject({
    toolName: 'read_file',
    text: '/Users/user/project/src/a.ts:10-20',
    done: true,
    doneAt: '2026-11-28T01:00:02Z',
    status: null,
  });
  expect(JSON.parse(tools[0]?.input ?? '{}')).toEqual({
    Path: '/Users/user/project/src/a.ts',
    StartLine: 10,
    EndLine: 20,
  });
  expect(tools[0]?.resultText).toContain('export const x = 1;');

  // 2. run_command: double-encoded args decoded, ERROR folded cleanly
  expect(tools[1]).toMatchObject({
    toolName: 'run_command',
    text: 'bun test src/a.test.ts',
    done: true,
    status: 'error',
    result: 'Command exited with code 1',
  });
  expect(JSON.parse(tools[1]?.input ?? '{}')).toEqual({
    CommandLine: 'bun test src/a.test.ts',
  });

  // 3. invoke_subagent: folded conversationId into TranscriptAgent
  expect(tools[2]).toMatchObject({
    toolName: 'invoke_subagent',
    text: 'Worker A (self)',
    done: true,
    agent: {
      id: CHILD_ID,
      type: 'self',
      description: 'Worker A',
    },
  });

  // 4. SYSTEM_MESSAGE parsed with sender agent link instead of silently dropped
  const sysMsg = messages.find((msg) => msg.rawType === 'SYSTEM_MESSAGE');
  expect(sysMsg).toMatchObject({
    role: 'system',
    kind: 'event',
    title: 'system-message',
    agent: {
      id: CHILD_ID,
      type: 'self',
      description: 'Worker A',
    },
  });
  expect(sysMsg?.text).toContain('Subagent finished!');

  // 5. Orphaned GENERIC at the beginning of a sliced window is preserved as tool_result
  const sliced = parseAntigravityTranscript(lines, 4, undefined, 4);
  expect(sliced).toHaveLength(1);
  expect(sliced[0]).toMatchObject({ kind: 'tool_result', status: 'error' });
});

test('antigravityContextApi paginates across 64-entry boundary without dropping multi-tool PLANNER_RESPONSE items', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-hist-page-'));
  try {
    const dataDir = join(root, 'agy-data');
    const transcriptDir = join(dataDir, 'brain', PARENT_ID, '.system_generated', 'logs');
    mkdirSync(transcriptDir, { recursive: true });
    const lines: string[] = [];
    // 60 USER_INPUT messages
    for (let i = 0; i < 60; i++) {
      lines.push(
        JSON.stringify({
          step_index: i,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-11-28T01:00:00Z',
          content: `msg-${i}`,
        }),
      );
    }
    // 1 PLANNER_RESPONSE expanding to 10 tool calls (indices 60..69 -> crosses 64 boundary!)
    lines.push(
      JSON.stringify({
        step_index: 60,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T01:01:00Z',
        tool_calls: Array.from({ length: 10 }, (_, idx) => ({
          id: `call-${idx}`,
          name: 'read_file',
          args: { Path: `"/Users/user/project/f${idx}.ts"` },
        })),
      }),
    );
    for (let idx = 0; idx < 10; idx++) {
      lines.push(
        JSON.stringify({
          step_index: 61 + idx,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-28T01:01:01Z',
          content: `contents of f${idx}.ts`,
        }),
      );
    }
    writeFileSync(join(transcriptDir, 'transcript.jsonl'), `${lines.join('\n')}\n`);

    const m = makeMachine({ stateDir: join(root, 'state'), antigravityDataDir: dataDir });
    const s = makeSession({
      name: 'agy-page',
      agent: 'antigravity',
      runtime: 'native',
      registrationGeneration: crypto.randomUUID(),
      nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.18' },
    });
    const api = antigravityContextApi(m, s);

    const page1 = await api.history({ limit: 64 }, AbortSignal.timeout(2_000));
    expect(page1.entries).toHaveLength(64);
    expect(page1.omittedItems).toBe(0);
    expect(page1.completeness).toBe('more');
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await api.history(
      { limit: 64, cursor: page1.nextCursor ?? undefined },
      AbortSignal.timeout(2_000),
    );
    expect(page2.entries).toHaveLength(6);
    expect(page2.omittedItems).toBe(0);
    expect(page2.completeness).toBe('complete');
    expect(page2.nextCursor).toBeNull();

    const allToolEntries = [...page1.entries, ...page2.entries].filter(
      (e) => e.kind === 'tool',
    );
    expect(allToolEntries).toHaveLength(10);
    expect(allToolEntries[9]?.tool).toMatchObject({
      callId: 'call-9',
      name: 'read_file',
      summary: '/Users/user/project/f9.ts',
      output: 'contents of f9.ts',
      outcome: 'succeeded',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AntigravityOwner continuous nativeContextWake serves repeated history.read, ACP delta metadata/plan, and honest image capability', async () => {
  const f = antigravityFixture();
  // Patch fake ACP script to emit rich ACP tool metadata (title, kind, locations, in_progress),
  // ACP plan / plan_removed updates, and promptCapabilities.image = false as a negative control.
  const original = readFileSync(f.binPath, 'utf8');
  const patched = original
    .replace(
      'promptCapabilities: { image: true },',
      'promptCapabilities: { image: false },',
    )
    .replace(
      `    if (text.includes('HOLD_FOR_CANCEL')) {`,
      `    if (text.includes('RICH_TOOL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'plan',
            entries: [
              { content: 'Read package metadata', status: 'in_progress', priority: 'high' },
              { content: 'Verify version', status: 'pending' },
            ],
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
            toolCallId: 'rich-1',
            name: 'read_file',
            title: 'Read package.json',
            kind: 'read',
            locations: [{ path: '/Users/user/project/package.json', line: 5 }],
            rawInput: { Path: '/Users/user/project/package.json', StartLine: 5 },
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
            toolCallId: 'rich-1',
            status: 'in_progress',
            title: 'Reading package.json (lines 5-20)',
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
            toolCallId: 'rich-1',
            status: 'completed',
            rawOutput: '{ "name": "demo" }',
          },
        },
      });
    }
    if (text.includes('CLEAR_PLAN')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: { sessionUpdate: 'plan_removed' },
        },
      });
    }
    if (text.includes('HOLD_FOR_CANCEL')) {`,
    );
  writeFileSync(f.binPath, patched, 'utf8');
  chmodSync(f.binPath, 0o755);

  const errors: unknown[] = [];
  const owner = new AntigravityOwner(f.m, f.session, async (err) => {
    errors.push(err);
  });
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);

    // Honest image capability read from initialized.agentCapabilities.promptCapabilities.image
    const sessionCatalog = await readAntigravityModels(
      f.m,
      { runtime: 'antigravity', cursor: null, limit: 64, includeHidden: false },
      admitted,
      AbortSignal.timeout(2_000),
    );
    expect(sessionCatalog.data[0]?.inputModalities).toEqual(['text']);

    // 1st history.read on live session (empty before any turn) succeeds without timeout
    const firstHist = await readNativeHistory(
      f.m,
      admitted,
      { limit: 32 },
      AbortSignal.timeout(3_000),
    );
    expect(firstHist.entries).toEqual([]);
    expect(firstHist.completeness).toBe('complete');

    // Run a turn with rich ACP tool metadata
    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: turnId,
      nativeId: turnId,
      text: 'RICH_TOOL inspect',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (
        snap?.turn?.id === turnId &&
        snap.turn.status === 'completed' &&
        snap.state === 'idle'
      )
        break;
      await Bun.sleep(25);
    }

    // Verify native.read carries merged ACP title, kind, locations, summary, input, output
    const nativeSnap = readControlNative(f.m, managedPeer(f.m.rcPrefix, admitted), null);
    const richTool = nativeSnap.baseline.find((r) => r.itemId === 'rich-1')?.tool;
    expect(richTool).toMatchObject({
      callId: 'rich-1',
      name: 'read_file',
      lifecycle: 'completed',
      outcome: 'succeeded',
      title: 'Reading package.json (lines 5-20)',
      kind: 'read',
      summary: '/Users/user/project/package.json:5',
      locations: [{ path: '/Users/user/project/package.json', line: 5 }],
      output: '{ "name": "demo" }',
    });
    expect(richTool?.input).toContain('/Users/user/project/package.json');

    // ACP `plan` notification reaches status.json through stitchkit ExecutorPlanDelta (no onUpdate hook)
    const afterPlanSnap = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(afterPlanSnap?.plan?.steps).toEqual([
      { title: 'Read package metadata', status: 'in_progress' },
      { title: 'Verify version', status: 'pending' },
    ]);

    // ACP `plan_removed` clears the plan cleanly
    const clearTurnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, admitted, {
      messageId: clearTurnId,
      nativeId: clearTurnId,
      text: 'CLEAR_PLAN',
      phase: 'queued',
    });
    await owner.tick();
    for (let i = 0; i < 400; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (
        snap?.turn?.id === clearTurnId &&
        snap.turn.status === 'completed' &&
        snap.state === 'idle'
      )
        break;
      await Bun.sleep(25);
    }
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.plan).toBeNull();

    // 2nd & 3rd history.read calls AFTER turn completes keep succeeding via continuous nativeContextWake!
    const secondHist = await readNativeHistory(
      f.m,
      admitted,
      { limit: 32 },
      AbortSignal.timeout(3_000),
    );
    expect(
      secondHist.entries.some((e) => e.kind === 'user' && e.text?.includes('RICH_TOOL')),
    ).toBe(true);
    const thirdHist = await readNativeHistory(
      f.m,
      admitted,
      { limit: 32 },
      AbortSignal.timeout(3_000),
    );
    expect(thirdHist.entries.length).toBe(secondHist.entries.length);
    expect(errors).toEqual([]);
  } finally {
    await owner.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('antigravityHistoryEntry and antigravityContextApi.history resolve execute tool exitCode and failed outcome from transcript output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-hist-exit-'));
  try {
    const dataDir = join(root, 'agy-data');
    const transcriptDir = join(dataDir, 'brain', PARENT_ID, '.system_generated', 'logs');
    mkdirSync(transcriptDir, { recursive: true });

    const lines = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T01:00:00Z',
        tool_calls: [
          {
            id: 'cmd-fail',
            name: 'run_command',
            args: { CommandLine: '"bun test failing.test.ts"' },
          },
          {
            id: 'cmd-ok',
            name: 'run_command',
            args: { CommandLine: '"bun test ok.test.ts"' },
          },
          {
            id: 'cmd-spoof',
            name: 'run_command',
            args: { CommandLine: '"echo spoof"' },
          },
          {
            id: 'read-non-exec',
            name: 'read_file',
            args: { Path: '"/Users/user/project/log.txt"' },
          },
        ],
      }),
      // Antigravity emits status: DONE even when run_command exits non-zero.
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T01:00:01Z',
        content:
          'Created At: 2026-12-10T01:00:00Z\nCompleted At: 2026-12-10T01:00:01Z\nCommand exited with code 2.\n1 test failed',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T01:00:02Z',
        content:
          'Created At: 2026-12-10T01:00:01Z\nCompleted At: 2026-12-10T01:00:02Z\nCommand exited with code 0.\nall passed',
      }),
      // Negative control 1: non-leading stdout line mentioning exit code does not spoof failure.
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T01:00:03Z',
        content:
          'Created At: 2026-12-10T01:00:02Z\nCompleted At: 2026-12-10T01:00:03Z\nOutput:\nCommand exited with code 2.',
      }),
      // Negative control 2: non-execute tool never extracts command exit code.
      JSON.stringify({
        step_index: 5,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T01:00:04Z',
        content: 'Command exited with code 2.',
      }),
    ];
    writeFileSync(join(transcriptDir, 'transcript.jsonl'), `${lines.join('\n')}\n`);

    const m = makeMachine({ stateDir: join(root, 'state'), antigravityDataDir: dataDir });
    const s = makeSession({
      name: 'agy-exit-history',
      agent: 'antigravity',
      runtime: 'native',
      registrationGeneration: crypto.randomUUID(),
      nativeSession: { runtime: 'antigravity', id: PARENT_ID, version: '1.5.27' },
    });

    const page = await antigravityContextApi(m, s).history(
      { limit: 32 },
      AbortSignal.timeout(2_000),
    );
    const byId = new Map(page.entries.map((entry) => [entry.itemId, entry]));

    expect(byId.get('cmd-fail')).toMatchObject({
      status: 'failed',
      tool: {
        callId: 'cmd-fail',
        name: 'run_command',
        lifecycle: 'completed',
        outcome: 'failed',
        exitCode: 2,
      },
    });
    expect(byId.get('cmd-ok')).toMatchObject({
      status: 'completed',
      tool: {
        callId: 'cmd-ok',
        name: 'run_command',
        lifecycle: 'completed',
        outcome: 'succeeded',
        exitCode: 0,
      },
    });
    expect(byId.get('cmd-spoof')).toMatchObject({
      status: 'completed',
      tool: {
        callId: 'cmd-spoof',
        name: 'run_command',
        lifecycle: 'completed',
        outcome: 'succeeded',
        exitCode: null,
      },
    });
    expect(byId.get('read-non-exec')).toMatchObject({
      status: 'completed',
      tool: {
        callId: 'read-non-exec',
        name: 'read_file',
        lifecycle: 'completed',
        outcome: 'succeeded',
        exitCode: null,
      },
    });

    // Direct unit check on antigravityHistoryEntry for in-progress vs completed run_command.
    const parsed = parseAntigravityTranscript(lines, 1);
    const failedMsg = parsed.find((msg) => msg.toolCallId === 'cmd-fail');
    expect(failedMsg).toBeDefined();
    if (!failedMsg) throw new Error('expected cmd-fail');
    expect(antigravityHistoryEntry(failedMsg).tool).toMatchObject({
      outcome: 'failed',
      exitCode: 2,
    });
    expect(antigravityHistoryEntry({ ...failedMsg, done: false }).tool).toMatchObject({
      lifecycle: 'running',
      outcome: 'unknown',
      exitCode: null,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseAntigravityTranscript keeps freshly spawned step_count=0 idle subagent running until work finishes or SYSTEM_MESSAGE arrives', () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-subagent-spawn-'));
  try {
    const freshId = '33333333-3333-4333-8333-333333333333';
    const doneId = '44444444-4444-4444-8444-444444444444';
    const killedId = '55555555-5555-4555-8555-555555555555';
    const repliedId = '66666666-6666-4666-8666-666666666666';
    const parentTranscript = join(
      root,
      'brain',
      PARENT_ID,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    mkdirSync(join(root, 'brain', PARENT_ID, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(parentTranscript, '');

    const db = new Database(join(root, 'conversation_summaries.db'));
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
    const insert = db.query(
      'INSERT INTO conversation_summaries VALUES (?1, ?2, 1, ?3, ?4, 0, ?5, ?6, ?7)',
    );
    insert.run(
      freshId,
      PARENT_ID,
      'research',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      '2026-12-10T08:48:12Z',
    );
    insert.run(
      doneId,
      PARENT_ID,
      'research',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      12,
      '2026-12-10T08:54:37Z',
    );
    insert.run(
      killedId,
      PARENT_ID,
      'self',
      'CASCADE_RUN_STATUS_IDLE',
      1,
      0,
      '2026-12-10T08:49:00Z',
    );
    insert.run(
      repliedId,
      PARENT_ID,
      'research',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      '2026-12-10T08:50:00Z',
    );
    db.close();

    const lines = [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T08:48:00Z',
        tool_calls: [
          {
            id: 'c1',
            name: 'invoke_subagent',
            args: { Role: '"Fresh"', TypeName: '"research"' },
          },
          {
            id: 'c2',
            name: 'invoke_subagent',
            args: { Role: '"Done"', TypeName: '"research"' },
          },
          {
            id: 'c3',
            name: 'invoke_subagent',
            args: { Role: '"Killed"', TypeName: '"self"' },
          },
          {
            id: 'c4',
            name: 'invoke_subagent',
            args: { Role: '"Replied"', TypeName: '"research"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        tool_call_id: 'c1',
        created_at: '2026-12-10T08:48:01Z',
        content: `Created the following subagent:\n{"conversationId": "${freshId}"}`,
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        tool_call_id: 'c2',
        created_at: '2026-12-10T08:48:02Z',
        content: `Created the following subagent:\n{"conversationId": "${doneId}"}`,
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        tool_call_id: 'c3',
        created_at: '2026-12-10T08:48:03Z',
        content: `Created the following subagent:\n{"conversationId": "${killedId}"}`,
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        tool_call_id: 'c4',
        created_at: '2026-12-10T08:48:04Z',
        content: `Created the following subagent:\n{"conversationId": "${repliedId}"}`,
      }),
      JSON.stringify({
        step_index: 6,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-10T08:50:00Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T08:50:00Z sender=${repliedId} priority=MESSAGE_PRIORITY_HIGH content=Done\n</SYSTEM_MESSAGE>`,
      }),
    ];

    const parsed = parseAntigravityTranscript(lines, 1, undefined, undefined, 1, {
      path: parentTranscript,
    });
    const byCallId = new Map(
      parsed.filter((m) => m.toolCallId).map((m) => [m.toolCallId, m.agent]),
    );
    expect(byCallId.get('c1')?.state).toBe('running');
    expect(byCallId.get('c1')?.finishedAt).toBeNull();
    expect(byCallId.get('c2')?.state).toBe('finished');
    expect(byCallId.get('c3')?.state).toBe('finished');
    expect(byCallId.get('c4')?.state).toBe('finished');
    expect(byCallId.get('c4')?.finishedAt).toBe('2026-12-10T08:50:00Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
