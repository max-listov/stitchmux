import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClaudeSdkSteerTurnInput } from 'stitchkit/agent-executor/claude-sdk';
import { createStubClaudeSdkSession } from 'stitchkit/agent-executor/testing/claude-sdk';
import { applySteer } from '../src/agent/claude/native/mailboxes.ts';
import { ClaudeNativeProjection } from '../src/agent/claude/native/projection.ts';
import { sendQueued } from '../src/agent/claude/pane.ts';
import { appendAck, loadAckedIds, loadAcks } from '../src/chat/ackLog.ts';
import { CHAT_CREDENTIAL_ENV, rotateChatCredential } from '../src/chat/auth.ts';
import { coalesce } from '../src/chat/coalesce.ts';
import { buildEnvelope } from '../src/chat/compose.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { deliverPending } from '../src/chat/deliver.ts';
import { breaksIn, loadHurried, loadLetters, withHurried } from '../src/chat/hurry.ts';
import { managedPeer, managedPeerKey, servicePrincipal } from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { pickPendingDelivery } from '../src/chat/settlement.ts';
import { stillWaiting, toSession } from '../src/commands/lettersWaiting.ts';
import { chatHurryPath } from '../src/config/paths.ts';
import { hurryControlMessage } from '../src/control/messageNow.ts';
import { readMessageOperation } from '../src/control/messageOperation.ts';
import { readControlPendingMessages } from '../src/control/messagePending.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { readRuntimeSteer } from '../src/runtime/steer.ts';
import { appendSession } from '../src/session/registry.ts';
import { readChatHold } from '../src/session/status.ts';
import { tmuxArgv } from '../src/tmux/argv.ts';
import { capturePaneStyled, newTmuxSession } from '../src/tmux/tmux.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { run } from '../src/util/spawn.ts';
import { standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

/** The letter that already waits is read now: the same letter, once, by whoever may ask for it. */

const roots: string[] = [];
const servers: MachineConfig[] = [];
afterEach(async () => {
  for (const m of servers.splice(0)) await run(tmuxArgv(m, 'kill-server'));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function machine(overrides: Partial<MachineConfig> = {}): {
  m: MachineConfig;
  root: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-letter-now-'));
  roots.push(root);
  return {
    root,
    m: makeMachine({
      stateDir: root,
      rcPrefix: 'host-a',
      chatEnabled: true,
      projectsDir: join(root, 'history'),
      ...overrides,
    }),
  };
}

const sender = managedPeer('host-a', makeSession({ name: 'agent-a' }));
const stranger = managedPeer(
  'host-a',
  makeSession({ name: 'agent-c', uuid: '33333333-3333-4333-8333-333333333333' }),
);

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('a letter that breaks in does not stand behind an older one that waits for the turn', () => {
  const to = managedPeer('host-a', makeSession({ name: 'agent-b' }));
  const key = managedPeerKey(to);
  const waits = buildEnvelope(sender, to, 'when you are done');
  const breaks = buildEnvelope(sender, to, 'stop', {
    defer: false,
    notBefore: '2026-01-01T00:00:00.000Z',
  });
  const now = Date.now();
  expect(pickPendingDelivery([waits, breaks], key, 0, new Set(), now).pick?.msg.id).toBe(
    breaks.id,
  );
  // Into a running turn goes only what asked for that; at its end everything goes together.
  const midTurn = coalesce([waits, breaks], key, new Set(), now, true);
  expect(midTurn.map((msg) => msg.id)).toEqual([breaks.id]);
  expect(coalesce([waits, breaks], key, new Set(), now)).toHaveLength(2);
});

test('hurrying changes when a letter is read, and neither the letter nor who may withdraw it', async () => {
  const { m } = machine();
  const session = makeSession({ name: 'agent-b' });
  await appendSession(m, session);
  const target = managedPeer(m.rcPrefix, session);
  const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
  const letter = buildEnvelope(sender, target, 'the archive is replaced', {
    task: 'build',
  });
  const timed = buildEnvelope(sender, target, 'later', { notBefore: inAnHour });
  appendMessage(m, letter);
  appendMessage(m, timed);
  const written = readFileSync(join(m.stateDir, 'chat.jsonl'), 'utf8');

  // Another session decides nothing about what interrupts a colleague.
  const ask = (messageId: string, principal: Parameters<typeof hurryControlMessage>[2]) =>
    hurryControlMessage(m, { target, messageId }, principal).outcome;
  expect(ask(letter.id, stranger)).toBe('not-yours');
  expect(loadHurried(m).size).toBe(0);
  expect(ask(crypto.randomUUID(), sender)).toBe('unknown');

  const item = (id: string, principal = sender) =>
    readControlPendingMessages(m, { target }, principal).items.find(
      (row) => row.messageId === id,
    );
  expect(item(letter.id)?.hurryable).toBe(true);
  expect(item(letter.id, stranger)?.hurryable).toBe(false);

  expect(ask(letter.id, sender)).toBe('now');
  expect(ask(letter.id, sender)).toBe('now');
  // An application that names itself is not the person at the machine.
  expect(ask(letter.id, servicePrincipal('host-a', 'declared-service'))).toBe(
    'not-yours',
  );
  // The person at this machine may hurry anybody's.
  expect(ask(timed.id, servicePrincipal(m.rcPrefix, 'local'))).toBe('now');
  expect(readFileSync(chatHurryPath(m), 'utf8').trim().split('\n')).toHaveLength(2);
  expect(item(letter.id)?.hurryable).toBe(false);
  expect(item(letter.id)?.cancellable).toBe(true);

  // Delivery sees both as due and as breaking in; the ledger still holds what was written.
  const seen = loadLetters(m);
  expect(seen.map((msg) => msg?.defer)).toEqual([false, false]);
  const due = coalesce(seen, managedPeerKey(target), new Set(), Date.now(), true);
  expect(due.map((msg) => msg.id)).toEqual([letter.id, timed.id]);
  expect(readFileSync(join(m.stateDir, 'chat.jsonl'), 'utf8')).toBe(written);
  expect(loadLedger(m)[0]).toEqual(letter);

  appendAck(m, letter.id, 'daemon', target);
  appendAck(m, timed.id, 'cancel', target);
  expect(ask(letter.id, sender)).toBe('delivered');
  expect(ask(timed.id, sender)).toBe('cancelled');
});

test('a program that takes nothing mid-turn is said to, and its letter is next', async () => {
  const { m } = machine();
  const session = makeSession({
    name: 'agent-b',
    agent: 'opencode',
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'opencode', id: 'ses_1', version: '1.0.0' },
  });
  await appendSession(m, session);
  const target = managedPeer(m.rcPrefix, session);
  const letter = buildEnvelope(sender, target, 'hello');
  writeFileSync(join(m.stateDir, 'chat.jsonl'), `${JSON.stringify(letter)}\n`);
  expect(hurryControlMessage(m, { target, messageId: letter.id }, sender).outcome).toBe(
    'next',
  );
});

test('an application message keeps its place in line unless somebody hurries it', () => {
  const to = managedPeer('host-a', makeSession({ name: 'agent-b' }));
  const interrupting = buildEnvelope(sender, to, 'stop', { defer: false });
  const typed = { ...interrupting, controlFingerprint: 'a'.repeat(64) };
  expect(breaksIn(interrupting, new Map())).toBe(true);
  expect(breaksIn(typed, new Map())).toBe(false);
  expect(breaksIn(typed, new Map([[typed.id, typed.ts]]))).toBe(true);
});

test('the queue of the program is read from the end of the pane, not from the conversation', () => {
  const composer = '\n─── agent-b ──\n❯ \n──────\n  Opus\n';
  expect(
    sendQueued.waiting(`text\n  Queued · ctrl+x ctrl+s to send now${composer}`),
  ).toBe(true);
  expect(
    sendQueued.waiting(`press it to send now\n${'line\n'.repeat(20)}${composer}`),
  ).toBe(false);
});

/** Draws what Claude Code draws while it works, keeps typed text in a queue, and writes down what
 *  it was made to read. Raw mode, or the terminal would keep Ctrl+S for itself. */
const PROGRAM = `
const { writeFileSync } = require('node:fs');
const out = process.argv[2];
let queued = '', typed = '';
const draw = () => process.stdout.write('\\x1b[2J\\x1b[H' + [
  '✻ Churning… (11s · ↓ 298 tokens)', '',
  ...(queued ? ['  ❯ ' + queued.split('\\r')[0].slice(0, 40), '    Queued · ctrl+x ctrl+s to send now', ''] : []),
  '─── agent-b ──────────', '❯ ', '──────────', '  Opus 5.6 (1M context)', ''].join('\\r\\n'));
process.stdin.setRawMode(true);
process.stdin.on('data', (data) => {
  typed += data.toString();
  if (typed.endsWith('\\r')) { queued += typed; typed = ''; }
  if (typed.includes('\\x18\\x13')) { writeFileSync(out, queued); queued = ''; typed = ''; }
  draw();
});
draw();
`;

async function workingPane(overrides: Partial<MachineConfig> = {}) {
  const { m, root } = machine({
    tmuxBin: Bun.which('tmux') ?? '/usr/bin/tmux',
    tmuxSocket: `now-${crypto.randomUUID()}`,
    ...overrides,
  });
  servers.push(m);
  const session = makeSession({ name: `agent-${crypto.randomUUID()}`, dir: root });
  await appendSession(m, session);
  const program = join(root, 'program.cjs');
  const read = join(root, 'read');
  writeFileSync(program, PROGRAM);
  await newTmuxSession(m, session.name, root, [process.execPath, program, read]);
  await waitFor(
    async () => (await capturePaneStyled(m, session.name, 40)).includes('Churning'),
    'the program to draw',
  );
  return { m, session, read, target: managedPeer(m.rcPrefix, session) };
}

test('a letter waits for a working terminal session until it is hurried, and is then read', async () => {
  const { m, session, read, target } = await workingPane();
  const waits = buildEnvelope(sender, target, 'a status, no hurry');
  const letter = buildEnvelope(sender, target, 'the archive is replaced');
  appendMessage(m, waits);
  appendMessage(m, letter);
  await deliverPending(m);
  expect(loadAcks(m).size).toBe(0);
  expect(readChatHold(session.name)?.kind).toBe('working');

  hurryControlMessage(m, { target, messageId: letter.id }, sender);
  await deliverPending(m);
  // Typed AND taken out of the program's own queue, without the letter that did not ask for it.
  await waitFor(() => existsSync(read), 'the program to read its queue');
  expect(readFileSync(read, 'utf8')).toContain('the archive is replaced');
  expect(readFileSync(read, 'utf8')).not.toContain('a status, no hurry');
  expect([...loadAcks(m)]).toEqual([[letter.id, 'delivered']]);
  // Delivered once: the next pass has nothing left but the one that waits.
  await deliverPending(m);
  expect(loadAcks(m).size).toBe(1);
}, 30_000);

function nativeSession(): Session {
  const id = crypto.randomUUID();
  return makeSession({
    name: 'agent-b',
    uuid: id,
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'claude', id, version: '0.3.346' },
  });
}

/** A native session in the middle of a turn, whose owner answers the steering mailbox. */
async function workingNative() {
  const { m } = machine();
  const session = nativeSession();
  await appendSession(m, session);
  const projection = new ClaudeNativeProjection();
  projection.connected = true;
  projection.beginTurn('turn-1', new Date().toISOString());
  const generation = session.registrationGeneration ?? '';
  const publish = () =>
    new ManagedRuntimeStatusWriter(m, session).write({
      ...projection.snapshot(
        {
          machine: m.rcPrefix,
          session: session.name,
          threadId: session.uuid,
          generation,
          pid: process.pid,
          providerPid: process.pid,
          version: '0.3.346',
        },
        [],
        false,
      ),
      registrationGeneration: session.registrationGeneration,
      nativeSession: session.nativeSession,
    });
  await publish();
  const endTurn = async (outcome: 'completed' | 'interrupted') => {
    projection.applyDelta({
      type: 'turn-end',
      turnId: 'turn-1',
      itemId: 'end',
      outcome,
      raw: { source: 'claude-sdk', type: 'result' },
    });
    await publish();
  };
  const steered: ClaudeSdkSteerTurnInput[] = [];
  const answer = () =>
    applySteer({
      m,
      session,
      sdkSession: createStubClaudeSdkSession({
        steerTurn: async (input) => {
          steered.push(input);
          return { turnId: 'turn-1', clientId: input.clientId ?? '' };
        },
      }),
      activeTurn: () => ({
        deltas: { async *[Symbol.asyncIterator]() {} },
        interrupt: async () => {},
        respond: async () => {},
      }),
      projection,
      discovery: { m, session, sdkSession: null, projection, report: async () => {} },
      pending: new Map(),
      resolvedFiles: new Map(),
      publish: async () => {},
      report: async () => {},
    });
  const pass = async (acked: ReadonlySet<string> = loadAckedIds(m)) => {
    let over = false;
    const owner = (async () => {
      while (!over) {
        if (readRuntimeSteer(m, session)?.phase === 'queued') await answer();
        await Bun.sleep(10);
      }
    })();
    const hurried = loadHurried(m);
    const letters = withHurried(loadLedger(m), hurried);
    await deliverNativeRuntimePending(
      m,
      session,
      letters,
      loadCursors(m),
      acked,
      false,
      Date.now(),
      { hurried },
    ).finally(() => {
      over = true;
    });
    await owner;
  };
  return { m, session, steered, pass, endTurn, target: managedPeer(m.rcPrefix, session) };
}

test('a native session takes a hurried letter into its running turn, once and under its own id', async () => {
  const { m, session, steered, pass, endTurn, target } = await workingNative();
  const letter = buildEnvelope(sender, target, 'the archive is replaced');
  writeFileSync(join(m.stateDir, 'chat.jsonl'), `${JSON.stringify(letter)}\n`);
  await pass();
  expect(steered).toHaveLength(0);
  expect(readChatHold(session.name)?.kind).toBe('working');

  expect(hurryControlMessage(m, { target, messageId: letter.id }, sender).outcome).toBe(
    'now',
  );
  await pass();
  expect(steered.map((input) => input.clientId)).toEqual([letter.id]);
  // Whoever follows the letter is told the turn it is in, and later how that turn ended.
  const evidence = (reader: Parameters<typeof readMessageOperation>[1]) =>
    readMessageOperation(m, reader, {
      target,
      registrationGeneration: session.registrationGeneration ?? '',
      messageId: letter.id,
    }).evidence;
  expect(evidence(sender)).toMatchObject({
    state: 'admitted',
    turnId: 'turn-1',
    expiresAt: null,
  });
  expect(evidence(servicePrincipal('host-a', 'local'))?.turnId).toBe('turn-1');
  expect(evidence(stranger)).toBeNull();
  await endTurn('interrupted');
  expect(evidence(sender)).toMatchObject({ state: 'interrupted', turnId: 'turn-1' });
  expect(JSON.stringify(steered[0]?.input)).toContain('the archive is replaced');
  expect([...loadAcks(m)]).toEqual([[letter.id, 'delivered']]);
  expect(readChatHold(session.name)).toBeNull();
  await pass();
  expect(steered).toHaveLength(1);
}, 30_000);

test('a letter taken back is not handed to the running turn', async () => {
  const { m, steered, pass, target } = await workingNative();
  const letter = buildEnvelope(sender, target, 'stop', { defer: false });
  writeFileSync(join(m.stateDir, 'chat.jsonl'), `${JSON.stringify(letter)}\n`);
  appendAck(m, letter.id, 'cancel', target);
  // Also when the pass had read the log before the withdrawal.
  await pass(new Set());
  expect(steered).toHaveLength(0);
});

test('the command hurries a letter of this session, and only that', async () => {
  const { m, root } = machine({ tmuxBin: '/usr/bin/true' });
  const [mine, other, to] = ['agent-a', 'agent-c', 'agent-b'].map((name) =>
    makeSession({ name, uuid: crypto.randomUUID(), dir: root }),
  );
  if (!mine || !other || !to) throw new Error('fixture');
  for (const session of [mine, other, to]) await appendSession(m, session);
  const target = managedPeer(m.rcPrefix, to);
  const letter = buildEnvelope(
    managedPeer(m.rcPrefix, mine),
    target,
    'the archive is replaced',
    {
      task: 'build',
    },
  );
  appendMessage(m, letter);
  const config = join(root, 'machine.json');
  writeFileSync(config, JSON.stringify(m));
  const publisher = new ControlPublisher(m);
  const server = createControlServer(m, publisher);
  const now = async (session: Session, wanted: string) => {
    const child = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'msg', 'now', wanted],
      {
        env: {
          ...process.env,
          STITCHMUX_CONFIG: config,
          STITCHMUX_SESSION: session.name,
          [CHAT_CREDENTIAL_ENV]: rotateChatCredential(m, session),
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, said: out + err };
  };
  try {
    const refused = await now(other, 'build');
    expect(refused.code).toBe(1);
    expect(refused.said).toContain('agent-a');
    expect(loadHurried(m).size).toBe(0);
    expect((await now(mine, 'typo')).said).toContain("no letter or task 'typo'");

    const sending = now(mine, 'build');
    await waitFor(() => loadHurried(m).has(letter.id), 'the letter to be hurried');
    appendAck(m, letter.id, 'daemon', target);
    expect(await sending).toMatchObject({
      code: 0,
      said: expect.stringContaining('delivered now to'),
    });
    expect(await now(mine, letter.id)).toMatchObject({
      code: 0,
      said: expect.stringContaining('nothing is waiting'),
    });

    // A letter to another machine is hurried there, which sees only this machine asking.
    const client = createControlClient({
      socket: controlSocket(m),
      session: other.name,
      credential: rotateChatCredential(m, other),
    });
    const abroad = { ...target, machine: 'host-b' };
    expect(
      (await client['message.now']({ target: abroad, messageId: letter.id })).outcome,
    ).toBe('not-yours');
    await client.close();
  } finally {
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
  }
}, 40_000);

test("whether a letter to another machine still waits is that machine's word, and silence is not a no", async () => {
  const letterTo = (machine: string, body: string) =>
    buildEnvelope(sender, managedPeer(machine, makeSession({ name: 'agent-b' })), body);
  const letters = [
    letterTo('host-b', 'waits'),
    letterTo('host-b', 'was read'),
    letterTo('host-c', 'nobody knows'),
  ].filter(toSession);
  const client = standIn<Parameters<typeof stillWaiting>[0]>({
    'message.pending': async ({ target }: { target: { machine: string } }) => {
      if (target.machine === 'host-c') throw new Error('did not answer');
      return { items: [{ messageId: letters[0]?.id }] };
    },
  });
  const found = await stillWaiting(client, letters);
  expect(found.waiting.map(({ body }) => body)).toEqual(['waits']);
  expect(found.unknown).toEqual([
    { to: expect.stringContaining('host-c:agent-b'), reason: 'did not answer' },
  ]);
});
