import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_API_VERSION } from '@stitchwire/client';
import { buildEnvelope } from '../src/chat/compose.ts';
import { cliPrincipal, managedPeer } from '../src/chat/identity.ts';
import { loadLedger } from '../src/chat/ledger.ts';
import { sendLetter } from '../src/chat/sendLetter.ts';
import { cmdReceiveChat } from '../src/commands/receiveChat.ts';
import { sessionsPath } from '../src/config/paths.ts';
import {
  flushOutbox,
  loadOutboxSettled,
  RECEIVE_REFUSED_EXIT,
} from '../src/fleet/flush.ts';
import { appendOutbound } from '../src/fleet/outbox.ts';
import { listAnswer } from '../src/fleet/peerRead.ts';
import type { RemoteResult } from '../src/fleet/transport.ts';
import { collectRows } from '../src/inventory/rows.ts';
import { writeQuotaRecord } from '../src/quota/store.ts';
import type { PlanWindow } from '../src/runtime/planLimitsSchema.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import {
  communicationAuthorization,
  communicationAuthorizationFile,
} from './communication-fixture.ts';
import { present } from './helpers/present.ts';
import {
  inProfile,
  makeChatMessage,
  makeCli,
  makeMachine,
  makeSession,
} from './helpers.ts';

/**
 * A letter to a session whose account has used its whole plan window is refused when it is sent,
 * with the window, its reset and the sessions of the same project that can still take the work.
 * Unknown is not full: the letter goes, and the sender is told the limit was not known.
 */

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOUR = 3600_000;

function window(percent: number, over: Partial<PlanWindow> = {}): PlanWindow {
  return {
    key: 'seven_day',
    label: null,
    percent,
    windowMinutes: 7 * 24 * 60,
    resetsAt: new Date(Date.now() + 63 * HOUR).toISOString(),
    scope: null,
    ...over,
  };
}

async function account(configDir: string, label: string, windows: PlanWindow[] | null) {
  await writeQuotaRecord({
    key: `claude:${configDir}`,
    provider: 'claude',
    label,
    plan: 'max',
    accountProvider: 'claude',
    limits:
      windows === null
        ? null
        : {
            answer: 'known',
            plan: 'max',
            windows,
            observedAt: new Date().toISOString(),
            source: 'probe',
            error: null,
          },
    error: null,
    attemptedAt: new Date().toISOString(),
    failures: 0,
  });
}

/** Two sessions in one project directory, each on its own Claude profile; the helper is stopped
 *  with its chat off. Every profile directory is fresh, so no other test's quota record is read. */
function fleet(machine: Record<string, unknown> = {}): {
  m: MachineConfig;
  worker: Session;
  dirs: { worker: string; helper: string };
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-plan-limit-')));
  roots.push(root);
  const project = join(root, 'project');
  mkdirSync(project);
  const dirs = {
    worker: join(root, '.claude-worker'),
    helper: join(root, '.claude-helper'),
  };
  const sessions = (['worker', 'helper'] as const).map((name) => {
    mkdirSync(dirs[name]);
    return makeSession({
      name,
      dir: project,
      uuid: randomUUID(),
      profile: inProfile(dirs[name], name),
      chatEnabled: name === 'worker',
    });
  });
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir: join(root, 'state'),
    tmuxBin: join(root, 'no-tmux'),
    ...machine,
  });
  mkdirSync(m.stateDir, { recursive: true });
  writeFileSync(sessionsPath(m), sessions.map((s) => JSON.stringify(s)).join('\n'));
  return { m, worker: present(sessions[0], 'sessions[0]'), dirs };
}

const letter = (afterSeconds: number | null = null, despitePlanLimit = false) => ({
  to: 'worker',
  body: 'take this task',
  task: null,
  interrupt: false,
  onBehalfOf: null,
  afterSeconds,
  toAgent: null,
  toThread: null,
  despitePlanLimit,
  communicationAuthorization,
});

test('a full plan window refuses the letter and names the project session that has plan left', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'full@example.test', [
    window(100),
    window(40, { key: 'five_hour', windowMinutes: 300 }),
  ]);
  await account(dirs.helper, 'spare@example.test', [window(33)]);

  const outcome = await sendLetter(m, cliPrincipal('host-a'), letter());

  expect(outcome.status).toBe('refused');
  const reason = outcome.status === 'refused' ? outcome.reason : '';
  expect(reason).toContain("recipient 'worker' cannot take a turn");
  expect(reason).toContain(
    'full@example.test (claude) is at 100% of the 7d plan window until',
  );
  expect(reason).toContain('(in 2d15h)');
  expect(reason).toContain('host-a:helper — spare@example.test (claude), plan 7d 33%');
  expect(reason).toContain(
    'stopped, chat off → stitchmux start host-a:helper && stitchmux chat on host-a:helper',
  );
  expect(reason).toContain('or send it timed past the reset: --after');
  expect(loadLedger(m)).toEqual([]);
});

test('a window at 99% accepts the letter as before, with nothing said about the limit', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'busy@example.test', [window(99)]);

  const outcome = await sendLetter(m, cliPrincipal('host-a'), letter());

  expect(outcome.status).toBe('sent');
  if (outcome.status !== 'sent') return;
  expect(outcome.receipt.state).toBe('accepted');
  expect(outcome.aside.join('\n')).not.toContain('plan limit');
  expect(loadLedger(m)).toHaveLength(1);
});

test('an unmeasured account is neither full nor empty: the letter goes and says so', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'unread@example.test', null);

  const outcome = await sendLetter(m, cliPrincipal('host-a'), letter());

  expect(outcome.status).toBe('sent');
  if (outcome.status !== 'sent') return;
  expect(outcome.receipt.state).toBe('accepted');
  expect(outcome.aside).toContain(
    "msg: note — plan limit of 'worker' is unknown — account unread@example.test (claude): nothing has measured it",
  );
});

test('a full window that has reset, or one scoped to a model, does not refuse', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'mixed@example.test', [
    window(100, { resetsAt: new Date(Date.now() - HOUR).toISOString() }),
    window(100, { key: 'model_scoped:Fable', scope: 'Fable', windowMinutes: null }),
    window(20, { key: 'five_hour', windowMinutes: 300 }),
  ]);

  const outcome = await sendLetter(m, cliPrincipal('host-a'), letter());

  expect(outcome.status).toBe('sent');
  expect(loadLedger(m)).toHaveLength(1);
});

test('a letter timed past the reset is accepted: it comes due in a fresh window', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'full@example.test', [
    window(100, { resetsAt: new Date(Date.now() + HOUR).toISOString() }),
  ]);

  expect((await sendLetter(m, cliPrincipal('host-a'), letter(1800))).status).toBe(
    'refused',
  );
  const outcome = await sendLetter(m, cliPrincipal('host-a'), letter(2 * 3600));
  expect(outcome.status).toBe('sent');
});

test('the receiving machine refuses with a settling exit, and the sender settles instead of retrying', async () => {
  const { m, worker, dirs } = fleet();
  await account(dirs.worker, 'full@example.test', [window(100)]);
  await account(dirs.helper, 'spare@example.test', [window(33)]);
  const envelope = buildEnvelope(
    cliPrincipal('host-b'),
    managedPeer('host-a', worker),
    'remote task',
    {
      task: null,
      defer: true,
      onBehalfOf: null,
      communicationAuthorization,
    },
  );
  const configPath = join(m.stateDir, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const previous = process.env.STITCHMUX_CONFIG;
  const errors: string[] = [];
  const write = console.error;
  console.error = (line: string) => errors.push(line);
  let code: number;
  try {
    process.env.STITCHMUX_CONFIG = configPath;
    delete process.env.STITCHMUX_SESSION;
    code = await cmdReceiveChat(true, JSON.stringify(envelope));
  } finally {
    console.error = write;
    if (previous === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = previous;
  }
  expect(code).toBe(RECEIVE_REFUSED_EXIT);
  expect(errors.join('\n')).toContain(
    "chat receive: recipient 'worker' cannot take a turn",
  );
  expect(errors.join('\n')).toContain('host-a:helper');
  expect(errors.join('\n')).not.toContain('--after');
  expect(loadLedger(m)).toEqual([]);

  // The sender, on another machine, given exactly that answer.
  const sender = makeMachine({
    rcPrefix: 'host-b',
    stateDir: join(m.stateDir, 'sender'),
    fleet: { 'host-a': 'host-a-alias' },
  });
  mkdirSync(sender.stateDir, { recursive: true });
  writeFileSync(sessionsPath(sender), '');
  const answer = (args: string[]): RemoteResult =>
    args.includes('_chat-receive-v2')
      ? {
          code: RECEIVE_REFUSED_EXIT,
          stdout: '',
          stderr: `${errors.join('\n')}\n`,
          transportFailed: false,
          delivery: 'received',
        }
      : {
          code: 0,
          stdout: list,
          stderr: '',
          transportFailed: false,
          delivery: 'received',
        };
  // The receiver's own `list --json`, which is how the sender names the exact peer.
  const list = JSON.stringify(listAnswer(m, await collectRows(m)));
  const outcome = await sendLetter(
    sender,
    cliPrincipal('host-b'),
    { ...letter(), to: 'host-a:worker' },
    { run: async (_m, _machine, _alias, args) => answer(args) },
  );
  expect(outcome.status).toBe('sent');
  if (outcome.status !== 'sent') return;
  expect(outcome.receipt.state).toBe('refused');
  expect(outcome.receipt.note).toContain("recipient 'worker' cannot take a turn");
  expect(outcome.exitCode).toBe(RECEIVE_REFUSED_EXIT);
  expect(loadOutboxSettled(sender).has(outcome.receipt.id)).toBe(true);
});

test('an outbox retry answered with the settling exit is settled as refused, not retried', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-plan-limit-retry-')));
  roots.push(root);
  const socket = join(root, 'agent.sock');
  let calls = 0;
  const server = Bun.serve({
    unix: socket,
    fetch: () => {
      calls += 1;
      return Response.json({
        v: LOCAL_API_VERSION,
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        from: 'host-b',
        code: RECEIVE_REFUSED_EXIT,
        stdout: '',
        stderr: "chat receive: recipient 'agent-b' cannot take a turn",
        detail: '',
        retryAfterMs: null,
        transportCause: null,
        failure: 'none',
        refusal: 'none',
        truncated: false,
      });
    },
  });
  try {
    const sender = makeMachine({
      stateDir: join(root, 'sender'),
      rcPrefix: 'host-a',
      remoteTransport: { kind: 'stitchwire', agentSocket: socket, peers: ['host-b'] },
    });
    const envelope = makeChatMessage({
      id: crypto.randomUUID(),
      ts: new Date().toISOString(),
      from: makeCli('host-a'),
      to: managedPeer('host-b', makeSession({ name: 'agent-b' })),
    });
    appendOutbound(sender, {
      kind: 'msg',
      envelope,
      result: { ok: false, detail: 'held' },
    });
    await flushOutbox(sender);
    expect(calls).toBe(1);
    expect(loadOutboxSettled(sender).has(envelope.id)).toBe(true);
    await flushOutbox(sender);
    expect(calls).toBe(1);
  } finally {
    server.stop(true);
  }
});

test('a window that has ended is not a reading of the present: unknown, not open', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'ended@example.test', [
    window(100, { resetsAt: new Date(Date.now() - HOUR).toISOString() }),
  ]);

  const outcome = await sendLetter(m, cliPrincipal('host-a'), letter());

  expect(outcome.status).toBe('sent');
  if (outcome.status !== 'sent') return;
  expect(outcome.aside).toContain(
    "msg: note — plan limit of 'worker' is unknown — account ended@example.test (claude): no current plan window is reported",
  );
});

test('the refusal is a default: one letter can override it, and a machine can turn it off', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'full@example.test', [window(100)]);

  const despite = await sendLetter(m, cliPrincipal('host-a'), letter(null, true));
  expect(despite.status).toBe('sent');
  if (despite.status !== 'sent') return;
  expect(despite.receipt.state).toBe('accepted');
  expect(despite.aside.join('\n')).toContain(
    "'worker' is on full@example.test (claude), at 100% of the 7d plan window",
  );
  expect(despite.aside.join('\n')).toContain('accepted anyway');

  const off = fleet({ refuseLettersAtPlanLimit: false });
  await account(off.dirs.worker, 'full@example.test', [window(100)]);
  const accepted = await sendLetter(off.m, cliPrincipal('host-a'), letter());
  expect(accepted.status).toBe('sent');
  expect(loadLedger(off.m)).toHaveLength(1);
  // The machine default still holds where nobody overrode it.
  expect((await sendLetter(m, cliPrincipal('host-a'), letter())).status).toBe('refused');
});

test('the override travels in the envelope: the receiving machine accepts a letter that asks for it', async () => {
  const { m, worker, dirs } = fleet();
  await account(dirs.worker, 'full@example.test', [window(100)]);
  const configPath = join(m.stateDir, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const receive = async (despitePlanLimit: boolean): Promise<number> => {
    const envelope = buildEnvelope(
      cliPrincipal('host-b'),
      managedPeer('host-a', worker),
      'task',
      {
        task: null,
        defer: true,
        onBehalfOf: null,
        communicationAuthorization,
        despitePlanLimit,
      },
    );
    const previous = process.env.STITCHMUX_CONFIG;
    const write = console.error;
    console.error = () => {};
    try {
      process.env.STITCHMUX_CONFIG = configPath;
      delete process.env.STITCHMUX_SESSION;
      return await cmdReceiveChat(true, JSON.stringify(envelope));
    } finally {
      console.error = write;
      if (previous === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = previous;
    }
  };
  expect(await receive(false)).toBe(RECEIVE_REFUSED_EXIT);
  expect(await receive(true)).toBe(0);
  expect(loadLedger(m)).toHaveLength(1);
  expect(loadLedger(m)[0]?.despitePlanLimit).toBe(true);
});

test('stitchmux msg --despite-plan-limit carries the override from the command line', async () => {
  const { m, dirs } = fleet();
  await account(dirs.worker, 'full@example.test', [window(100)]);
  const configPath = join(m.stateDir, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));
  const msg = async (extra: string[]) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
      if (value !== undefined) env[key] = value;
    env.STITCHMUX_CONFIG = configPath;
    delete env.STITCHMUX_SESSION;
    delete env.STITCHMUX_TEST_REMOTE_TRANSPORT;
    const child = Bun.spawn(
      [
        'bun',
        join(import.meta.dir, 'fixtures', 'msg.ts'),
        '--communication-authorization',
        communicationAuthorizationFile,
        ...extra,
        'worker',
        'take this task',
      ],
      { env, stdout: 'pipe', stderr: 'pipe' },
    );
    const output = `${await new Response(child.stdout).text()}${await new Response(child.stderr).text()}`;
    return { code: await child.exited, output };
  };
  const refused = await msg([]);
  expect(refused.code).toBe(1);
  expect(refused.output).toContain("recipient 'worker' cannot take a turn");
  const accepted = await msg(['--despite-plan-limit']);
  expect(accepted.code).toBe(0);
  expect(accepted.output).toContain('accepted anyway');
  expect(loadLedger(m)).toHaveLength(1);
});
