import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Session } from '../../src/types.ts';
import { makeMachine } from '../helpers.ts';

const FAKE_ACP_SCRIPT = `#!/usr/bin/env bun
import { mkdirSync, appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

if (process.argv.includes('--version')) {
  console.log('1.5.14');
  process.exit(0);
}
// One line per ACP process, so a test can count how often the CLI was started.
appendFileSync(join(import.meta.dir, '..', 'acp-spawns.log'), process.argv.slice(2).join(' ') + '\\n');

const dataDirMarker = join(process.cwd(), '.fake-data-dir');
const dataDir = existsSync(dataDirMarker) ? readFileSync(dataDirMarker, 'utf8').trim() : undefined;
const state = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  model: 'gemini-4-neon',
  thought: 'high',
  mode: 'default',
  cancelled: false,
  pendingReqId: 100,
};

// Like the real agent: thought_level is described for the selected model only, with that model's
// own levels, and a model without levels has no such option at all.
const LEVELS = {
  'gemini-4-neon': ['low', 'high'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
};
function configOptions() {
  const levels = LEVELS[state.model];
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: state.model,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B' },
      ],
    },
    ...(levels
      ? [
          {
            id: 'thought_level',
            name: 'Thinking Level',
            category: 'thought_level',
            type: 'select',
            currentValue: levels.includes(state.thought) ? state.thought : levels[0],
            options: levels.map((value) => ({ value, name: value[0].toUpperCase() + value.slice(1) })),
          },
        ]
      : []),
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: state.mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const pendingHost = new Map();

function writeTranscript(line) {
  if (!dataDir) return;
  const dir = join(dataDir, 'brain', state.sessionId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'transcript.jsonl'), JSON.stringify(line) + '\\n');
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf('\\n');
    if (nl < 0) break;
    const raw = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.id !== undefined && msg.method === undefined) {
      const resolve = pendingHost.get(msg.id);
      if (resolve) {
        pendingHost.delete(msg.id);
        resolve(msg.result);
      }
      continue;
    }
    void handle(msg);
  }
});

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    // What the client advertised, so a test can see which questions it said it can answer. A
    // sandboxed (delegated) agent may not write beside its binary; it has nothing to report then.
    try {
      appendFileSync(
        join(import.meta.dir, '..', 'acp-client-capabilities.log'),
        JSON.stringify(params.clientCapabilities ?? {}) + '\\n',
      );
    } catch {}
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity-cli', version: '1.5.14' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { load: {}, resume: {}, close: {} },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    // A test holds a host catalog probe (it runs in an empty stitchmux-acp-* workspace) open while
    // probe-gate exists, and sees it start through probe-started.
    const gate = join(import.meta.dir, '..', 'probe-gate');
    if (process.cwd().includes('stitchmux-acp-') && existsSync(gate)) {
      appendFileSync(join(import.meta.dir, '..', 'probe-started'), 'started\\n');
      while (existsSync(gate)) await Bun.sleep(20);
    }
    send({ jsonrpc: '2.0', id, result: { sessionId: state.sessionId, configOptions: configOptions() } });
    return;
  }
  if (method === 'session/resume' || method === 'session/load') {
    state.sessionId = params.sessionId;
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptions() } });
    return;
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') state.model = params.value;
    if (params.configId === 'thought_level') state.thought = params.value;
    if (params.configId === 'mode') state.mode = params.value;
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptions() } });
    return;
  }
  if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/cancel') {
    state.cancelled = true;
    return;
  }
  if (method === 'session/prompt') {
    state.cancelled = false;
    const text = (params.prompt ?? []).filter((b) => b.type === 'text').map((b) => b.text).join(' ');
    const images = (params.prompt ?? []).filter((b) => b.type === 'image').length;
    writeTranscript({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: text,
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: state.sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
      },
    });
    if (text.includes('NEED_APPROVAL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'write_file',
            name: 'write_file',
            rawInput: { path: 'a.txt' },
          },
        },
      });
      const reqId = ++state.pendingReqId;
      const decision = await new Promise((resolve) => {
        pendingHost.set(reqId, resolve);
        send({
          jsonrpc: '2.0',
          id: reqId,
          method: 'session/request_permission',
          params: {
            sessionId: state.sessionId,
            toolCall: { toolCallId: 'call-1', title: 'write_file', name: 'write_file' },
            options: [
              { optionId: 'allow', kind: 'allow_once' },
              { optionId: 'deny', kind: 'reject_once' },
            ],
          },
        });
      });
      const approved = decision?.outcome?.optionId === 'allow';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: approved ? 'completed' : 'failed',
            rawOutput: { approved },
          },
        },
      });
    }
    // An ask_question survey, the way the agent sends it: numbered questions, a free-text
    // companion folded into the choice, and a field the operator cannot be shown.
    const asks = [];
    if (text.includes('NEED_QUESTION')) {
      asks.push({
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Target', oneOf: [
            { const: 'staging', title: 'Staging' },
            { const: 'prod', title: 'Production' },
          ] },
          q1_other: { type: 'string' },
          q2: { type: 'integer', title: 'Replicas' },
          q3: { type: 'boolean', title: 'Notify' },
        },
        required: ['q2', 'q3'],
      });
    }
    if (text.includes('NEED_ODD_QUESTION')) {
      asks.push({
        type: 'object',
        properties: { q1: { type: 'object', properties: { a: { type: 'string' } } } },
      });
    }
    const answers = [];
    for (const requestedSchema of asks) {
      const reqId = ++state.pendingReqId;
      answers.push(
        await new Promise((resolve) => {
          pendingHost.set(reqId, resolve);
          send({
            jsonrpc: '2.0',
            id: reqId,
            method: 'elicitation/create',
            params: {
              sessionId: state.sessionId,
              toolCallId: 'call-ask',
              mode: 'form',
              message: 'Deployment questions',
              requestedSchema,
            },
          });
        }),
      );
    }
    if (answers.length > 0) {
      const reply = 'answers=' + JSON.stringify(answers);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: state.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('HOLD_FOR_CANCEL')) {
      for (let i = 0; i < 60 && !state.cancelled; i++) {
        await Bun.sleep(50);
      }
      send({ jsonrpc: '2.0', id, result: { stopReason: state.cancelled ? 'cancelled' : 'end_turn' } });
      return;
    }
    const reply = \`model=\${state.model};effort=\${state.thought};mode=\${state.mode};images=\${images}\`;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: state.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: state.sessionId,
        update: { sessionUpdate: 'usage_update', used: 1200, size: 100000 },
      },
    });
    writeTranscript({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date().toISOString(),
      model: state.model,
      input_tokens: 10,
      output_tokens: 5,
      thinking: 'thinking',
      content: reply,
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2 },
      },
    });
  }
}
`;

export function antigravityFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-agy-test-'));
  // The sandbox mounts the executable's directory read-only; beside `state/` it would mount the
  // control socket too, and StitchKit refuses a denied path inside a mounted tree.
  const binPath = join(dir, 'agy-bin', 'agy');
  const dataDir = join(dir, 'agy-data');
  const stateDir = join(dir, 'state');
  const workspace = join(dir, 'work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dirname(binPath), { recursive: true });
  writeFileSync(join(dataDir, 'installation_id'), 'test-install-id\n');
  writeFileSync(join(workspace, '.fake-data-dir'), dataDir);
  writeFileSync(binPath, FAKE_ACP_SCRIPT, 'utf8');
  chmodSync(binPath, 0o755);

  const m = makeMachine({
    claudeBin: '/bin/sh',
    tmuxBin: '/bin/sh',
    antigravityBin: binPath,
    antigravityDataDir: dataDir,
    projectsDir: join(dir, 'claude-projects'),
    stateDir,
    rcPrefix: 'host-a',
    externalInventory: false,
    autoUpdate: false,
    chatEnabled: true,
  });

  const session: Session = {
    name: 'agy-1',
    dir: workspace,
    uuid: crypto.randomUUID(),
    registrationGeneration: crypto.randomUUID(),
    flags: [],
    archived: false,
    resumeText: 'continue',
    agent: 'antigravity',
    runtime: 'native',
    promptModules: [],
  };

  return { dir, binPath, dataDir, stateDir, workspace, m, session };
}
