import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { histFile } from '../src/agent/claude/resume.ts';
import { TranscriptMessageSchema } from '../src/agent/transcript/messageSchema.ts';
import { formatChatInjection } from '../src/chat/format.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { nativeTranscriptPath } from '../src/context/claude.ts';
import {
  type TranscriptEvent,
  TranscriptEventSchema,
} from '../src/context/transcriptEventSchema.ts';
import { answerPeerOperation } from '../src/control/peerOperation.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import {
  type ConversationClient,
  type ConversationFeed,
  type ConversationSnapshot,
  openConversation,
} from '../src/conversation/feed.ts';
import type { runPeer } from '../src/fleet/transport.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import type { MachineConfig, TranscriptMessage } from '../src/types.ts';
import { offTheWire, present, standIn } from './helpers/present.ts';
import { makeChatMessage, makeMachine, makePeer, makeSession } from './helpers.ts';

/**
 * A conversation as a client keeps it: opened at its end, followed as its file is written, paged up
 * to its beginning — through a real daemon, and through one for a session of another machine.
 */

/** A stored message with nothing beyond what is said of it. */
const message = (said: Partial<TranscriptMessage>) =>
  TranscriptMessageSchema.parse({
    createdAt: null,
    title: null,
    toolName: null,
    toolCallId: null,
    status: null,
    rawType: null,
    done: true,
    result: null,
    input: null,
    resultText: null,
    ...said,
  });

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
});

const line = (record: object) => `${JSON.stringify(record)}\n`;
const said = (n: number, text = `message ${n}`) =>
  line({
    uuid: `m-${n}`,
    timestamp: new Date(Date.UTC(2026, 8, 2, 10) + n * 1000).toISOString(),
    type: n % 2 === 1 ? 'user' : 'assistant',
    message: {
      role: n % 2 === 1 ? 'user' : 'assistant',
      content: [{ type: 'text', text }],
    },
  });
const called = (n: number, id: string) =>
  line({
    uuid: `c-${n}`,
    timestamp: '2026-09-02T11:00:00.000Z',
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'bun test' } }],
    },
  });
const answered = (n: number, id: string) =>
  line({
    uuid: `r-${n}`,
    timestamp: '2026-09-02T11:00:09.000Z',
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: 'one\ntwo' }],
    },
  });

/** What a stream says of the whole conversation. */
const totals = {
  stats: { messages: 0, user: 0, assistant: 0, toolCalls: 0, thinking: 0 },
  mtimeMs: null,
};
const about = {
  ...totals,
  session: { name: 'agent-b', uuid: 'u', rc: 'agent-b', dir: '/work', machine: 'host-b' },
  source: { kind: 'claude', path: '/log.jsonl', available: true, error: null },
};
type Peers = Record<string, ReturnType<typeof createControlClient>>;
/** The hop to another machine without the network: its own daemon answers. */
const hop =
  (peers: Peers, calls: string[]): typeof runPeer =>
  async (_m, machine, _alias, argv, options) => {
    const [, , key = ''] = argv;
    const input = JSON.parse(options?.stdin ?? '').input;
    calls.push(input.cursor === null ? 'end' : `after ${input.cursor}`);
    const far: object | undefined = peers[machine];
    if (far === undefined) throw new Error(`no machine ${machine}`);
    const answer = await answerPeerOperation(
      key,
      options?.stdin ?? '',
      (operation, asked) => Reflect.get(far, operation)(asked),
    );
    return {
      code: 0,
      stdout: JSON.stringify(answer),
      stderr: '',
      transportFailed: false,
      delivery: 'received',
    };
  };

async function daemon(
  root: string,
  rcPrefix: string,
  extra: Partial<MachineConfig> = {},
) {
  const base = join(root, rcPrefix);
  const dir = join(base, 'work');
  mkdirSync(dir, { recursive: true });
  const m = makeMachine({
    rcPrefix,
    stateDir: join(base, 'state'),
    projectsDir: join(base, 'projects'),
    ...extra,
  });
  mkdirSync(m.stateDir, { recursive: true });
  return { m, dir };
}

async function serve(m: MachineConfig, run?: typeof runPeer) {
  const publisher = new ControlPublisher(m);
  const owned = createControlServer(
    m,
    publisher,
    undefined,
    undefined,
    undefined,
    run === undefined ? {} : { runPeer: run },
  );
  const client = createControlClient({ socket: controlSocket(m) });
  cleanup.push(async () => {
    await client.close();
    publisher.close();
    await owned.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await owned.observability.close();
  });
  return client;
}

async function setup(lines: string) {
  const root = mkdtempSync('/tmp/stitchmux-feed-');
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { m, dir } = await daemon(root, 'host-b');
  const session = makeSession({ name: 'agent-b', dir, agent: 'claude' });
  await writeSessionsUnlocked(m, [session]);
  const file = histFile(dir, session.uuid, m.projectsDir);
  mkdirSync(dirname(file), { recursive: true });
  if (lines !== '') writeFileSync(file, lines);
  const client = await serve(m);
  return { root, m, file, client, target: managedPeer('host-b', session) };
}

async function until(
  feed: ConversationFeed,
  met: (now: ConversationSnapshot) => boolean,
): Promise<ConversationSnapshot> {
  const limit = Date.now() + 15_000;
  while (!met(feed.getSnapshot())) {
    if (Date.now() > limit)
      throw new Error(
        `never came: ${JSON.stringify(feed.getSnapshot()).slice(0, 2_000)}`,
      );
    await Bun.sleep(20);
  }
  return feed.getSnapshot();
}
const texts = ({ entries }: ConversationSnapshot) =>
  entries.map((entry) => ('text' in entry ? entry.text : entry.kind));
const messages = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `message ${from + index}`);
const written = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => said(from + index)).join('');

test('a feed opens at the end, takes what is written, and goes up to the beginning', async () => {
  const { file, client, target } = await setup(written(1, 230));
  const feed = openConversation({ client, target, pageLines: 50 });
  cleanup.push(() => feed.close());
  let told = 0;
  feed.subscribe(() => told++);
  const opened = await until(feed, ({ status }) => status === 'open');
  expect(texts(opened)).toEqual(messages(181, 230));
  expect(opened.reachedStart).toBe(false);
  // Beside the messages, what the storage says of all of them: no second question for it.
  const asked = await client['transcript.read']({ target, tail: 1 });
  const { session, source, stats, cursor } = asked;
  expect(opened.about).toEqual({ session, source, stats, mtimeMs: cursor.mtimeMs });
  expect(opened.about?.stats.messages).toBe(230);

  appendFileSync(file, written(231, 232));
  const grown = await until(feed, (now) => now.messages.length === 52);
  expect(grown.about?.stats.messages).toBe(232);
  expect(grown.about?.session).toEqual(session);
  expect(texts(grown)).toEqual(messages(181, 232));
  // What did not change is the same object: a list draws only the two new rows.
  expect(grown.entries[0]).toBe(present(opened.entries[0], 'opened.entries[0]'));
  expect(told).toBeGreaterThan(0);

  const reading = feed.older();
  appendFileSync(file, said(233));
  await reading;
  while (!feed.getSnapshot().reachedStart) {
    await feed.older();
    await Bun.sleep(80);
  }
  const whole = await until(feed, (now) => now.messages.length === 233);
  expect(texts(whole)).toEqual(messages(1, 233));
  expect(whole.progress).toBe(1);
});

test('a call and its result are one entry, whenever the result comes', async () => {
  const { file, client, target } = await setup(said(1) + called(2, 'call-1'));
  const feed = openConversation({ client, target });
  cleanup.push(() => feed.close());
  const running = await until(feed, ({ entries }) => entries.length === 2);
  expect(running.entries[1]).toMatchObject({
    kind: 'tool',
    step: { kind: 'command', subject: null },
    state: 'running',
  });
  appendFileSync(file, answered(3, 'call-1') + said(4));
  const ended = await until(feed, ({ entries }) => entries.length === 3);
  expect(ended.entries[1]).toMatchObject({
    kind: 'tool',
    state: 'ok',
    output: 'one\ntwo',
  });
});

test('a session without a word is empty, says why, and opens with its first one', async () => {
  const { file, client, target } = await setup('');
  const feed = openConversation({ client, target });
  cleanup.push(() => feed.close());
  const empty = await until(feed, ({ status }) => status === 'empty');
  expect(empty).toMatchObject({ reason: 'no messages yet', code: null });
  writeFileSync(file, said(1));
  expect(texts(await until(feed, ({ status }) => status === 'open'))).toEqual([
    'message 1',
  ]);
});

test('what was sent stands at the end until the stored conversation has it', async () => {
  const { file, client, target } = await setup(written(1, 2));
  const feed = openConversation({ client, target });
  cleanup.push(() => feed.close());
  await until(feed, ({ status }) => status === 'open');
  feed.add({ messageId: 'typed-1', text: 'message 3', at: '2026-09-02T10:00:03.000Z' });
  feed.add({ messageId: 'refused', text: 'never sent' });
  const sent = await until(feed, ({ entries }) => entries.length === 4);
  expect(sent.entries.at(-2)?.id).toBe('sent:typed-1');
  feed.remove('refused');
  appendFileSync(file, said(3));
  const stored = await until(feed, (now) => now.messages.length === 3);
  expect(texts(stored)).toEqual(messages(1, 3));
});

test('the same words sent twice are two messages, and a letter with those words is neither', async () => {
  const { file, client, target } = await setup(written(1, 2));
  const feed = openConversation({ client, target });
  cleanup.push(() => feed.close());
  await until(feed, ({ status }) => status === 'open');
  const at = '2026-09-02T10:00:03.000Z';
  const typed = (n: number, text: string) =>
    line({
      uuid: `m-${n}`,
      timestamp: at,
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
    });
  const letter = formatChatInjection(
    makeChatMessage({
      from: makePeer({ session: 'agent-a' }),
      to: target,
      body: 'again',
    }),
  );
  feed.add({ messageId: 'typed-1', text: 'again', at });
  feed.add({ messageId: 'typed-2', text: 'again', at });
  const ids = (now: ConversationSnapshot) => now.entries.slice(2).map(({ id }) => id);
  expect(ids(await until(feed, ({ entries }) => entries.length === 4))).toEqual([
    'sent:typed-1',
    'sent:typed-2',
  ]);
  appendFileSync(file, typed(3, letter));
  expect(ids(await until(feed, (now) => now.messages.length === 3))).toEqual([
    'm-3:0',
    'sent:typed-1',
    'sent:typed-2',
  ]);
  appendFileSync(file, typed(4, 'again'));
  expect(ids(await until(feed, (now) => now.messages.length === 4))).toEqual([
    'm-3:0',
    'm-4:0',
    'sent:typed-2',
  ]);
  appendFileSync(file, typed(5, 'again'));
  expect(ids(await until(feed, (now) => now.messages.length === 5))).toEqual([
    'm-3:0',
    'm-4:0',
    'm-5:0',
  ]);
});

test('a wrong target is refused, and the feed says so and stops asking', async () => {
  const { client, target } = await setup(said(1));
  const feed = openConversation({ client, target: { ...target, session: 'agent-z' } });
  cleanup.push(() => feed.close());
  const failed = await until(feed, ({ status }) => status === 'failed');
  expect(failed.reason).toContain('unavailable');
  expect(failed.code).toBe('IDENTITY_MISMATCH');
});

test('a session of another machine is followed through its own daemon, a line at a time', async () => {
  const { root, file, client: far, target } = await setup(written(1, 120));
  const calls: string[] = [];
  const { m } = await daemon(root, 'host-a', { fleet: { 'host-b': 'host-b' } });
  const near = await serve(m, hop({ 'host-b': far }, calls));
  const feed = openConversation({ client: near, target, pageLines: 40 });
  cleanup.push(() => feed.close());
  expect(texts(await until(feed, ({ status }) => status === 'open'))).toEqual(
    messages(81, 120),
  );
  await Bun.sleep(4_000);
  // Nothing was written: it was asked only for what comes after the last line.
  expect(new Set(calls.slice(1))).toEqual(new Set(['after 120']));
  appendFileSync(file, said(121));
  expect(texts(await until(feed, (now) => now.messages.length === 41))).toEqual(
    messages(81, 121),
  );
});

test('a reading larger than a frame comes in parts and is shown whole', async () => {
  const long = 'x'.repeat(60_000);
  const { client, target } = await setup(
    Array.from({ length: 40 }, (_, index) =>
      said(index + 1, `${index + 1} ${long}`),
    ).join(''),
  );
  const stop = new AbortController();
  const events = [];
  for await (const event of await client.watchTranscript.withOptions(
    { target, textLimit: 65_536 },
    { signal: stop.signal },
  )) {
    events.push(TranscriptEventSchema.parse(event));
    if (event.type !== 'unavailable' && !event.more) break;
  }
  stop.abort();
  expect(events.length).toBeGreaterThan(2);
  expect(events.map(({ type }) => type)).toEqual([
    'opened',
    ...Array.from({ length: events.length - 1 }, () => 'changed' as const),
  ]);
  const feed = openConversation({ client, target, textLimit: 65_536 });
  cleanup.push(() => feed.close());
  const sizes = new Set<number>();
  feed.subscribe(() => sizes.add(feed.getSnapshot().messages.length));
  await until(feed, ({ status }) => status === 'open');
  expect([...sizes].filter((size) => size > 0)).toEqual([40]);
});

test('a long run stays whole while the daemon stops reading its beginning again', async () => {
  const { file, client, target } = await setup(written(1, 10));
  const feed = openConversation({ client, target, pageLines: 10 });
  cleanup.push(() => feed.close());
  await until(feed, ({ status }) => status === 'open');
  // Three pages of recent lines are read again; beyond them only the last one is.
  for (const from of [11, 31, 51, 71]) {
    appendFileSync(file, written(from, from + 19));
    await until(feed, (now) => now.messages.length === from + 19);
  }
  expect(texts(feed.getSnapshot())).toEqual(messages(1, 90));
});

test('another conversation in the place of the first starts the feed over', async () => {
  const { file, client, target } = await setup(written(1, 30));
  const feed = openConversation({ client, target, pageLines: 10 });
  cleanup.push(() => feed.close());
  await until(feed, ({ status }) => status === 'open');
  await feed.older();
  await until(feed, (now) => now.messages.length === 30);
  writeFileSync(file, said(1, 'begun again'));
  expect(texts(await until(feed, (now) => now.messages.length === 1))).toEqual([
    'begun again',
  ]);
});

test('a message says what its text and its call mean, to every reader the same', async () => {
  const user = (n: number, content: string) =>
    line({
      uuid: `u-${n}`,
      timestamp: '2026-09-02T10:00:00.000Z',
      type: 'user',
      message: { role: 'user', content },
    });
  const { client, target } = await setup(
    user(1, '<command-name>/compact</command-name><command-args>short</command-args>') +
      user(2, 'Look:\n<pasted_content id="a1">\nERROR 1\n</pasted_content id="a1">') +
      user(3, 'Plain') +
      line({
        uuid: 'e-1',
        timestamp: '2026-09-02T10:00:05.000Z',
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'read-1',
              name: 'Read',
              input: { file_path: '/w/a.ts' },
            },
          ],
        },
      }),
  );
  const read = await client['transcript.read']({ target, tail: 10 });
  expect(read.messages.map(({ parts, step }) => parts ?? step ?? null)).toMatchObject([
    [{ type: 'note', note: { kind: 'command', name: '/compact', args: 'short' } }],
    [
      { type: 'text', text: 'Look:' },
      { type: 'pasted', text: 'ERROR 1' },
    ],
    null,
    { kind: 'read', subject: '/w/a.ts' },
  ]);
  const feed = openConversation({ client, target });
  cleanup.push(() => feed.close());
  const { entries } = await until(feed, ({ status }) => status === 'open');
  expect(entries.map(({ kind }) => kind)).toEqual(['notice', 'user', 'user', 'tool']);
});

test('a call that waited while the conversation went on still gets its result', async () => {
  const { file, client, target } = await setup(said(1) + called(2, 'long'));
  const feed = openConversation({ client, target, pageLines: 5 });
  cleanup.push(() => feed.close());
  await until(feed, ({ status }) => status === 'open');
  appendFileSync(file, written(3, 40));
  await until(feed, (now) => now.messages.length === 40);
  appendFileSync(file, answered(41, 'long'));
  const ended = await until(
    feed,
    ({ entries }) => entries[1]?.kind === 'tool' && entries[1].state === 'ok',
  );
  expect(ended.entries).toHaveLength(40);
});

test('a reading that comes in parts is shown whole, with a page read between them', async () => {
  const stored = (seq: number) =>
    message({
      id: `m-${seq}`,
      seq,
      role: 'assistant',
      kind: 'message',
      text: `message ${seq}`,
    });
  const list = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => stored(from + index));
  const window = (firstLine: number, lastLine: number) => ({
    firstLine,
    lastLine,
    reachedStart: firstLine === 1,
    earlierFiles: 0,
  });
  const steps = [0, 1, 2].map(() => Promise.withResolvers<void>());
  async function* events(signal: AbortSignal): AsyncGenerator<TranscriptEvent> {
    const change = {
      type: 'changed' as const,
      ...totals,
      lastLine: 30,
      removed: [],
    };
    yield {
      type: 'opened',
      conversation: 'a',
      ...about,
      window: window(11, 20),
      messages: list(11, 15),
      more: true,
    };
    await steps[0]?.promise;
    yield { ...change, lastLine: 20, messages: list(16, 20), more: false };
    await steps[1]?.promise;
    yield { ...change, messages: list(21, 25), more: true };
    await steps[2]?.promise;
    yield { ...change, messages: list(26, 30), more: false };
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
  }
  const client = standIn<ConversationClient>({
    watchTranscript: {
      withOptions: (_: unknown, { signal }: { signal: AbortSignal }) => events(signal),
    },
    'transcript.read': {
      withOptions: async () => ({
        source: { available: true, error: null },
        window: window(1, 10),
        messages: list(1, 10),
      }),
    },
  });
  const feed = openConversation({ client, target: standIn({}) });
  cleanup.push(() => feed.close());
  const pass = async (step: number) => {
    await Bun.sleep(120);
    steps[step]?.resolve();
  };
  await Bun.sleep(120);
  expect(feed.getSnapshot()).toMatchObject({ status: 'opening', messages: [] });
  await pass(0);
  await until(feed, (now) => now.messages.length === 10);
  await pass(1);
  await Bun.sleep(120);
  await feed.older();
  expect(texts(await until(feed, (now) => now.messages.length === 20))).toEqual(
    messages(1, 20),
  );
  await pass(2);
  expect(texts(await until(feed, (now) => now.messages.length === 30))).toEqual(
    messages(1, 30),
  );
});

test('what a runtime is saying stands at the end until the storage has it', async () => {
  const text = 'It is done.';
  const reply = message({
    id: 'm-2',
    seq: 2,
    role: 'assistant',
    kind: 'message',
    createdAt: '2026-09-02T10:00:01.000Z',
    text,
  });
  const isStored = Promise.withResolvers<void>();
  const isSaid = Promise.withResolvers<void>();
  const forever = (signal: AbortSignal) =>
    new Promise((resolve) => signal.addEventListener('abort', resolve));
  async function* events(signal: AbortSignal): AsyncGenerator<TranscriptEvent> {
    const window = { firstLine: 1, lastLine: 1, reachedStart: true, earlierFiles: 0 };
    yield {
      type: 'opened',
      conversation: 'a',
      ...about,
      window,
      messages: [],
      more: false,
    };
    await isStored.promise;
    yield {
      type: 'changed',
      ...totals,
      lastLine: 2,
      messages: [reply],
      removed: [],
      more: false,
    };
    await forever(signal);
  }
  const frame = (sequence: number, said: string, complete: boolean) => ({
    status: 'live' as const,
    generation: 'g',
    sequence,
    reset: sequence === 1 ? ('initial' as const) : null,
    baseline: [],
    state: complete ? ('idle' as const) : ('working' as const),
    turn: {
      id: 't',
      status: complete ? ('completed' as const) : ('inProgress' as const),
    },
    records: [
      {
        sequence,
        at: '2026-09-02T10:00:00.000Z',
        kind: 'assistant' as const,
        operation: 'replace' as const,
        turnId: 't',
        itemId: 'i',
        revision: sequence,
        offsetBytes: 0,
        omittedBytes: 0,
        totalBytes: said.length,
        prefixKnown: true,
        text: said,
        complete,
        status: null,
        tool: null,
      },
    ],
  });
  async function* frames(signal: AbortSignal) {
    yield frame(1, 'It is', false);
    await isSaid.promise;
    yield frame(2, text, true);
    await forever(signal);
  }
  type Options = { signal: AbortSignal };
  const client = standIn<ConversationClient>({
    watchTranscript: { withOptions: (_: unknown, { signal }: Options) => events(signal) },
    watchNative: { withOptions: (_: unknown, { signal }: Options) => frames(signal) },
  });
  const feed = openConversation({ client, target: standIn({}), live: true });
  cleanup.push(() => feed.close());
  const writing = await until(feed, ({ entries }) => entries.length === 1);
  expect(writing.entries[0]).toMatchObject({
    kind: 'assistant',
    text: 'It is',
    streaming: true,
  });
  expect(writing.native?.turn?.status).toBe('inProgress');
  isSaid.resolve();
  await until(
    feed,
    ({ entries: [entry] }) => entry?.kind === 'assistant' && !entry.streaming,
  );
  isStored.resolve();
  const stored = await until(feed, (now) => now.messages.length === 1);
  expect(stored.entries.map(({ id }) => id)).toEqual(['m-2']);
});

/** A runtime's feed made of the frames given, and a storage that says nothing. */
async function live(...given: object[]) {
  const steps = given.map(() => Promise.withResolvers<void>());
  const forever = (signal: AbortSignal) =>
    new Promise((resolve) => signal.addEventListener('abort', resolve));
  type Options = { signal: AbortSignal };
  const client = standIn<ConversationClient>({
    watchTranscript: {
      async *withOptions(
        _: unknown,
        { signal }: Options,
      ): AsyncGenerator<TranscriptEvent> {
        const window = { firstLine: 1, lastLine: 1, reachedStart: true, earlierFiles: 0 };
        yield {
          type: 'opened',
          conversation: 'a',
          ...about,
          window,
          messages: [],
          more: false,
        };
        await forever(signal);
      },
    },
    watchNative: {
      async *withOptions(_: unknown, { signal }: Options) {
        for (const [index, frame] of given.entries()) {
          await steps[index]?.promise;
          yield {
            status: 'live',
            generation: 'g',
            sequence: index + 1,
            reset: index === 0 ? 'initial' : null,
            baseline: [],
            records: [],
            state: 'working',
            turn: null,
            ...frame,
          };
        }
        await forever(signal);
      },
    },
  });
  const feed = openConversation({ client, target: standIn({}), live: true });
  cleanup.push(() => feed.close());
  const come = async (index: number) => {
    steps[index]?.resolve();
    return until(feed, ({ native }) => native?.sequence === index + 1);
  };
  await until(feed, ({ status }) => status !== 'opening');
  return { feed, come };
}
const record = (turnId: string, itemId: string, over: object = {}) => ({
  sequence: 1,
  at: '2026-09-02T10:00:00.000Z',
  kind: 'assistant',
  operation: 'replace',
  turnId,
  itemId,
  revision: 1,
  offsetBytes: 0,
  omittedBytes: 0,
  totalBytes: 6,
  prefixKnown: true,
  text: itemId,
  complete: true,
  status: null,
  tool: null,
  ...over,
});
const shown = (now: ConversationSnapshot) =>
  now.entries.map((entry) => ('text' in entry ? entry.text : entry.kind));

test('what a frame of the runtime does not have has ended, but for the lists of a reading in parts', async () => {
  const plan = { entries: [] };
  const { come } = await live(
    { deliveryHold: { reason: 'menu' }, plan, turn: { id: 't', status: 'inProgress' } },
    { turn: { id: 't', status: 'inProgress' } },
  );
  expect((await come(0)).native).toMatchObject({
    deliveryHold: { reason: 'menu' },
    plan,
  });
  const next = (await come(1)).native;
  expect(next).not.toHaveProperty('deliveryHold');
  expect(next).toMatchObject({ plan });
});

test('what is sent stands above the turn it began and below what was said before', async () => {
  const turn = (id: string, messageId?: string) => ({
    turn: { id, status: 'inProgress', ...(messageId === undefined ? {} : { messageId }) },
  });
  const { feed, come } = await live(
    { ...turn('t0'), records: [record('t0', 'before')] },
    { ...turn('t1'), records: [record('t1', 'answer', { sequence: 2 })] },
    { ...turn('t2', 'm3'), records: [record('t2', 'other answer', { sequence: 3 })] },
  );
  await come(0);
  feed.add({ messageId: 'm2', text: 'question' });
  expect(shown(await until(feed, ({ entries }) => entries.length === 2))).toEqual([
    'before',
    'question',
  ]);
  expect(shown(await come(1))).toEqual(['before', 'question', 'answer']);
  // Sent next; the runtime says that the turn after it was begun by another message.
  feed.add({ messageId: 'm4', text: 'later' });
  const last = await come(2);
  expect(shown(last)).toEqual(['before', 'question', 'answer', 'other answer', 'later']);
  expect(last.entries.map(({ turnId }) => turnId)).toEqual([
    't0',
    null,
    't1',
    't2',
    null,
  ]);
  // Said to be sent after its turn has begun and has been answered.
  feed.add({ messageId: 'm3', text: 'other question' });
  const all = await until(feed, ({ entries }) => entries.length === 6);
  expect(shown(all).slice(3)).toEqual(['other question', 'other answer', 'later']);
});

test('the end of a failed turn says why by its code, with words or without', async () => {
  const error = { code: 'RATE_LIMITED', message: 'Try later', retryable: true };
  const { come } = await live({
    turn: { id: 't', status: 'failed' },
    records: [
      record('t', 'end', {
        kind: 'terminal',
        status: 'failed',
        text: null,
        totalBytes: 0,
        error,
      }),
    ],
  });
  expect((await come(0)).entries).toMatchObject([
    { kind: 'notice', level: 'error', text: 'Try later', turnId: 't', error },
  ]);
});

test('a native session opened before its first word is followed once it has one', async () => {
  const root = mkdtempSync('/tmp/stitchmux-feed-');
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { m, dir } = await daemon(root, 'host-b');
  const id = crypto.randomUUID();
  const session = makeSession({
    name: 'agent-b',
    dir,
    agent: 'claude',
    runtime: 'native',
    nativeSession: { id, runtime: 'claude', version: '2.1.0' },
  });
  await writeSessionsUnlocked(m, [session]);
  const client = await serve(m);
  const feed = openConversation({ client, target: managedPeer('host-b', session) });
  cleanup.push(() => feed.close());
  expect((await until(feed, ({ status }) => status !== 'opening')).status).toBe('empty');
  const file = nativeTranscriptPath(session, m);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, written(1, 2));
  expect(texts(await until(feed, ({ status }) => status !== 'empty'))).toEqual(
    messages(1, 2),
  );
});

test('a picture is read by its address, on this machine and through another', async () => {
  const data = Buffer.from('a picture').toString('base64');
  const source = { type: 'base64', media_type: 'image/png', data };
  const message = { role: 'user', content: [{ type: 'image', source }] };
  // A line that only names the record comes first, and the picture's own is cut by a read of the file.
  const long = 'x'.repeat(4 * 1024 * 1024 - 60 - said(1, 'about pic-1 ').length);
  const far = await setup(
    said(1, `about pic-1 ${long}`) +
      line({ uuid: 'pic-1', type: 'user', message }) +
      said(3),
  );
  const { m } = await daemon(far.root, 'host-a', { fleet: { 'host-b': 'host-b' } });
  const near = await serve(m, hop({ 'host-b': far.client }, []));
  const { target } = far;
  const { image } =
    (await far.client['transcript.read']({ target, tail: 2 })).messages.find(
      ({ kind }) => kind === 'image',
    ) ?? {};
  if (image == null) throw new Error('no picture');
  for (const client of [far.client, near])
    expect(await client['transcript.image']({ target, address: image.address })).toEqual(
      standIn({
        address: image.address,
        mediaType: 'image/png',
        digest: present(image.digest, 'a digest'),
        base64: data,
      }),
    );
  expect(near['transcript.image']({ target, address: 'pic-1#4' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

/** Two feeds that say what they are told to, each when it is told to. */
async function both() {
  const told: Record<'stored' | 'said', PromiseWithResolvers<unknown>> = {
    stored: Promise.withResolvers(),
    said: Promise.withResolvers(),
  };
  async function* each(key: 'stored' | 'said', signal: AbortSignal) {
    for (;;) {
      const next = await Promise.race([
        told[key].promise,
        new Promise<null>((resolve) =>
          signal.addEventListener('abort', () => resolve(null)),
        ),
      ]);
      if (next === null) return;
      told[key] = Promise.withResolvers();
      yield offTheWire(next);
    }
  }
  type Options = { signal: AbortSignal };
  const client = standIn<ConversationClient>({
    watchTranscript: {
      withOptions: (_: unknown, { signal }: Options) => each('stored', signal),
    },
    watchNative: {
      withOptions: (_: unknown, { signal }: Options) => each('said', signal),
    },
  });
  const feed = openConversation({ client, target: standIn({}), live: true });
  cleanup.push(() => feed.close());
  let [lastLine, sequence] = [0, 0];
  const window = { firstLine: 1, lastLine: 0, reachedStart: true, earlierFiles: 0 };
  told.stored.resolve({
    ...{ type: 'opened', conversation: 'a', ...about, window, messages: [], more: false },
  });
  await until(feed, ({ status }) => status === 'open');
  return {
    feed,
    async store(...messages: object[]) {
      const from = lastLine;
      lastLine += messages.length;
      told.stored.resolve({
        ...{ type: 'changed', ...totals, lastLine, removed: [], more: false },
        messages: messages.map((message, index) => ({
          seq: from + index + 1,
          role: 'assistant',
          kind: 'message',
          toolCallId: null,
          ...message,
        })),
      });
      return until(feed, (now) => now.messages.length === lastLine);
    },
    async say(turnId: string, isOver: boolean, ...records: object[]) {
      sequence += 1;
      told.said.resolve({
        ...{
          status: 'live',
          generation: 'g',
          sequence,
          reset: sequence === 1 ? ('initial' as const) : null,
        },
        ...{ baseline: [], records, state: isOver ? 'idle' : 'working' },
        turn: { id: turnId, status: isOver ? 'completed' : 'inProgress' },
      });
      return until(feed, ({ native }) => native?.sequence === sequence);
    },
  };
}
const second = (n: number) => new Date(Date.UTC(2026, 8, 2, 10, 0, n)).toISOString();
const ids = (now: ConversationSnapshot) =>
  now.entries.map(({ id }) => (id.startsWith('live:') ? 'live' : id));

test('an answer stored before its last word is heard is shown once', async () => {
  const { store, say } = await both();
  const text = (over: object) => record('t', 'i', { revision: 1, ...over });
  await say('t', false, text({ at: second(1), text: 'It is', complete: false }));
  expect(
    ids(
      await store({ id: 's1', turnId: 'other', createdAt: second(2), text: 'It is so' }),
    ),
  ).toEqual(['s1']);
  // The rest of it comes now, and then the end of its turn: still the same answer.
  const rest = text({ operation: 'append', offsetBytes: 5, at: second(2), text: ' so' });
  expect(ids(await say('t', false, rest))).toEqual(['s1']);
  const end = record('t', 'end', { kind: 'terminal', text: null, status: 'completed' });
  expect(ids(await say('t', true, end))).toEqual(['s1']);
});

test('the same words said again are not the answer that is stored', async () => {
  const { store, say } = await both();
  const done = (turn: string, item: string, at: string) =>
    record(turn, item, { text: 'Done.', totalBytes: 5, at });
  await say('t1', true, done('t1', 'a', second(1)));
  expect(
    ids(await store({ id: 's1', turnId: 't1', createdAt: second(1), text: 'Done.' })),
  ).toEqual(['s1']);
  // Twice in the next turn; its own question is stored, so its answers are looked for by the turn,
  // whatever the clock beside them says.
  const asked = {
    id: 'q2',
    turnId: 't2',
    createdAt: second(8),
    role: 'user',
    text: 'Again',
  };
  await store(asked);
  expect(ids(await say('t2', false, done('t2', 'b', second(9))))).toEqual([
    's1',
    'q2',
    'live',
  ]);
  await say('t2', false, done('t2', 'c', second(10)));
  expect(
    ids(await store({ id: 's2', turnId: 't2', createdAt: second(7), text: 'Done.' })),
  ).toEqual(['s1', 'q2', 's2', 'live']);
  expect(
    ids(await store({ id: 's3', turnId: 't2', createdAt: second(10), text: 'Done.' })),
  ).toEqual(['s1', 'q2', 's2', 's3']);
});

test('an answer is told from an older one by time where the storage does not name its turn', async () => {
  const { store, say } = await both();
  await store({ id: 's1', turnId: null, createdAt: second(1), text: 'Done.' });
  const said = record('t', 'i', { text: 'Done.', totalBytes: 5, at: second(9) });
  expect(ids(await say('t', true, said))).toEqual(['s1', 'live']);
  expect(
    ids(await store({ id: 's2', turnId: null, createdAt: second(9), text: 'Done.' })),
  ).toEqual(['s1', 's2']);
});

test('what was thought before a stored answer goes with it, and what is said after it stays', async () => {
  const { store, say } = await both();
  const thought = (id: string) =>
    record('t', id, { kind: 'reasoning-summary', at: second(1) });
  await say(
    't',
    false,
    thought('first'),
    record('t', 'Look', { at: second(2) }),
    thought('next'),
  );
  const now = await store({ id: 's1', turnId: 't', createdAt: second(2), text: 'Look' });
  expect(shown(now)).toEqual(['Look', 'next']);
});
