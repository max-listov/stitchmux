import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { OpenCodeProjection } from '../src/agent/opencode/projection.ts';
import {
  OpenCodeMessageSchema,
  OpenCodePartSchema,
} from '../src/agent/opencode/protocol.ts';
import { createOpenCodeV2Client } from '../src/agent/opencode/v2/client.ts';
import { makeMachine, makeSession } from './helpers.ts';

/**
 * OpenCode 2.x (`/api`) answered through the adapter the driver calls. The event frames and
 * message entries follow what `opencode serve` 2.4.5 emitted for a live turn with a shell call
 * (identities replaced); the server here is a fake that replays them.
 */
const SID = 'ses_test0000000000000000001';
const USER = 'msg_265600000000User00000000001';
const STEP1 = 'msg_265600000001Step00000000001';
const STEP2 = 'msg_265600000002Step00000000002';
const MODEL = { id: 'model-a', providerID: 'provider-a', variant: 'default' };
const TOKENS = { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 0 } };

type Frame = { id: string; type: string; data: unknown };
const step = (assistantMessageID: string, extra: Record<string, unknown> = {}) => ({
  sessionID: SID,
  assistantMessageID,
  ...extra,
});

function turnFrames(
  outcome: 'succeeded' | 'failed' | 'interrupted',
  finalFinish = 'stop',
): Frame[] {
  const frames: Frame[] = [
    {
      id: 'evt_a1',
      type: 'session.inbox.enqueued',
      data: {
        inboxID: USER,
        sessionID: SID,
        item: { type: 'user', payload: { text: 'run it' }, delivery: 'steer' },
      },
    },
    { id: 'evt_a2', type: 'session.execution.started', data: { sessionID: SID } },
    {
      id: 'evt_a3',
      type: 'session.inbox.delivered',
      data: { sessionID: SID, inboxID: USER },
    },
    {
      id: 'evt_a4',
      type: 'session.step.started',
      data: step(STEP1, { agent: 'build', model: MODEL, started: 1 }),
    },
    { id: 'evt_a5', type: 'session.text.started', data: step(STEP1, { ordinal: 0 }) },
    {
      id: 'evt_a6',
      type: 'session.text.delta',
      data: step(STEP1, { ordinal: 0, delta: 'Runn' }),
    },
    {
      id: 'evt_a7',
      type: 'session.text.ended',
      data: step(STEP1, { ordinal: 0, text: 'Running.' }),
    },
    {
      id: 'evt_a8',
      type: 'session.tool.input.started',
      data: step(STEP1, { id: 'call_1', name: 'shell' }),
    },
    {
      id: 'evt_a9',
      type: 'session.tool.called',
      data: step(STEP1, { id: 'call_1', input: { command: 'echo hi' }, executed: false }),
    },
    {
      id: 'evt_a10',
      type: 'session.tool.success',
      data: step(STEP1, {
        id: 'call_1',
        content: [{ type: 'text', text: 'hi\n' }],
        metadata: { status: 'completed', truncated: false, exit: 0 },
        executed: false,
      }),
    },
    {
      id: 'evt_a11',
      type: 'session.step.ended',
      data: step(STEP1, { finish: 'tool-calls', tokens: TOKENS, cost: 0 }),
    },
  ];
  if (outcome === 'succeeded')
    frames.push(
      {
        id: 'evt_b1',
        type: 'session.step.started',
        data: step(STEP2, { agent: 'build', model: MODEL, started: 2 }),
      },
      { id: 'evt_b2', type: 'session.text.started', data: step(STEP2, { ordinal: 0 }) },
      {
        id: 'evt_b3',
        type: 'session.text.ended',
        data: step(STEP2, { ordinal: 0, text: 'DONE' }),
      },
      {
        id: 'evt_b4',
        type: 'session.step.ended',
        data: step(STEP2, { finish: finalFinish, tokens: TOKENS, cost: 0 }),
      },
    );
  frames.push({
    id: 'evt_end',
    type: `session.execution.${outcome}`,
    data:
      outcome === 'failed'
        ? { sessionID: SID, error: { type: 'ProviderError', message: 'quota' } }
        : outcome === 'interrupted'
          ? { sessionID: SID, reason: 'user' }
          : { sessionID: SID },
  });
  return frames;
}

interface FakeOptions {
  frames?: Frame[];
  entries?: unknown[];
  sessionModel?: typeof MODEL;
  /** Plugin lists the server answers in turn; the last one repeats. */
  plugins?: unknown[][];
}

const servers: { stop: () => void }[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fake(options: FakeOptions) {
  const calls: { method: string; path: string; body: unknown; query: string }[] = [];
  const entries = options.entries ?? []; // newest first, as the server pages them
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get('authorization') !== `Basic ${btoa('opencode:pw')}`)
        return Response.json({ _tag: 'UnauthorizedError' }, { status: 401 });
      const body =
        req.method === 'GET'
          ? undefined
          : await req.text().then((t) => (t ? JSON.parse(t) : undefined));
      calls.push({ method: req.method, path: url.pathname, body, query: url.search });
      const path = url.pathname;
      if (path === '/api/event') {
        const text = (options.frames ?? [])
          .map((frame) => `data: ${JSON.stringify({ ...frame, created: 1 })}\n\n`)
          .join('');
        return new Response(
          `: heartbeat\n\ndata: {"id":"evt_0","type":"server.connected","data":{}}\n\n${text}`,
          {
            headers: { 'content-type': 'text/event-stream' },
          },
        );
      }
      if (path === `/api/session/${SID}` && req.method === 'GET')
        return Response.json({
          data: {
            id: SID,
            model: options.sessionModel ?? MODEL,
            agent: 'build',
            location: { directory: '/w' },
          },
        });
      if (path === `/api/session/${SID}/message`) {
        const limit = Number(url.searchParams.get('limit'));
        const cursor = url.searchParams.get('cursor');
        const start = cursor === null ? 0 : Number(cursor);
        const page = entries.slice(start, start + limit);
        const next = start + limit < entries.length ? String(start + limit) : null;
        return Response.json({ data: page, cursor: { next, previous: null } });
      }
      if (path.startsWith(`/api/session/${SID}/message/`)) {
        const id = decodeURIComponent(path.split('/').at(-1) ?? '');
        const found = entries.find(
          (entry) => z.looseObject({ id: z.string() }).parse(entry).id === id,
        );
        return found === undefined
          ? Response.json({ _tag: 'MessageNotFoundError' }, { status: 404 })
          : Response.json({ data: found });
      }
      if (path === '/api/permission/request')
        return Response.json({
          location: { directory: '/w' },
          data: [
            {
              id: 'per_1',
              sessionID: SID,
              action: 'shell',
              resources: ['echo hi'],
              save: ['echo *'],
              source: { type: 'tool', messageID: STEP1, id: 'call_1' },
            },
          ],
        });
      if (path === '/api/form')
        return Response.json({
          location: { directory: '/w' },
          data: [
            {
              id: 'frm_1',
              sessionID: SID,
              title: 'Pick',
              fields: [
                {
                  key: 'color',
                  type: 'string',
                  title: 'Color',
                  options: [
                    { value: 'r', label: 'Red' },
                    { value: 'g', label: 'Green' },
                  ],
                },
                {
                  key: 'tags',
                  type: 'multiselect',
                  options: [{ value: 't1', label: 'One' }],
                },
              ],
            },
          ],
        });
      if (path === '/api/info') return Response.json({ version: '2.4.5' });
      if (path === '/api/plugin') {
        const lists = options.plugins ?? [[{ id: 'opencode.agent' }]];
        const list = lists.length > 1 ? lists.shift() : lists[0];
        return Response.json({ location: { directory: '/w' }, data: list });
      }
      if (path === '/api/session/active')
        return Response.json({ data: { [SID]: { type: 'running' } } });
      return Response.json({ data: { ok: true } });
    },
  });
  servers.push(server);
  const client = createOpenCodeV2Client({
    baseUrl: `http://127.0.0.1:${server.port}`,
    directory: '/w',
    password: 'pw',
    version: '2.4.5',
  });
  return { client, calls };
}

function projection() {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-oc2-'));
  dirs.push(dir);
  const m = makeMachine({ rcPrefix: 'host-a', stateDir: dir });
  const session = makeSession({
    agent: 'opencode',
    runtime: 'native',
    name: 'agent-a',
    uuid: crypto.randomUUID(),
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'opencode', id: SID, version: '2.4.5' },
  });
  return new OpenCodeProjection(m, session, 1);
}

async function replay(frames: Frame[]) {
  const { client } = fake({ frames });
  const p = projection();
  p.start(USER);
  const { stream } = await client.event.subscribe(undefined, {
    signal: AbortSignal.timeout(5_000),
  });
  for await (const event of stream) p.event(event);
  return p.snapshot();
}

describe('OpenCode 2.x stream through the shared projection', () => {
  test('a turn with a shell call ends once, on its final step, with text, tool and usage', async () => {
    const snapshot = await replay(turnFrames('succeeded'));
    expect(snapshot.turn).toMatchObject({ id: USER, status: 'completed' });
    expect(snapshot.state).toBe('idle');
    const items = snapshot.nativeItems.map((item) => [
      item.kind,
      item.stage,
      item.status,
      item.text,
      item.tool,
    ]);
    expect(items).toContainEqual(['user', 'completed', null, 'run it', null]);
    expect(items).toContainEqual(['assistant', 'completed', null, 'Running.', null]);
    expect(items).toContainEqual(['tool', 'completed', 'completed', null, 'shell']);
    expect(items).toContainEqual(['assistant', 'completed', null, 'DONE', null]);
    const terminals = snapshot.nativeItems.filter((item) => item.kind === 'terminal');
    expect(terminals.map((item) => [item.nativeId, item.status])).toEqual([
      [STEP2, 'completed'],
    ]);
    expect(snapshot.nativeItems.filter((item) => item.kind === 'usage')).toHaveLength(1);
  });

  test('a turn whose last step is not final ends on the execution outcome', async () => {
    const frames = turnFrames('succeeded', 'unknown');
    const snapshot = await replay(frames);
    const terminals = snapshot.nativeItems.filter((item) => item.kind === 'terminal');
    expect(terminals.map((item) => [item.nativeId, item.status])).toEqual([
      ['msg_end', 'completed'],
    ]);
  });

  test('failed and interrupted executions end the turn with that outcome', async () => {
    expect((await replay(turnFrames('failed'))).turn?.status).toBe('failed');
    expect((await replay(turnFrames('interrupted'))).turn?.status).toBe('interrupted');
  });

  test('a failed execution carries its cause on the turn and the terminal record', async () => {
    const failedWith = (error: Record<string, unknown>) =>
      turnFrames('failed').map((frame) =>
        frame.id === 'evt_end' ? { ...frame, data: { sessionID: SID, error } } : frame,
      );
    // The live 2.4.5 frame when the model's provider does not answer (LM Studio not running).
    const refused = await replay(
      failedWith({
        type: 'provider.transport',
        message:
          'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
      }),
    );
    const cause = {
      code: 'runtime_error',
      message:
        'provider.transport: ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
    };
    expect(refused.turn).toMatchObject({ status: 'failed', error: cause });
    const terminal = refused.nativeItems.find((item) => item.kind === 'terminal');
    expect(terminal).toMatchObject({
      status: 'failed',
      text: cause.message,
      error: cause,
    });

    const limited = await replay(
      failedWith({ type: 'provider.api', message: 'Too many requests', status: 429 }),
    );
    expect(limited.turn?.error?.code).toBe('rate_limit');
    const denied = await replay(
      failedWith({ type: 'provider.api', message: 'Invalid API key', status: 401 }),
    );
    expect(denied.turn?.error?.code).toBe('auth_required');
  });
});

describe('OpenCode 2.x message store as turn records', () => {
  const user = { id: USER, type: 'user', text: 'run it', time: { created: 1 } };
  const step1 = {
    id: STEP1,
    type: 'assistant',
    agent: 'build',
    model: MODEL,
    time: { created: 2, completed: 3 },
    finish: 'tool-calls',
    tokens: TOKENS,
    content: [
      { type: 'reasoning', text: '' },
      { type: 'text', text: 'Running.' },
      {
        type: 'tool',
        id: 'call_1',
        name: 'shell',
        state: {
          status: 'completed',
          input: { command: 'echo hi' },
          content: [{ type: 'text', text: 'hi\n' }],
          metadata: { exit: 0 },
        },
        time: { created: 2 },
      },
    ],
  };
  const running = {
    ...step1,
    id: STEP2,
    time: { created: 4 },
    finish: undefined,
    content: [],
  };

  test('the newest step of a running turn names its user message, read past the window', async () => {
    const { client } = fake({ entries: [running, step1, user] });
    const page = await client.session.messages(
      { sessionID: SID, limit: 1 },
      { signal: AbortSignal.timeout(5_000) },
    );
    const records = z
      .array(z.looseObject({ info: z.unknown(), parts: z.array(z.unknown()) }))
      .parse(page.data);
    expect(records).toHaveLength(1);
    const info = OpenCodeMessageSchema.parse(records[0]?.info);
    expect(info).toMatchObject({ id: STEP2, role: 'assistant', parentID: USER });
    expect(info.time.completed).toBeUndefined();
    expect(page.response.headers.get('X-Next-Cursor')).toBe('1');
  });

  test('a failed execution is the terminal record; a turn ended on its step adds none', async () => {
    const failed = {
      id: 'msg_idle1',
      type: 'idle',
      outcome: 'failed',
      time: { created: 5 },
      error: { type: 'ProviderError', message: 'quota' },
    };
    const { client } = fake({ entries: [failed, step1, user] });
    const all = z
      .array(
        z.looseObject({
          info: z.looseObject({
            id: z.string(),
            role: z.string(),
            parentID: z.string().optional(),
            error: z.looseObject({ name: z.string() }).optional(),
          }),
          parts: z.array(z.unknown()),
        }),
      )
      .parse(
        (
          await client.session.messages(
            { sessionID: SID, limit: 10 },
            { signal: AbortSignal.timeout(5_000) },
          )
        ).data,
      );
    expect(
      all.map((record) => [record.info.id, record.info.role, record.info.parentID]),
    ).toEqual([
      [USER, 'user', undefined],
      [STEP1, 'assistant', USER],
      ['msg_idle1', 'assistant', USER],
    ]);
    expect(all[2]?.info.error?.name).toBe('ProviderError');
    for (const record of all)
      for (const part of record.parts) OpenCodePartSchema.parse(part);

    const stopped = {
      ...step1,
      id: STEP2,
      finish: 'stop',
      content: [{ type: 'text', text: 'DONE' }],
    };
    const idle = {
      id: 'msg_idle2',
      type: 'idle',
      outcome: 'succeeded',
      time: { created: 6 },
    };
    const ended = fake({ entries: [idle, stopped, step1, user] });
    const last = z
      .array(z.looseObject({ info: z.looseObject({ id: z.string() }) }))
      .parse(
        (
          await ended.client.session.messages(
            { sessionID: SID, limit: 10 },
            { signal: AbortSignal.timeout(5_000) },
          )
        ).data,
      );
    expect(last.map((record) => record.info.id)).toEqual([USER, STEP1, STEP2]);
  });
});

describe('OpenCode 2.x readiness', () => {
  test('a server that has not loaded its plugins is not ready yet', async () => {
    const { client } = fake({ plugins: [[], [{ id: 'opencode.agent' }]] });
    await expect(client.global.health()).rejects.toThrow(
      'has not loaded its configuration yet',
    );
    expect((await client.global.health()).data).toEqual({
      healthy: true,
      version: '2.4.5',
    });
  });
});

describe('OpenCode 2.x requests and input', () => {
  test('permissions and forms are pending requests answered on their session', async () => {
    const { client, calls } = fake({});
    const permissions = (await client.permission.list()).data;
    expect(permissions).toEqual([
      {
        id: 'per_1',
        sessionID: SID,
        permission: 'shell',
        patterns: ['echo hi'],
        always: ['echo *'],
        tool: { messageID: STEP1, callID: 'call_1' },
      },
    ]);
    await client.permission.reply({ requestID: 'per_1', reply: 'always' });
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      path: `/api/session/${SID}/permission/per_1/reply`,
      body: { decision: 'always' },
    });
    expect((await client.question.list()).data).toMatchObject([
      {
        questions: [
          {
            header: 'Color',
            multiple: false,
            options: [{ label: 'Red' }, { label: 'Green' }],
          },
          { header: 'tags', multiple: true, options: [{ label: 'One' }] },
        ],
      },
    ]);
    await client.question.reply({ requestID: 'frm_1', answers: [['Green'], ['One']] });
    expect(calls.at(-1)).toMatchObject({
      path: `/api/session/${SID}/form/frm_1/reply`,
      body: { answer: { color: 'g', tags: ['t1'] } },
    });
  });

  test('a prompt switches the session model only when it differs and carries its message id', async () => {
    const same = fake({});
    await same.client.session.promptAsync({
      sessionID: SID,
      messageID: USER,
      model: { providerID: 'provider-a', modelID: 'model-a' },
      parts: [{ type: 'text', text: 'hello' }],
    });
    expect(same.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET /api/session/${SID}`,
      `POST /api/session/${SID}/prompt`,
    ]);
    expect(same.calls.at(-1)?.body).toEqual({ id: USER, text: 'hello' });

    const other = fake({});
    await other.client.session.promptAsync({
      sessionID: SID,
      messageID: USER,
      model: { providerID: 'provider-b', modelID: 'model-b' },
      agent: 'plan',
      parts: [{ type: 'text', text: 'hello' }],
    });
    expect(other.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET /api/session/${SID}`,
      `POST /api/session/${SID}/model`,
      `POST /api/session/${SID}/agent`,
      `POST /api/session/${SID}/prompt`,
    ]);
    expect(other.calls[1]?.body).toEqual({
      model: { id: 'model-b', providerID: 'provider-b' },
    });
  });

  test('a refusal names the route and status, not the body', async () => {
    const { client } = fake({});
    await expect(
      client.session.message({ sessionID: SID, messageID: 'msg_missing' }),
    ).rejects.toThrow(
      'OpenCode GET /api/session/:id/message/:messageID failed with 404 (MessageNotFoundError)',
    );
  });
});
