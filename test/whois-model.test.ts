import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  type WatchListener,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { histFile } from '../src/agent/claude/resume.ts';
import { COMMAND_SCHEMAS } from '../src/commands/answerSchemas.ts';
import { identityLines } from '../src/commands/whois.ts';
import { inventoryPath, sessionsPath } from '../src/config/paths.ts';
import { pack, parseKnown } from '../src/fleet/peerDelta.ts';
import {
  type IdentityCache,
  sessionIdentities,
  stableIdentity,
} from '../src/session/identity.ts';
import {
  type SessionIdentity,
  SessionIdentitySchema,
  WhoisAnswerSchema,
  type WhoisEvent,
  WhoisEventSchema,
} from '../src/session/identitySchema.ts';
import { readQuestion, whoisHere } from '../src/session/whois.ts';
import {
  followIdentities,
  isWhoisWatchEvent,
  whoisAll,
  whoisFleet,
} from '../src/session/whoisFleet.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { writeEphemeralSnapshot } from '../src/util/atomic.ts';
import { present } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

const L = (value: unknown): string => JSON.stringify(value);

const NOW = '11111111-1111-4111-8111-111111111111';
const BEFORE = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const THIRD = '44444444-4444-4444-8444-444444444444';
const FOURTH = '55555555-5555-4555-8555-555555555555';

function makeInventoryRow(
  m: MachineConfig,
  session: Session,
  overrides: { running?: boolean; state?: string; model?: string | null } = {},
) {
  const running = overrides.running ?? true;
  return {
    name: session.name,
    agent: session.agent,
    uuid: session.uuid,
    address: `${m.rcPrefix}:${session.name}`,
    archived: session.archived,
    running,
    state: overrides.state ?? (running ? 'idle' : 'stopped'),
    model: overrides.model ?? null,
    contextPercent: null,
    startedAt: running ? '2026-12-05T10:00:00.000Z' : null,
    turnStartedAt: null,
    step: null,
  };
}

function writeInventory(
  m: MachineConfig,
  rows: ReturnType<typeof makeInventoryRow>[],
  opts: { pid?: number; sequence?: number; generation?: string } = {},
): void {
  writeEphemeralSnapshot(
    inventoryPath(m),
    JSON.stringify({
      generation: opts.generation ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      sequence: opts.sequence ?? 1,
      pid: opts.pid ?? process.pid,
      sessions: rows,
    }),
  );
}

function writeClaudeConversation(
  projectsDir: string,
  dir: string,
  id: string,
  title: string | null,
  at: string,
  assistantModel?: string,
): string {
  const path = histFile(dir, id, projectsDir);
  mkdirSync(join(path, '..'), { recursive: true });
  const lines: string[] = [];
  if (title !== null)
    lines.push(L({ type: 'custom-title', customTitle: title, sessionId: id }));
  lines.push(
    L({
      type: 'user',
      uuid: `${id}-u1`,
      sessionId: id,
      timestamp: at,
      cwd: dir,
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    }),
  );
  if (assistantModel !== undefined) {
    lines.push(
      L({
        type: 'assistant',
        uuid: `${id}-a1`,
        sessionId: id,
        timestamp: at,
        cwd: dir,
        message: {
          role: 'assistant',
          model: assistantModel,
          content: [{ type: 'text', text: 'hi' }],
        },
      }),
    );
  }
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
}

function initGitCheckout(dir: string, remoteUrl: string): void {
  mkdirSync(dir, { recursive: true });
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0);
  expect(
    Bun.spawnSync(['git', '-C', dir, 'remote', 'add', 'origin', remoteUrl]).exitCode,
  ).toBe(0);
}

async function until(what: string, reached: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!reached()) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await Bun.sleep(10);
  }
}

function createWorkspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-whois-model-')));
  roots.push(root);
  const projectsDir = join(root, 'claude', 'projects');
  const stateDir = join(root, 'state');
  const api = join(root, 'work', 'api');
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  initGitCheckout(api, 'git@example.com:acme/api.git');
  const m = makeMachine({ projectsDir, rcPrefix: 'host-a', stateDir });
  return { root, projectsDir, stateDir, api, m };
}

test('sessionIdentities exposes active model from daemon inventory without reading transcripts for it', async () => {
  const { m, projectsDir, api } = createWorkspace();
  const sActive = makeSession({ name: 'agent-a', uuid: NOW, dir: api });
  const sUnobserved = makeSession({ name: 'agent-b', uuid: OTHER, dir: api });
  const sStopped = makeSession({ name: 'agent-c', uuid: THIRD, dir: api });
  const sMissing = makeSession({ name: 'agent-d', uuid: FOURTH, dir: api });
  const sessions = [sActive, sUnobserved, sStopped, sMissing];

  // Even when a transcript contains an assistant model, whois reads model solely from inventory.
  writeClaudeConversation(
    projectsDir,
    api,
    NOW,
    'host-a-agent-a',
    '2026-12-05T10:00:00.000Z',
    'claude-haiku-4-5',
  );
  writeClaudeConversation(
    projectsDir,
    api,
    OTHER,
    'host-a-agent-b',
    '2026-12-05T10:01:00.000Z',
    'claude-sonnet-4-6',
  );

  writeInventory(m, [
    makeInventoryRow(m, sActive, { running: true, model: 'claude-opus-4-6' }),
    makeInventoryRow(m, sUnobserved, { running: true, model: null }),
    makeInventoryRow(m, sStopped, { running: false, model: '' }),
  ]);

  const identities = await sessionIdentities(m, sessions);
  const byName = new Map(identities.map((row) => [row.name, row]));

  for (const row of identities) {
    expect(SessionIdentitySchema.parse(row)).toEqual(row);
    expect('model' in row).toBe(true);
  }
  expect(byName.get('agent-a')?.model).toBe('claude-opus-4-6');
  expect(byName.get('agent-b')?.model).toBeNull();
  // Empty string in an inventory row normalizes to null instead of failing schema min(1).
  expect(byName.get('agent-c')?.model).toBeNull();
  expect(byName.get('agent-d')?.model).toBeNull();

  const activeIdentity = byName.get('agent-a');
  const unobservedIdentity = byName.get('agent-b');
  expect(activeIdentity).toBeDefined();
  expect(unobservedIdentity).toBeDefined();
  if (activeIdentity !== undefined && unobservedIdentity !== undefined) {
    expect(identityLines(activeIdentity, Date.now())).toContain(
      '  model         claude-opus-4-6',
    );
    expect(identityLines(unobservedIdentity, Date.now())).toContain('  model         -');
  }

  // A dead daemon PID invalidates inventory: both running and model become null.
  writeInventory(
    m,
    [makeInventoryRow(m, sActive, { running: true, model: 'claude-opus-4-6' })],
    {
      pid: 999_999,
    },
  );
  const withoutDaemon = await sessionIdentities(m, [sActive]);
  expect(withoutDaemon[0]?.running).toBeNull();
  expect(withoutDaemon[0]?.model).toBeNull();
});

test('SessionIdentitySchema and whois --schema declare optional nullable bounded model', () => {
  const baseIdentity: SessionIdentity = {
    address: 'host-a:agent-a',
    machine: 'host-a',
    name: 'agent-a',
    provider: 'claude',
    title: 'host-a-agent-a',
    dir: '/tmp/api',
    repository: 'acme/api',
    archived: false,
    running: true,
    model: 'claude-opus-4-6',
    conversation: NOW,
    conversations: [{ id: NOW, current: true, firstAt: null, lastAt: null }],
    createdAt: null,
    lastActivityAt: null,
  };

  expect(SessionIdentitySchema.parse(baseIdentity).model).toBe('claude-opus-4-6');
  expect(SessionIdentitySchema.parse({ ...baseIdentity, model: null }).model).toBeNull();

  const { model: _omitted, ...legacyIdentity } = baseIdentity;
  const parsedLegacy = SessionIdentitySchema.parse(legacyIdentity);
  expect('model' in parsedLegacy).toBe(false);

  expect(SessionIdentitySchema.safeParse({ ...baseIdentity, model: '' }).success).toBe(
    false,
  );
  expect(
    SessionIdentitySchema.safeParse({ ...baseIdentity, model: 'm'.repeat(513) }).success,
  ).toBe(false);
  expect(
    SessionIdentitySchema.safeParse({ ...baseIdentity, model: 'm'.repeat(512) }).success,
  ).toBe(true);

  // Published JSON Schema from `whois --schema` matches the contract and round-trips cleanly.
  const schemas = COMMAND_SCHEMAS.whois();
  const JsonSchemaObject = z
    .object({
      type: z.string().optional(),
      properties: z.record(z.string(), z.unknown()).optional(),
      required: z.array(z.string()).optional(),
      anyOf: z.array(z.unknown()).optional(),
    })
    .loose();
  const answerJson = JsonSchemaObject.parse(schemas.answer);
  const sessionProp = JsonSchemaObject.parse(answerJson.properties?.session);
  const sessionObject = (sessionProp.anyOf ?? [])
    .map((option) => JsonSchemaObject.parse(option))
    .find((option) => option.type === 'object');
  expect(sessionObject).toBeDefined();
  expect(sessionObject?.required).not.toContain('model');
  expect(sessionObject?.properties?.model).toMatchObject({
    anyOf: [{ type: 'string', minLength: 1, maxLength: 512 }, { type: 'null' }],
    description: expect.stringContaining('Active model'),
  });

  const roundTripAnswer = z.fromJSONSchema(schemas.answer);
  const envelope = {
    query: 'host-a:agent-a',
    found: 'session',
    by: 'address',
    session: baseIdentity,
    conversation: null,
    candidates: [{ by: 'address', session: baseIdentity }],
    machines: [{ machine: 'host-a', status: 'asked' }],
  };
  expect(roundTripAnswer.safeParse(envelope).success).toBe(true);
  expect(
    roundTripAnswer.safeParse({
      ...envelope,
      session: { ...baseIdentity, model: null },
      candidates: [{ by: 'address', session: { ...baseIdentity, model: null } }],
    }).success,
  ).toBe(true);
  expect(
    roundTripAnswer.safeParse({
      ...envelope,
      session: legacyIdentity,
      candidates: [{ by: 'address', session: legacyIdentity }],
    }).success,
  ).toBe(true);
  expect(
    roundTripAnswer.safeParse({
      ...envelope,
      session: { ...baseIdentity, model: '' },
      candidates: [{ by: 'address', session: { ...baseIdentity, model: '' } }],
    }).success,
  ).toBe(false);
});

test('isWhoisWatchEvent matches target files, null, and stitchkit atomic staging names while ignoring siblings', () => {
  const watched = new Set(['sessions.jsonl', 'inventory.json']);
  expect(isWhoisWatchEvent(null, watched)).toBe(true);
  expect(isWhoisWatchEvent('sessions.jsonl', watched)).toBe(true);
  expect(isWhoisWatchEvent('inventory.json', watched)).toBe(true);
  expect(isWhoisWatchEvent('.stitchkit-0123456789abcdef01234567.tmp', watched)).toBe(
    true,
  );
  expect(
    isWhoisWatchEvent(Buffer.from('.stitchkit-0123456789abcdef01234567.tmp'), watched),
  ).toBe(true);
  // Negative controls: unrelated siblings and non-staging temp names do not trigger re-reads.
  expect(isWhoisWatchEvent('unrelated.json', watched)).toBe(false);
  expect(isWhoisWatchEvent('.other-temp.tmp', watched)).toBe(false);
  expect(isWhoisWatchEvent('inventory.json.bak', watched)).toBe(false);
});

test('followIdentities resolves pre-rename atomic staging events via follow-up while ignoring unrelated stateDir staging churn', async () => {
  const { m, api } = createWorkspace();
  const session = makeSession({ name: 'agent-a', uuid: NOW, dir: api });
  writeInventory(m, [makeInventoryRow(m, session, { running: true, model: null })], {
    sequence: 1,
  });

  const listeners: WatchListener<string | Buffer>[] = [];
  let sessionsCalls = 0;
  const events: WhoisEvent[] = [];
  const stop = followIdentities(
    m,
    (event) => {
      if (event.event !== 'machine') events.push(event);
    },
    {
      local: true,
      recheckMs: 3_600_000,
      sessions: () => {
        sessionsCalls += 1;
        return [session];
      },
      watchDirectory: (_dir, cb) => {
        listeners.push(cb);
        return { close() {} };
      },
    },
  );
  try {
    await until('initial session announced', () => events.length === 1);
    expect(sessionsCalls).toBe(1);
    const emitWatch = present(listeners[0], 'a fake watcher listener');

    // Negative control: unrelated atomic staging write in m.stateDir (e.g. monitoring-status.json)
    // does NOT change sessions.jsonl / inventory.json stamps and must not re-run pass().
    writeEphemeralSnapshot(join(m.stateDir, 'monitoring-status.json'), '{"ok":true}');
    emitWatch('rename', '.stitchkit-0123456789abcdef01234567.tmp');
    await Bun.sleep(60);
    expect(sessionsCalls).toBe(1);
    expect(events).toHaveLength(1);

    // Positive control (pre-rename race): OS delivers ONLY the `.stitchkit-*.tmp` event BEFORE
    // rename completes and drops the final `inventory.json` rename event. The coalesced post-rename
    // follow-up still observes the new inventory stamp and announces the model transition.
    emitWatch('rename', '.stitchkit-fedcba9876543210fedcba98.tmp');
    await Bun.sleep(10);
    writeInventory(
      m,
      [makeInventoryRow(m, session, { running: true, model: 'claude-opus-4-6' })],
      {
        sequence: 2,
      },
    );
    await until('post-rename follow-up announced model', () => events.length === 2);
    expect(events[1]?.event === 'session' && events[1].session.model).toBe(
      'claude-opus-4-6',
    );
    expect(sessionsCalls).toBe(2);

    // Overlapping staging race: an unrelated sibling staging event arms the 25ms follow-up at t=0,
    // then our target's staging event arrives at t=20ms right before the first timer fires at t=25ms,
    // and our target rename lands at t=32ms (with no target rename event). The bounded trailing
    // follow-up catches the rename cleanly instead of dropping it until the 1h fallback poll.
    writeEphemeralSnapshot(join(m.stateDir, 'monitoring-status.json'), '{"tick":2}');
    emitWatch('rename', '.stitchkit-111111111111111111111111.tmp');
    await Bun.sleep(20);
    emitWatch('rename', '.stitchkit-222222222222222222222222.tmp');
    await Bun.sleep(12);
    writeInventory(
      m,
      [makeInventoryRow(m, session, { running: true, model: 'claude-sonnet-4-6' })],
      {
        sequence: 3,
      },
    );
    await until(
      'overlapping trailing follow-up announced model',
      () => events.length === 3,
    );
    expect(events[2]?.event === 'session' && events[2].session.model).toBe(
      'claude-sonnet-4-6',
    );
    expect(sessionsCalls).toBe(3);
  } finally {
    stop();
  }
});

test('a product renamed in its passport is told to a follower', async () => {
  const { m, api } = createWorkspace();
  mkdirSync(join(api, '.git'), { recursive: true });
  const session = makeSession({ name: 'agent-a', uuid: NOW, dir: api });
  const named = async (productName: string) => {
    writeFileSync(
      join(api, '.passport.json'),
      JSON.stringify({
        identity: { repositoryId: 'acme/api', project: 'api', productName },
      }),
    );
    const [identity] = await sessionIdentities(m, [session]);
    return present(identity, 'an identity');
  };
  const before = await named('Acme');
  const after = await named('Acme API');
  expect([before.productName, after.productName]).toEqual(['Acme', 'Acme API']);
  expect(stableIdentity(after)).not.toBe(stableIdentity(before));
});

test('model transitions change stableIdentity and emit session events in followIdentities', async () => {
  const { m, api } = createWorkspace();
  const session = makeSession({ name: 'agent-a', uuid: NOW, dir: api });
  writeInventory(m, [makeInventoryRow(m, session, { running: true, model: null })], {
    sequence: 1,
  });

  const [initial] = await sessionIdentities(m, [session]);
  expect(initial).toBeDefined();
  if (initial !== undefined) {
    const withOpus: SessionIdentity = { ...initial, model: 'claude-opus-4-6' };
    const withSonnet: SessionIdentity = { ...initial, model: 'claude-sonnet-4-6' };
    const movedActivity: SessionIdentity = {
      ...withOpus,
      lastActivityAt: '2026-12-05T12:00:00.000Z',
    };
    expect(stableIdentity(initial)).not.toBe(stableIdentity(withOpus));
    expect(stableIdentity(withOpus)).not.toBe(stableIdentity(withSonnet));
    expect(stableIdentity(withOpus)).toBe(stableIdentity(movedActivity));
  }

  const events: WhoisEvent[] = [];
  const stop = followIdentities(
    m,
    (event) => {
      if (event.event !== 'machine') events.push(event);
    },
    { local: true, recheckMs: 3_600_000, sessions: () => [session] },
  );
  try {
    await until('initial session announced', () => events.length === 1);
    expect(events[0]?.event === 'session' && events[0].session.model).toBeNull();

    // Wait briefly so the directory watcher is armed before atomic rename of inventory.json.
    await Bun.sleep(150);
    writeInventory(
      m,
      [makeInventoryRow(m, session, { running: true, model: 'claude-opus-4-6' })],
      {
        sequence: 2,
      },
    );
    await until('first model announced', () => events.length === 2);
    expect(events[1]?.event === 'session' && events[1].session.model).toBe(
      'claude-opus-4-6',
    );

    writeInventory(
      m,
      [makeInventoryRow(m, session, { running: true, model: 'claude-sonnet-4-6' })],
      { sequence: 3 },
    );
    await until('switched model announced', () => events.length === 3);
    expect(events[2]?.event === 'session' && events[2].session.model).toBe(
      'claude-sonnet-4-6',
    );

    // Rewriting inventory with the same model must not emit a duplicate session event.
    writeInventory(
      m,
      [makeInventoryRow(m, session, { running: true, model: 'claude-sonnet-4-6' })],
      { sequence: 4 },
    );
    await Bun.sleep(100);
    expect(events.length).toBe(3);

    // Clearing the model (e.g. session stopped) emits model: null.
    writeInventory(m, [makeInventoryRow(m, session, { running: false, model: null })], {
      sequence: 5,
    });
    await until('cleared model announced', () => events.length === 4);
    expect(events[3]?.event === 'session' && events[3].session.model).toBeNull();
    for (const event of events) expect(WhoisEventSchema.parse(event)).toEqual(event);
  } finally {
    stop();
  }
});

test('mixed-version peer omitting model validates cleanly in whoisFleet, whoisAll, and followIdentities', async () => {
  const { m, api } = createWorkspace();
  const here: MachineConfig = { ...m, fleet: { 'host-a': 'self', 'host-b': 'peer-b' } };
  const there: MachineConfig = { ...m, rcPrefix: 'host-b' };
  const session = makeSession({ name: 'agent-a', uuid: NOW, dir: api });
  const sessions = [session];

  writeInventory(here, [
    makeInventoryRow(here, session, { running: true, model: 'claude-opus-4-6' }),
  ]);

  const stripModel = (identity: SessionIdentity): Omit<SessionIdentity, 'model'> => {
    const { model: _dropped, ...legacy } = identity;
    return legacy;
  };

  let peerUpgraded = false;
  const legacyRemoteIdentity = async (): Promise<Record<string, unknown>> => {
    const [row] = await sessionIdentities(there, sessions);
    if (row === undefined) throw new Error('expected remote session identity');
    return peerUpgraded ? { ...row, model: 'gpt-5.4' } : stripModel(row);
  };

  const runPeer = async (
    _m: MachineConfig,
    machine: string,
    _alias: string | null,
    argv: string[],
  ) => {
    if (argv[1] === '_peer-read' && argv[2] === 'identities') {
      const known = parseKnown(argv[argv.indexOf('--known') + 1]);
      const remoteRow = await legacyRemoteIdentity();
      return {
        code: 0,
        stdout: L({
          machine,
          sessions: pack([remoteRow], argv.includes('--known') ? known : new Set()),
        }),
        stderr: '',
        transportFailed: false,
        delivery: 'received' as const,
      };
    }
    const remoteRow = await legacyRemoteIdentity();
    if (argv.includes('--all')) {
      return {
        code: 0,
        stdout: L({ sessions: [remoteRow], machines: [{ machine, status: 'asked' }] }),
        stderr: '',
        transportFailed: false,
        delivery: 'received' as const,
      };
    }
    return {
      code: 0,
      stdout: L({
        query: argv.at(-1) ?? '',
        found: 'session',
        by: 'address',
        session: remoteRow,
        conversation: null,
        candidates: [{ by: 'address', session: remoteRow }],
        machines: [{ machine, status: 'asked' }],
      }),
      stderr: '',
      transportFailed: false,
      delivery: 'received' as const,
    };
  };

  // Single-target whois against an older peer succeeds with no ZodError or false unavailable.
  const asked = await whoisFleet(here, 'host-b:agent-a', {
    local: false,
    sessions,
    runPeer,
  });
  expect(WhoisAnswerSchema.parse(asked)).toEqual(asked);
  expect(asked.found).toBe('session');
  expect(asked.machines).toEqual([{ machine: 'host-b', status: 'asked' }]);
  expect(asked.session?.address).toBe('host-b:agent-a');
  expect(asked.session !== null && 'model' in asked.session).toBe(false);

  // Fleet-wide --all mixes local (with model) and older peer (without model).
  const listed = await whoisAll(here, { local: false, sessions, runPeer });
  expect(listed.machines).toEqual([
    { machine: 'host-a', status: 'asked' },
    { machine: 'host-b', status: 'asked' },
  ]);
  expect(listed.sessions.find((row) => row.machine === 'host-a')?.model).toBe(
    'claude-opus-4-6',
  );
  const peerRow = listed.sessions.find((row) => row.machine === 'host-b');
  expect(peerRow).toBeDefined();
  expect(peerRow !== undefined && 'model' in peerRow).toBe(false);

  // --follow accepts an older peer and emits an update once the peer upgrades and publishes a model.
  const events: WhoisEvent[] = [];
  const stop = followIdentities(here, (event) => events.push(event), {
    local: false,
    recheckMs: 500,
    peerEveryMs: 20,
    sessions: () => sessions,
    runPeer,
  });
  try {
    await until(
      'both machines asked',
      () =>
        events.filter((event) => event.event === 'machine' && event.status === 'asked')
          .length === 2,
    );
    expect(
      events.some((event) => event.event === 'machine' && event.status === 'unavailable'),
    ).toBe(false);
    const peerInitial = events.find(
      (event) => event.event === 'session' && event.session.address === 'host-b:agent-a',
    );
    expect(peerInitial?.event === 'session' && 'model' in peerInitial.session).toBe(
      false,
    );

    peerUpgraded = true;
    await until('upgraded peer model announced', () =>
      events.some(
        (event) =>
          event.event === 'session' &&
          event.session.address === 'host-b:agent-a' &&
          event.session.model === 'gpt-5.4',
      ),
    );
  } finally {
    stop();
  }
});

test('whoisHere narrows address lookup before sessionIdentities without scanning sibling sessions', async () => {
  const { root, m, projectsDir, api } = createWorkspace();
  const target = makeSession({ name: 'agent-target', uuid: NOW, dir: api });
  const targetPath = writeClaudeConversation(
    projectsDir,
    api,
    NOW,
    'host-a-agent-target',
    '2026-12-05T10:00:00.000Z',
  );

  // 39 sibling sessions in 39 separate git repositories and conversation files.
  const sessions: Session[] = [target];
  for (let index = 0; index < 39; index++) {
    const dir = join(root, 'work', `sibling-${index}`);
    initGitCheckout(dir, `git@example.com:acme/sibling-${index}.git`);
    const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    const name = `agent-sibling-${index}`;
    writeClaudeConversation(
      projectsDir,
      dir,
      id,
      `host-a-${name}`,
      '2026-12-05T09:00:00.000Z',
    );
    sessions.push(makeSession({ name, uuid: id, dir }));
  }

  writeInventory(m, [
    makeInventoryRow(m, target, { running: true, model: 'claude-opus-4-6' }),
  ]);

  const cache: IdentityCache = new Map();
  const startedAt = performance.now();
  const result = await whoisHere(m, readQuestion('host-a:agent-target'), sessions, cache);
  const elapsedMs = performance.now() - startedAt;

  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0]?.by).toBe('address');
  expect(result.candidates[0]?.session).toMatchObject({
    address: 'host-a:agent-target',
    provider: 'claude',
    repository: 'acme/api',
    model: 'claude-opus-4-6',
  });
  // Deterministic proof that none of the 39 sibling sessions' conversation files were touched.
  expect([...cache.keys()]).toEqual([targetPath]);
  expect(elapsedMs).toBeLessThan(300);

  // Non-matching local or foreign addresses do not touch any session at all.
  const missCache: IdentityCache = new Map();
  expect(
    await whoisHere(m, readQuestion('host-a:no-such-session'), sessions, missCache),
  ).toEqual({
    candidates: [],
    conversation: null,
  });
  expect(
    await whoisHere(m, readQuestion('host-b:agent-target'), sessions, missCache),
  ).toEqual({
    candidates: [],
    conversation: null,
  });
  expect(missCache.size).toBe(0);
});

test('targeted address lookup preserves shared-title collision and claimed-uuid guards', async () => {
  const { m, projectsDir, api } = createWorkspace();
  writeClaudeConversation(
    projectsDir,
    api,
    BEFORE,
    'host-a-agent-a',
    '2026-09-01T10:00:00.000Z',
  );
  writeClaudeConversation(
    projectsDir,
    api,
    NOW,
    'host-a-agent-a',
    '2026-09-02T10:00:00.000Z',
  );
  const otherPath = writeClaudeConversation(
    projectsDir,
    api,
    OTHER,
    'host-a-other',
    '2026-09-03T10:00:00.000Z',
  );

  // Positive control: alone, `agent-a` owns both its earlier conversation BEFORE and current NOW,
  // and reads only the title (never the 256 KB head/tail timestamps) of an unrelated sibling file.
  const aloneCache: IdentityCache = new Map();
  const aloneAnswer = await whoisHere(
    m,
    readQuestion('host-a:agent-a'),
    [makeSession({ name: 'agent-a', uuid: NOW, dir: api })],
    aloneCache,
  );
  expect(aloneAnswer.candidates[0]?.session.conversations.map((life) => life.id)).toEqual(
    [BEFORE, NOW],
  );
  expect(aloneCache.get(otherPath)?.title).toBe('host-a-other');
  expect(aloneCache.get(otherPath)?.times).toBeUndefined();

  // Shared title (`agent-a` and `cc-agent-a` both launch as `host-a-agent-a`): neither steals BEFORE.
  const sharedTitleSessions = [
    makeSession({ name: 'agent-a', uuid: NOW, dir: api }),
    makeSession({ name: 'cc-agent-a', uuid: OTHER, dir: api }),
  ];
  const sharedAnswer = await whoisHere(
    m,
    readQuestion('host-a:agent-a'),
    sharedTitleSessions,
  );
  expect(
    sharedAnswer.candidates[0]?.session.conversations.map((life) => life.id),
  ).toEqual([NOW]);

  // Another session currently owns BEFORE: targeted lookup must still exclude BEFORE.
  const claimedSessions = [
    makeSession({ name: 'agent-a', uuid: NOW, dir: api }),
    makeSession({ name: 'agent-z', uuid: BEFORE, dir: api }),
  ];
  const claimedAnswer = await whoisHere(
    m,
    readQuestion('host-a:agent-a'),
    claimedSessions,
  );
  expect(
    claimedAnswer.candidates[0]?.session.conversations.map((life) => life.id),
  ).toEqual([NOW]);
});

test('CLI self-whois returns active model read-only, and outside-session exits 1 without JSON', async () => {
  const { root, m, projectsDir, api } = createWorkspace();
  const active = makeSession({ name: 'worker', uuid: NOW, dir: api });
  const quiet = makeSession({ name: 'quiet', uuid: OTHER, dir: api });
  writeClaudeConversation(
    projectsDir,
    api,
    NOW,
    'host-a-worker',
    '2026-12-05T10:00:00.000Z',
  );
  writeFileSync(sessionsPath(m), `${L(active)}\n${L(quiet)}\n`);
  writeInventory(m, [
    makeInventoryRow(m, active, { running: true, model: 'claude-opus-4-6' }),
    makeInventoryRow(m, quiet, { running: true, model: null }),
  ]);

  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, JSON.stringify(m));

  const runWhois = async (
    envOverrides: Record<string, string | undefined>,
    args: string[],
  ) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      STITCHMUX_CONFIG: configPath,
    };
    delete env.STITCHMUX_SESSION;
    delete env.STITCHMUX_ADDRESS;
    delete env.STITCHMUX_CHAT_CREDENTIAL;
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        join(import.meta.dir, '../src/cli.ts'),
        'whois',
        ...args,
      ],
      { cwd: root, env, stdout: 'pipe', stderr: 'pipe' },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };

  // Inside a managed session without STITCHMUX_CHAT_CREDENTIAL (read-only contract).
  const inside = await runWhois({ STITCHMUX_SESSION: 'worker' }, ['--local', '--json']);
  expect([inside.code, inside.stderr]).toEqual([0, '']);
  const parsedInside = WhoisAnswerSchema.parse(JSON.parse(inside.stdout));
  expect(parsedInside).toMatchObject({
    found: 'session',
    by: 'address',
    session: {
      address: 'host-a:worker',
      provider: 'claude',
      model: 'claude-opus-4-6',
    },
    machines: [{ machine: 'host-a', status: 'asked' }],
  });

  // Running session whose model has not been observed yet returns explicit model: null.
  const unobserved = await runWhois({ STITCHMUX_SESSION: 'quiet' }, [
    '--local',
    '--json',
  ]);
  expect([unobserved.code, unobserved.stderr]).toEqual([0, '']);
  const parsedQuiet = WhoisAnswerSchema.parse(JSON.parse(unobserved.stdout));
  expect(parsedQuiet.session?.model).toBeNull();

  // Outside a StitchMux session (unset or empty STITCHMUX_SESSION): exit 1, stderr error, no JSON.
  for (const envOverrides of [
    {},
    { STITCHMUX_SESSION: '' },
    { STITCHMUX_ADDRESS: 'host-a:worker' },
  ]) {
    const outside = await runWhois(envOverrides, ['--local', '--json']);
    expect(outside.code).toBe(1);
    expect(outside.stdout).toBe('');
    expect(outside.stderr).toContain('ask about one thing');
  }
});
