import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from 'stitchkit';
import { histFile } from '../src/agent/claude/resume.ts';
import { loadAcks } from '../src/chat/ackLog.ts';
import { rotateChatCredential } from '../src/chat/auth.ts';
import { buildEnvelope } from '../src/chat/compose.ts';
import { loadHurried } from '../src/chat/hurry.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { appendMessage } from '../src/chat/ledger.ts';
import {
  admissionTimeoutMs,
  innerBudget,
  innerBudgetMs,
} from '../src/control/operations/refusal.ts';
import {
  answerPeerOperation,
  computePeerBudgets,
  forwardOperation,
} from '../src/control/peerOperation.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { appendOutbound } from '../src/fleet/outbox.ts';
import type { RemoteResult, runPeer } from '../src/fleet/transport.ts';
import {
  appendSession,
  loadSessions,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import { withSessionRegistryLock } from '../src/session/registryLock.ts';
import { sentKeysOf } from '../src/session/sentKeys.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { LOG_FILE } from '../src/util/log.ts';
import { present } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const THREAD = '66666666-6666-4666-8666-666666666666';
const L = (o: unknown): string => JSON.stringify(o);

/** One machine of the fleet: its own state, its own registry, its own daemon on its own socket. */
async function machine(root: string, rcPrefix: string, fleet: Record<string, string>) {
  const base = join(root, rcPrefix);
  const projectsDir = join(base, 'claude', 'projects');
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  mkdirSync(join(base, 'state'), { recursive: true });
  const m: MachineConfig = makeMachine({
    rcPrefix,
    stateDir: join(base, 'state'),
    projectsDir,
    codexHome: join(base, 'codex'),
    codexSessionsDir: join(base, 'codex', 'sessions'),
    // No session runs: keys are typed into a multiplexer that accepts and does nothing.
    tmuxBin: '/usr/bin/true',
    chatEnabled: true,
    fleet,
  });
  mkdirSync(join(base, 'codex', 'sessions'), { recursive: true });
  return { m, work, projectsDir };
}

/**
 * How machine A reaches machine B here: what `stitchmux _peer-operation` does on B — the same
 * function, asking B's daemon over B's socket — without the hop between them.
 */
interface PeerEndpoint {
  (value: unknown): Promise<unknown>;
  withOptions(
    value: unknown,
    options: { timeout: number; propagateDeadline: boolean },
  ): Promise<unknown>;
}

function peerOf(
  peers: Record<string, ReturnType<typeof createControlClient>>,
  calls: string[][],
  options: { propagate?: boolean; delayMs?: number } = {},
): typeof runPeer {
  return async (_m, machine, _alias, argv, opts) => {
    calls.push([machine, ...argv]);
    const client: object | undefined = peers[machine];
    if (client === undefined) throw new Error(`no machine ${machine} in this fleet`);
    const [, verb, key] = argv;
    if (verb !== '_peer-operation' || key === undefined)
      throw new Error('not a forwarded call');
    const execute = async (): Promise<RemoteResult> => {
      if (options.delayMs !== undefined && options.delayMs > 0)
        await Bun.sleep(options.delayMs);
      const answer = await answerPeerOperation(
        key,
        opts?.stdin ?? '',
        (operation, input, timeoutMs) => {
          const endpoint: PeerEndpoint = Reflect.get(client, operation);
          if (options.propagate === false || timeoutMs === undefined)
            return endpoint(input);
          return endpoint.withOptions(input, {
            timeout: timeoutMs,
            propagateDeadline: true,
          });
        },
      );
      return {
        code: 0,
        stdout: `${JSON.stringify(answer)}\n`,
        stderr: '',
        transportFailed: false,
        delivery: 'received',
      } satisfies RemoteResult;
    };
    const hopTimeout = opts?.timeoutMs;
    if (hopTimeout === undefined) return execute();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        execute(),
        new Promise<RemoteResult>((resolve) => {
          timer = setTimeout(() => {
            resolve({
              code: 124,
              stdout: '',
              stderr: '',
              transportFailed: true,
              delivery: 'unknown',
              failureDetail: `hop timed out after ${hopTimeout}ms`,
            });
          }, hopTimeout);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

test("an operation on another machine's session is answered by that machine's daemon", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-peer-operation-')));
  const a = await machine(root, 'host-a', { 'host-b': 'alias-b' });
  const b = await machine(root, 'host-b', { 'host-a': 'alias-a' });
  const session: Session = makeSession({ name: 'agent-b', uuid: THREAD, dir: b.work });
  const path = histFile(b.work, THREAD, b.projectsDir);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(
    path,
    `${L({
      type: 'user',
      uuid: 'p-1',
      sessionId: THREAD,
      timestamp: '2026-09-02T10:00:00.000Z',
      cwd: b.work,
      message: { role: 'user', content: [{ type: 'text', text: 'deploy the kestrel' }] },
    })}\n`,
  );
  await writeSessionsUnlocked(b.m, [session]);
  const before = process.env.STITCHMUX_CONFIG;
  const config = join(root, 'machine-b.json');
  writeFileSync(config, JSON.stringify(b.m));
  process.env.STITCHMUX_CONFIG = config;
  const publishers = [new ControlPublisher(a.m), new ControlPublisher(b.m)] as const;
  const serverB = createControlServer(b.m, publishers[1]);
  const clientB = createControlClient({ socket: controlSocket(b.m) });
  const calls: string[][] = [];
  const serverA = createControlServer(
    a.m,
    publishers[0],
    undefined,
    undefined,
    undefined,
    {
      runPeer: peerOf({ 'host-b': clientB }, calls),
    },
  );
  const clientA = createControlClient({ socket: controlSocket(a.m) });
  try {
    const target = managedPeer('host-b', session);

    // A whole message of B's session, read on A: B read it, and said who sent it.
    const message = await clientA['message.read']({
      address: 'host-b:agent-b',
      messageId: 'p-1',
    });
    expect(message.outcome).toBe('resolved');
    expect(message.message?.text).toBe('deploy the kestrel');
    expect(message.message?.sender.verdict).toBe('person');

    // The conversation is read there too, and so is the menu of a session: this one does not run.
    const conversation = await clientA['transcript.read']({ target, tail: 10 });
    expect(conversation.messages.map((row) => row.text)).toEqual(['deploy the kestrel']);
    await expect(clientA['terminal.prompt']({ target })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });

    // Keys typed on B's session from A are recorded on B, as typed by stitchmux — B's own command
    // line, the authority the call arrived under there.
    expect(await clientA['session.keys']({ target, text: '/compact' })).toEqual({
      target,
      accepted: true,
    });
    expect(sentKeysOf(b.m, 'agent-b').map((row) => row.by)).toEqual([
      'stitchmux:host-b:cli',
    ]);
    expect(sentKeysOf(a.m, 'agent-b')).toEqual([]);

    // A letter waiting on B is hurried from A by whoever sent it: B sees only the machine asking,
    // so A looks into its own outbox first.
    const sent = async (name: string) => {
      const from = makeSession({ name, uuid: crypto.randomUUID(), dir: a.work });
      await appendSession(a.m, from);
      return {
        from,
        client: createControlClient({
          socket: controlSocket(a.m),
          session: name,
          credential: rotateChatCredential(a.m, from),
        }),
      };
    };
    const [writer, other] = [await sent('agent-a'), await sent('agent-c')];
    const letter = buildEnvelope(
      managedPeer('host-a', writer.from),
      target,
      'use the new one',
    );
    appendMessage(b.m, letter);
    appendOutbound(a.m, {
      kind: 'msg',
      envelope: letter,
      result: { ok: true, detail: '' },
    });
    const now = { target, messageId: letter.id };
    expect((await other.client['message.now'](now)).outcome).toBe('not-yours');
    expect(loadHurried(b.m).size).toBe(0);
    expect((await writer.client['message.now'](now)).outcome).toBe('now');
    expect([...loadHurried(b.m).keys()]).toEqual([letter.id]);
    expect(loadHurried(a.m).size).toBe(0);

    // It is taken back from A by the same rule, and only by who sent it: not by another session, not
    // by the person at A, and not by a stranger's word that names the letter without its session.
    const withdrawal = { target, messageId: letter.id };
    expect((await other.client['message.cancel'](withdrawal)).outcome).toBe('not-yours');
    expect((await clientA['message.cancel'](withdrawal)).outcome).toBe('not-yours');
    expect((await clientB['message.cancel']({ messageId: letter.id })).outcome).toBe(
      'not-yours',
    );
    const own = buildEnvelope(managedPeer('host-b', session), target, 'of B itself');
    appendMessage(b.m, own);
    expect((await clientB['message.cancel']({ target, messageId: own.id })).outcome).toBe(
      'not-yours',
    );
    expect(loadAcks(b.m).size).toBe(0);
    expect((await writer.client['message.cancel'](withdrawal)).outcome).toBe('cancelled');
    expect([...loadAcks(b.m)]).toEqual([[letter.id, 'cancelled']]);
    await writer.client.close();
    await other.client.close();

    // Stopped and removed on B; A's registry was never touched.
    expect(await clientA['session.stop']({ target })).toMatchObject({
      target,
      accepted: true,
    });
    expect(await clientA['session.remove']({ target })).toMatchObject({
      target,
      accepted: true,
      stopped: true,
    });
    expect(loadSessions(b.m)).toEqual([]);
    expect(calls.map((call) => call.slice(0, 4))).toEqual([
      ['host-b', 'stitchmux', '_peer-operation', 'message.read'],
      ['host-b', 'stitchmux', '_peer-operation', 'transcript.read'],
      ['host-b', 'stitchmux', '_peer-operation', 'terminal.prompt'],
      ['host-b', 'stitchmux', '_peer-operation', 'session.keys'],
      ['host-b', 'stitchmux', '_peer-operation', 'message.now'],
      ['host-b', 'stitchmux', '_peer-operation', 'message.cancel'],
      ['host-b', 'stitchmux', '_peer-operation', 'session.stop'],
      ['host-b', 'stitchmux', '_peer-operation', 'session.remove'],
    ]);

    // B's refusal comes back under its own code: the session is no longer registered there.
    await expect(clientA['session.stop']({ target })).rejects.toMatchObject({
      code: 'IDENTITY_MISMATCH',
    });
  } finally {
    await clientA.close();
    await clientB.close();
    for (const publisher of publishers) publisher.close();
    for (const server of [serverA, serverB]) {
      await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      await server.observability.close();
    }
    if (before === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = before;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a machine that does not have the operation refuses it by name', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-peer-operation-old-')));
  const a = await machine(root, 'host-a', { 'host-b': 'alias-b', 'host-c': 'alias-c' });
  const publisher = new ControlPublisher(a.m);
  const answers: Record<string, RemoteResult> = {
    // A release before forwarding: the verb is unknown, so it prints its help and exits 1.
    'host-b': {
      code: 1,
      stdout: 'stitchmux — persistent agent sessions\n\nusage: stitchmux <command>\n',
      stderr: '',
      transportFailed: false,
      delivery: 'received',
    },
    // A machine whose program forwards, in front of a daemon without the operation.
    'host-c': {
      code: 0,
      stdout: `${JSON.stringify(
        await answerPeerOperation(
          'session.stop',
          JSON.stringify({ input: { target: target('host-c') } }),
          () =>
            Promise.reject(
              new ApiError('UNKNOWN_OPERATION', {
                status: 404,
                message: 'No operation session.stop',
              }),
            ),
        ),
      )}\n`,
      stderr: '',
      transportFailed: false,
      delivery: 'received',
    },
  };
  const server = createControlServer(a.m, publisher, undefined, undefined, undefined, {
    runPeer: async (_m, machine) => present(answers[machine], 'answers[machine]'),
  });
  const client = createControlClient({ socket: controlSocket(a.m) });
  try {
    for (const peer of ['host-b', 'host-c'])
      await expect(
        client['session.stop']({ target: target(peer) }),
      ).rejects.toMatchObject({
        code: 'UNKNOWN_OPERATION',
        message: expect.stringContaining('session.stop'),
      });
    // A name this machine does not take from another is refused before any daemon is asked.
    const refused = await answerPeerOperation('session.create', '{}', () => {
      throw new Error('must not be asked');
    });
    expect(refused).toMatchObject({ ok: false, code: 'UNKNOWN_OPERATION' });
  } finally {
    await client.close();
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function target(machine: string) {
  return managedPeer(machine, makeSession({ name: 'agent-x', uuid: THREAD }));
}

test('the program another machine runs asks this machine’s daemon and prints one answer', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-peer-operation-cli-')));
  const b = await machine(root, 'host-b', {});
  const session: Session = makeSession({ name: 'agent-b', uuid: THREAD, dir: b.work });
  await writeSessionsUnlocked(b.m, [session]);
  const config = join(root, 'machine-b.json');
  writeFileSync(config, JSON.stringify(b.m));
  const publisher = new ControlPublisher(b.m);
  const server = createControlServer(b.m, publisher);
  const run = async (key: string, input: unknown) => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../src/cli.ts'), '_peer-operation', key],
      {
        env: {
          ...process.env,
          STITCHMUX_CONFIG: config,
          STITCHMUX_SESSION: '',
          STITCHMUX_CHAT_CREDENTIAL: '',
        },
        stdin: new Blob([JSON.stringify({ input })]),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [out, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    return { code, answer: JSON.parse(out.trim()) };
  };
  try {
    const target = managedPeer('host-b', session);
    expect(await run('session.stop', { target })).toEqual({
      code: 0,
      answer: { ok: true, result: expect.objectContaining({ target, accepted: true }) },
    });
    // A refusal is an answer too, under the daemon's code.
    expect(
      await run('session.stop', { target: { ...target, threadId: crypto.randomUUID() } }),
    ).toEqual({
      code: 0,
      answer: expect.objectContaining({ ok: false, code: 'IDENTITY_MISMATCH' }),
    });
    expect(await run('session.stop', { target: 'not a target' })).toEqual({
      code: 0,
      answer: expect.objectContaining({ ok: false, code: 'INVALID_INPUT' }),
    });
  } finally {
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a caller of this machine's declared service is not carried to another machine", async () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'stitchmux-peer-operation-service-')),
  );
  const a = await machine(root, 'host-a', { 'host-b': 'alias-b' });
  let asked = 0;
  try {
    await expect(
      forwardOperation(
        a.m,
        { kind: 'remote', alias: 'alias-b', machine: 'host-b', session: 'agent-x' },
        'session.stop',
        { target: target('host-b') },
        {
          kind: 'service',
          source: 'stitchmux',
          machine: 'host-a',
          transport: 'declared-service',
        },
        undefined,
        async () => {
          asked++;
          throw new Error('must not be asked');
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(asked).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a refusal an operation does not declare reaches the caller as 500 and the log by its code', async () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'stitchmux-peer-operation-undeclared-')),
  );
  const a = await machine(root, 'host-a', { 'host-b': 'alias-b' });
  const publisher = new ControlPublisher(a.m);
  // Another release answers with a code this release's session.sleep does not declare.
  const answer = {
    code: 0,
    stdout: `${JSON.stringify({ ok: false, code: 'WAKE_CAPACITY', status: 429, message: 'from a later release' })}\n`,
    stderr: '',
    transportFailed: false,
    delivery: 'received',
  } satisfies RemoteResult;
  const server = createControlServer(a.m, publisher, undefined, undefined, undefined, {
    runPeer: async () => answer,
  });
  const client = createControlClient({ socket: controlSocket(a.m) });
  const logged = () =>
    (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, 'utf8') : '')
      .split('\n')
      .filter((line) => line.includes('a code it does not declare'));
  const before = logged().length;
  try {
    const request = {
      target: target('host-b'),
      registrationGeneration: THREAD,
      operationId: crypto.randomUUID(),
      revision: '0'.repeat(64),
    };
    const refused = await client['session.sleep'](request).catch(
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', status: 500 });
    expect(client['session.sleep'].refusal(refused)?.code).toBe('INTERNAL_SERVER_ERROR');
    const lines = logged().slice(before);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(present(lines[0], 'lines[0]'))).toMatchObject({
      action: 'session.sleep',
      code: 'WAKE_CAPACITY',
    });
  } finally {
    await client.close();
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a slow peer that cannot admit before the remaining budget answers definite TIMEOUT, not unknown', async () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'stitchmux-peer-budget-timeout-')),
  );
  const a = await machine(root, 'host-a', { 'host-b': 'alias-b' });
  const b = await machine(root, 'host-b', { 'host-a': 'alias-a' });
  const session: Session = makeSession({ name: 'agent-b', uuid: THREAD, dir: b.work });
  await writeSessionsUnlocked(b.m, [session]);
  const publishers = [new ControlPublisher(a.m), new ControlPublisher(b.m)] as const;
  const serverB = createControlServer(b.m, publishers[1]);
  const clientB = createControlClient({ socket: controlSocket(b.m) });
  const calls: string[][] = [];
  const serverA = createControlServer(
    a.m,
    publishers[0],
    undefined,
    undefined,
    undefined,
    {
      runPeer: peerOf({ 'host-b': clientB }, calls),
    },
  );
  const clientA = createControlClient({ socket: controlSocket(a.m) });
  let releaseLock!: () => void;
  const lockHeld = new Promise<void>((resolve) => {
    void withSessionRegistryLock(b.m, async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseLock = done;
      });
    });
  });
  try {
    await lockHeld;
    const peerTarget = managedPeer('host-b', session);
    const refused = await clientA['session.pin']
      .withOptions(
        { target: peerTarget, pinned: true },
        { timeout: 900, propagateDeadline: true },
      )
      .catch((error: unknown) => error);
    // Definite admission refusal before the hop expires — NEVER UNAVAILABLE / unknown delivery.
    expect(refused).toMatchObject({ code: 'TIMEOUT', status: 504 });
    // Release the lock and verify the timed-out mutation never ran after the refusal.
    releaseLock();
    await Bun.sleep(100);
    expect(loadSessions(b.m)[0]?.pinned).toBeUndefined();
  } finally {
    releaseLock?.();
    await clientA.close();
    await clientB.close();
    for (const publisher of publishers) publisher.close();
    for (const server of [serverA, serverB]) {
      await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      await server.observability.close();
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a peer operation fitting inside the remaining budget returns its result within caller timeout', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-peer-budget-fit-')));
  const a = await machine(root, 'host-a', { 'host-b': 'alias-b' });
  const b = await machine(root, 'host-b', { 'host-a': 'alias-a' });
  const session: Session = makeSession({ name: 'agent-b', uuid: THREAD, dir: b.work });
  await writeSessionsUnlocked(b.m, [session]);
  const publishers = [new ControlPublisher(a.m), new ControlPublisher(b.m)] as const;
  const serverB = createControlServer(b.m, publishers[1]);
  const clientB = createControlClient({ socket: controlSocket(b.m) });
  const calls: string[][] = [];
  const serverA = createControlServer(
    a.m,
    publishers[0],
    undefined,
    undefined,
    undefined,
    {
      runPeer: peerOf({ 'host-b': clientB }, calls, { delayMs: 150 }),
    },
  );
  const clientA = createControlClient({ socket: controlSocket(a.m) });
  try {
    const peerTarget = managedPeer('host-b', session);
    const startedAt = Date.now();
    const receipt = await clientA['session.pin'].withOptions(
      { target: peerTarget, pinned: true },
      { timeout: 2_500, propagateDeadline: true },
    );
    expect(receipt).toEqual({ target: peerTarget, pinned: true });
    expect(Date.now() - startedAt).toBeLessThan(2_500);
    expect(loadSessions(b.m)[0]?.pinned).toBe(true);
  } finally {
    await clientA.close();
    await clientB.close();
    for (const publisher of publishers) publisher.close();
    for (const server of [serverA, serverB]) {
      await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      await server.observability.close();
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('answerPeerOperation distinguishes server-side 408 TIMEOUT from client-side unknown REQUEST_TIMEOUT', async () => {
  const envelope = JSON.stringify({
    input: {
      target: managedPeer(
        'host-b',
        makeSession({ name: 'agent-b', uuid: THREAD, dir: '/tmp' }),
      ),
      pinned: true,
    },
    timeoutMs: 500,
  });

  const server408 = await answerPeerOperation('session.pin', envelope, async () => {
    throw new ApiError('REQUEST_TIMEOUT', {
      status: 408,
      message: 'deadline expired before admission',
    });
  });
  expect(server408).toMatchObject({ ok: false, code: 'TIMEOUT', status: 504 });

  const clientZero = await answerPeerOperation('session.pin', envelope, async () => {
    throw new ApiError('REQUEST_TIMEOUT', {
      status: 0,
      message: 'socket read timed out',
    });
  });
  expect(clientZero).toMatchObject({ ok: false, code: 'UNAVAILABLE', status: 503 });
  if (!clientZero.ok) expect(clientZero.message).toContain('unknown');

  expect(computePeerBudgets(0)).toBeNull();
  expect(computePeerBudgets(80)).toBeNull();
  const budgets = computePeerBudgets(1_000);
  expect(budgets).not.toBeNull();
  if (budgets) {
    expect(budgets.peerBudgetMs).toBeLessThan(budgets.hopTimeoutMs);
    expect(budgets.hopTimeoutMs).toBeLessThan(1_000);
  }

  const outerMs = admissionTimeoutMs(30_000, () => 2_000);
  const inner = innerBudgetMs(10_000, innerBudget(Date.now() + outerMs));
  expect(inner).toBeLessThan(outerMs);
});
