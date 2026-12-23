import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_CREDENTIAL_ENV, rotateChatCredential } from '../src/chat/auth.ts';
import { CommunicationAuthorizationSchema } from '../src/chat/communicationAuthorizationSchema.ts';
import {
  managedRegistration,
  type PartyRegistration,
  resolveCommunicationBasis,
} from '../src/chat/communicationBasis.ts';
import {
  codexAppPeer,
  managedPeer,
  principalLabel,
  targetLabel,
} from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { localMessageLookup } from '../src/chat/localMessages.ts';
import { ChatMessageSchema } from '../src/chat/messageSchema.ts';
import { cmdReceiveChat } from '../src/commands/receiveChat.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import { chatAuthPath, sessionsPath } from '../src/config/paths.ts';
import { acceptControlMessage } from '../src/control/message.ts';
import { appendOutbound } from '../src/fleet/outbox.ts';
import {
  loadSessions,
  updateSessionUuid,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import type { ChatMessage, MachineConfig, Session } from '../src/types.ts';
import { makeSession } from './helpers.ts';

// The case this file exists for. A person gave two sessions leave to correspond and said it to ONE
// of them; the other holds no such line in its own conversation. Quoting a neighbour is prose, so
// the receipt could not be produced at all and the person had to repeat the words a second time,
// for the protocol. Referenced as a stitchmux record the same permission is checkable — which is what
// every test below actually exercises.

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-basis-'));
  roots.push(dir);
  const cfg = {
    claudeBin: '/bin/claude',
    tmuxBin: '/bin/tmux',
    projectsDir: '/p',
    rcPrefix: 'host-a',
    stateDir: dir,
    bootLabel: 'b',
  };
  const cfgPath = join(dir, 'machine.json');
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const m = MachineConfigSchema.parse(cfg);
  const row = (name: string) =>
    JSON.stringify({
      name,
      dir: '/tmp/x',
      uuid: randomUUID(),
      agent: 'claude',
      chatEnabled: true,
    });
  writeFileSync(sessionsPath(m), `${row('alice')}\n${row('bob')}\n${row('carol')}\n`);
  for (const session of loadSessions(m)) rotateChatCredential(m, session);
  const named = (name: string): Session => {
    const session = loadSessions(m).find((item) => item.name === name);
    if (session === undefined) throw new Error(`no session ${name}`);
    return session;
  };
  return { dir, cfgPath, m, named };
}

function authorizationFile(dir: string, value: unknown): string {
  const path = join(dir, `authorization-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

/** A letter that ARRIVED here, exactly as the remote receive path records it. */
function arrival(
  m: MachineConfig,
  from: Session,
  to: Session,
  body: string,
): ChatMessage {
  const message = ChatMessageSchema.parse({
    v: 2,
    id: randomUUID(),
    ts: new Date().toISOString(),
    from: managedPeer(m.rcPrefix, from),
    to: managedPeer(m.rcPrefix, to),
    body,
    task: null,
    defer: true,
    onBehalfOf: null,
    notBefore: null,
  });
  appendMessage(m, message);
  return message;
}

async function runMsg(cfgPath: string, sender: string, args: string[]) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  env.STITCHMUX_CONFIG = cfgPath;
  env.STITCHMUX_SESSION = sender;
  const m = MachineConfigSchema.parse(JSON.parse(await Bun.file(cfgPath).text()));
  const session = loadSessions(m).find((item) => item.name === sender);
  if (session !== undefined)
    env[CHAT_CREDENTIAL_ENV] = (
      await Bun.file(chatAuthPath(m, session.name)).text()
    ).trim();
  const proc = Bun.spawn(['bun', CLI, 'msg', ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

const RATIONALE =
  'Answer the neighbour that carried the permission, inside the work it named, and return the result there.';

test('a permission that arrived in a peer letter is produced as a reference, and the thread carries it', async () => {
  const f = setup();
  const bob = f.named('bob');
  const letter = arrival(
    f.m,
    bob,
    f.named('alice'),
    'Max approved both ways, three letters each',
  );

  const peerLetter = authorizationFile(f.dir, {
    basis: 'peer-letter',
    whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
    userAuthorizationQuote: 'Max approved both ways, three letters each',
    sourceMessageRef: `${bob.uuid}#${letter.id}`,
  });
  const first = await runMsg(f.cfgPath, 'alice', [
    'bob',
    'taking it',
    '--communication-authorization',
    peerLetter,
  ]);
  expect(first.stderr).not.toContain('msg:');
  expect(first.code).toBe(0);
  const sent = loadLedger(f.m).at(-1);
  expect(sent?.communicationAuthorization).toMatchObject({
    basis: 'peer-letter',
    sourceMessageRef: `${bob.uuid}#${letter.id}`,
  });
  expect(sent?.communicationReceipt).toMatchObject({
    rootMessageId: sent?.id,
    sourceLetter: { id: letter.id, body: letter.body, from: letter.from, to: letter.to },
  });

  // The second and third letters of the same correspondence repeat nothing: they point at the
  // authorization already established, which is the only form a receipt can take and still be read
  // a month later.
  let previous = sent?.id ?? '';
  for (const body of ['first result', 'second result']) {
    const continuation = authorizationFile(f.dir, {
      basis: 'thread-continuation',
      sourceMessageRef: `${bob.uuid}#${previous}`,
    });
    const next = await runMsg(f.cfgPath, 'alice', [
      'bob',
      body,
      '--communication-authorization',
      continuation,
    ]);
    expect(next.stderr).not.toContain('msg:');
    expect(next.code).toBe(0);
    const record = loadLedger(f.m).at(-1);
    expect(record?.body).toBe(body);
    expect(record?.communicationReceipt).toEqual(sent?.communicationReceipt);
    expect(record?.communicationAuthorization).toEqual({
      basis: 'thread-continuation',
      sourceMessageRef: `${bob.uuid}#${previous}`,
    });
    previous = record?.id ?? '';
  }
});

test('a reference is refused when it does not say what the sender claims', async () => {
  const f = setup();
  const bob = f.named('bob');
  const carol = f.named('carol');
  // A real letter — addressed to someone else. An id alone proves nothing about who was given leave.
  const toCarol = arrival(f.m, bob, carol, 'Max approved both ways');
  const mine = arrival(
    f.m,
    f.named('alice'),
    carol,
    'a letter of mine to a different recipient',
  );
  const before = loadLedger(f.m).length;
  const cases: [string, unknown][] = [
    [
      'was addressed to',
      {
        basis: 'peer-letter',
        whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
        userAuthorizationQuote: 'Max approved both ways',
        sourceMessageRef: `${bob.uuid}#${toCarol.id}`,
      },
    ],
    [
      'has no record',
      {
        basis: 'peer-letter',
        whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
        userAuthorizationQuote: 'Max approved both ways',
        sourceMessageRef: `${bob.uuid}#${randomUUID()}`,
      },
    ],
    [
      'addressed to a different recipient',
      { basis: 'thread-continuation', sourceMessageRef: `${bob.uuid}#${mine.id}` },
    ],
    [
      'invalid communication authorization',
      {
        whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
        userAuthorizationQuote: 'Max approved both ways',
        sourceMessageRef: 'chat://somewhere',
      },
    ],
  ];
  for (const [expected, value] of cases) {
    const result = await runMsg(f.cfgPath, 'alice', [
      'bob',
      'must not be sent',
      '--communication-authorization',
      authorizationFile(f.dir, value),
    ]);
    expect(result.stderr).toContain(expected);
    expect(result.code).toBe(1);
  }
  expect(loadLedger(f.m)).toHaveLength(before); // refused before anything was written
});

test('a continuation cannot inherit from a message that carries no authorization', async () => {
  const f = setup();
  const bob = f.named('bob');
  // Alice's own earlier letter to bob, recorded before the receipt existed: it has nothing to pass on.
  const unauthorized = arrival(
    f.m,
    f.named('alice'),
    bob,
    'an older letter with no receipt',
  );
  const result = await runMsg(f.cfgPath, 'alice', [
    'bob',
    'must not be sent',
    '--communication-authorization',
    authorizationFile(f.dir, {
      basis: 'thread-continuation',
      sourceMessageRef: `${bob.uuid}#${unauthorized.id}`,
    }),
  ]);
  expect(result.stderr).toContain('carries no authorization');
  expect(result.code).toBe(1);
});

test('a letter sent to another machine is found where it actually lives', () => {
  // Cross-machine mail is stored in the RECIPIENT's ledger; this machine keeps only the outbound
  // envelope. A lookup that read the ledger alone would answer "no record" for every letter we sent
  // abroad — which is exactly the half a continuation of a remote correspondence points at.
  const f = setup();
  const envelope = ChatMessageSchema.parse({
    v: 2,
    id: randomUUID(),
    ts: new Date().toISOString(),
    from: managedPeer(f.m.rcPrefix, f.named('alice')),
    to: { ...managedPeer(f.m.rcPrefix, f.named('bob')), machine: 'host-b' },
    body: 'sent abroad',
    task: null,
    defer: true,
    onBehalfOf: null,
    notBefore: null,
  });
  appendOutbound(f.m, { kind: 'msg', envelope, result: { ok: true, detail: '' } });
  expect(loadLedger(f.m).find((slot) => slot?.id === envelope.id)).toBeUndefined();
  expect(localMessageLookup(f.m)(envelope.id)?.message.body).toBe('sent abroad');
});

test('the refusal names all three bases, so the reader learns what would be accepted', async () => {
  const f = setup();
  const result = await runMsg(f.cfgPath, 'alice', ['bob', 'no file at all']);
  expect(result.code).toBe(1);
  for (const basis of ['user-instruction', 'peer-letter', 'thread-continuation'])
    expect(result.stderr).toContain(basis);
  expect(result.stderr).toContain('<peer thread uuid>#<message uuid>');
  expect(result.stderr).toContain('"basis": "user-instruction"');
  expect(result.stderr).toContain('"basis": "thread-continuation"');
  // The user-instruction reference is a pointer for the reader, and the help says so: an example
  // shaped like a record id sent agents searching a transcript for one that does not exist.
  expect(result.stderr).toContain(
    '"sourceMessageRef": "<your address> · user message <date time>"',
  );
  expect(result.stderr).toContain('Do not search a transcript for a message id');
});

test('a user-instruction reference in the documented prose form is accepted as before', () => {
  const sourceMessageRef = 'host-a:agent-a · user message 2026-09-15 13:31 +07:00';
  const authorization = CommunicationAuthorizationSchema.parse({
    basis: 'user-instruction',
    whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope:
      'Contact the designated reviewer to obtain the requested review result within scope.',
    userAuthorizationQuote: 'write to the reviewer',
    sourceMessageRef,
  });
  const receipt = resolveCommunicationBasis(
    managedPeer('host-a', makeSession({ name: 'agent-a' })),
    managedPeer('host-a', makeSession({ name: 'agent-b' })),
    null,
    authorization,
    () => null,
  );
  expect(receipt?.authorization.sourceMessageRef).toBe(sourceMessageRef);
});

test('a receipt written before the basis was named stays readable and claims nothing', () => {
  // The 13 records already in a live ledger. Absence is not the `user-instruction` basis: it is a
  // record that never stated one, and reading it as a stated basis would invent the fact.
  const legacy = CommunicationAuthorizationSchema.parse({
    whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
    userAuthorizationQuote: 'the words as the user said them',
    sourceMessageRef: 'chat://conversation/1',
  });
  expect(legacy.basis).toBeUndefined();
  // And the shape a continuation drops is required of every basis that asserts one.
  for (const invalid of [
    { basis: 'peer-letter', sourceMessageRef: `${randomUUID()}#${randomUUID()}` },
    {
      basis: 'peer-letter',
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
      userAuthorizationQuote: 'quoted',
      sourceMessageRef: 'not a stitchmux record',
    },
    {
      basis: 'thread-continuation',
      userAuthorizationQuote: 'quoted again, which is exactly the ritual',
      sourceMessageRef: `${randomUUID()}#${randomUUID()}`,
    },
    { basis: 'thread-continuation', sourceMessageRef: `${randomUUID()}#not-a-uuid` },
  ])
    expect(CommunicationAuthorizationSchema.safeParse(invalid).success).toBe(false);
});

test('a continuation cannot be opened out of a letter that never reached its recipient', () => {
  // The looseness this closes: a letter this machine failed to deliver abroad still has an id, a
  // record and a complete receipt here, and every other check passes on it — so a correspondence
  // could be claimed from a letter nobody ever received.
  const f = setup();
  const from = managedPeer(f.m.rcPrefix, f.named('alice'));
  const away = { ...managedPeer(f.m.rcPrefix, f.named('bob')), machine: 'host-b' };
  const opening = ChatMessageSchema.parse({
    v: 2,
    id: randomUUID(),
    ts: new Date().toISOString(),
    from,
    to: away,
    body: 'never arrived',
    task: 'held',
    defer: true,
    onBehalfOf: null,
    notBefore: null,
    communicationAuthorization: {
      basis: 'user-instruction',
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope:
        'Contact this isolated test recipient to exercise the requested message admission behavior.',
      userAuthorizationQuote: 'Send the fixture message to the isolated test recipient.',
      sourceMessageRef: 'fixture://user/message-1',
    },
    communicationReceipt: {
      rootMessageId: randomUUID(),
      authorization: {
        basis: 'user-instruction',
        whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope:
          'Contact this isolated test recipient to exercise the requested message admission behavior.',
        userAuthorizationQuote:
          'Send the fixture message to the isolated test recipient.',
        sourceMessageRef: 'fixture://user/message-1',
      },
      sourceLetter: null,
    },
  });
  const claim = CommunicationAuthorizationSchema.parse({
    basis: 'thread-continuation',
    sourceMessageRef: `${away.threadId}#${opening.id}`,
  });
  appendOutbound(f.m, {
    kind: 'msg',
    envelope: opening,
    result: { ok: false, detail: 'transport failed' },
  });
  expect(() =>
    resolveCommunicationBasis(from, away, 'held', claim, localMessageLookup(f.m)),
  ).toThrow('never reached its recipient');

  // CONTROL, the other direction: the identical reference on a letter transit did settle. Nothing
  // else about the claim changes, so the refusal above is about delivery and nothing else.
  appendOutbound(f.m, {
    kind: 'msg',
    envelope: opening,
    result: { ok: true, detail: '' },
  });
  expect(
    resolveCommunicationBasis(from, away, 'held', claim, localMessageLookup(f.m)),
  ).toMatchObject({ sourceLetter: null });
});

test('a peer-letter reply is accepted after the recipient managed session changes conversation', async () => {
  const f = setup();
  const generation = randomUUID();
  const registeredAt = '2026-12-01T00:00:00.000Z';
  const aliceBefore = {
    ...f.named('alice'),
    registrationGeneration: generation,
    registeredAt,
  };
  const bob = f.named('bob');
  await writeSessionsUnlocked(f.m, [aliceBefore, bob, f.named('carol')]);

  // 1) Letter arriving via local `msg` gets stamped with the recipient's registrationGeneration.
  const bobOpening = authorizationFile(f.dir, {
    basis: 'user-instruction',
    whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
    userAuthorizationQuote: 'Owner approved replying with the final summary.',
    sourceMessageRef: 'host-a:bob · user message 2026-12-16 09:00 +04:00',
  });
  const sentToAlice = await runMsg(f.cfgPath, 'bob', [
    'alice',
    'Owner approved replying with the final summary.',
    '--task',
    'summary',
    '--communication-authorization',
    bobOpening,
  ]);
  expect(sentToAlice.code).toBe(0);
  const stampedLetter = loadLedger(f.m).at(-1);
  expect(stampedLetter?.registrationGeneration).toBe(generation);
  if (stampedLetter === undefined || stampedLetter === null)
    throw new Error('expected letter');

  // 2) Pre-upgrade letter without registrationGeneration, recorded after registeredAt.
  const legacyLetter = ChatMessageSchema.parse({
    v: 2,
    id: randomUUID(),
    ts: '2026-12-10T05:00:00.000Z',
    from: managedPeer(f.m.rcPrefix, bob),
    to: managedPeer(f.m.rcPrefix, aliceBefore),
    body: 'Owner approved replying on the legacy letter.',
    task: 'legacy-summary',
    defer: true,
    onBehalfOf: null,
    notBefore: null,
  });
  appendMessage(f.m, legacyLetter);

  // Move alice to a new conversation uuid (as follow-the-fork does after compaction or /clear).
  const nextUuid = randomUUID();
  expect(await updateSessionUuid(f.m, 'alice', nextUuid)).toBe(true);
  expect(f.named('alice').uuid).toBe(nextUuid);
  expect(f.named('alice').registrationGeneration).toBe(generation);

  for (const [task, letter, quote] of [
    ['summary', stampedLetter, 'Owner approved replying with the final summary.'],
    ['legacy-summary', legacyLetter, 'Owner approved replying on the legacy letter.'],
  ] as const) {
    const auth = authorizationFile(f.dir, {
      basis: 'peer-letter',
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
      userAuthorizationQuote: quote,
      sourceMessageRef: `${bob.uuid}#${letter.id}`,
    });
    const reply = await runMsg(f.cfgPath, 'alice', [
      'bob',
      '--to-agent',
      'claude',
      '--to-thread',
      bob.uuid,
      '--task',
      task,
      '--communication-authorization',
      auth,
      `reply for ${task}`,
    ]);
    expect(reply.stderr).not.toContain('msg:');
    expect(reply.code).toBe(0);
    const recorded = loadLedger(f.m).at(-1);
    expect(recorded?.from.kind === 'managed' ? recorded.from.threadId : null).toBe(
      nextUuid,
    );
    expect(recorded?.communicationReceipt?.sourceLetter?.id).toBe(letter.id);
  }

  // Control message.send from the same managed session after the conversation move also succeeds.
  const aliceAfter = f.named('alice');
  const controlReply = await acceptControlMessage(
    f.m,
    managedPeer(f.m.rcPrefix, aliceAfter),
    {
      target: managedPeer(f.m.rcPrefix, bob),
      messageId: randomUUID(),
      body: 'control reply after move',
      task: 'summary',
      communicationAuthorization: {
        basis: 'peer-letter',
        whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
        userAuthorizationQuote: 'Owner approved replying with the final summary.',
        sourceMessageRef: `${bob.uuid}#${stampedLetter.id}`,
      },
    },
    AbortSignal.timeout(5000),
  );
  expect(controlReply.accepted).toBe(true);

  // Stamped registrationGeneration also protects against sender clock skew before registeredAt.
  const skewedLetter = ChatMessageSchema.parse({
    ...stampedLetter,
    id: randomUUID(),
    ts: '2026-11-30T23:55:00.000Z',
  });
  const receipt = resolveCommunicationBasis(
    managedPeer(f.m.rcPrefix, aliceAfter),
    managedPeer(f.m.rcPrefix, bob),
    'summary',
    {
      basis: 'peer-letter',
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
      userAuthorizationQuote: 'Owner approved replying with the final summary.',
      sourceMessageRef: `${bob.uuid}#${skewedLetter.id}`,
    },
    (id) =>
      id === skewedLetter.id ? { message: skewedLetter, reachedRecipient: true } : null,
    {
      sender: managedRegistration(f.m.rcPrefix, managedPeer(f.m.rcPrefix, aliceAfter), [
        aliceAfter,
      ]),
    },
  );
  expect(receipt?.sourceLetter?.id).toBe(skewedLetter.id);
});

test('a peer-letter refusal names both recorded recipient and checked sender on every mismatch', async () => {
  const f = setup();
  const gen1 = randomUUID();
  const gen2 = randomUUID();
  const bob = f.named('bob');
  const carol = f.named('carol');
  const aliceOld = {
    ...f.named('alice'),
    registrationGeneration: gen1,
    registeredAt: '2026-12-01T00:00:00.000Z',
  };
  await writeSessionsUnlocked(f.m, [aliceOld, bob, carol]);

  const toCarol = arrival(f.m, bob, carol, 'Owner approved both ways');
  const wrongSession = await runMsg(f.cfgPath, 'alice', [
    'bob',
    '--communication-authorization',
    authorizationFile(f.dir, {
      basis: 'peer-letter',
      whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
      userAuthorizationQuote: 'Owner approved both ways',
      sourceMessageRef: `${bob.uuid}#${toCarol.id}`,
    }),
    'must fail',
  ]);
  expect(wrongSession.code).toBe(1);
  expect(wrongSession.stderr).toContain(
    'Referenced message was addressed to a different recipient',
  );
  expect(wrongSession.stderr).toContain(`recorded ${targetLabel(toCarol.to)}`);
  expect(wrongSession.stderr).toContain(
    `current ${principalLabel(managedPeer(f.m.rcPrefix, aliceOld))}`,
  );

  // Stamped letter addressed to aliceOld must be refused once alice is replaced with gen2 (even
  // within the same timestamp) or switched to another runtime.
  const toAliceStamped = ChatMessageSchema.parse({
    ...arrival(f.m, bob, aliceOld, 'Owner approved both ways'),
    registrationGeneration: gen1,
  });
  const toAliceLegacy = ChatMessageSchema.parse({
    v: 2,
    id: randomUUID(),
    ts: '2026-12-05T00:00:00.000Z',
    from: managedPeer(f.m.rcPrefix, bob),
    to: managedPeer(f.m.rcPrefix, aliceOld),
    body: 'Owner approved both ways',
    task: null,
    defer: true,
    onBehalfOf: null,
    notBefore: null,
  });
  const claimFor = (letter: ChatMessage) => ({
    basis: 'peer-letter' as const,
    whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
    userAuthorizationQuote: 'Owner approved both ways',
    sourceMessageRef: `${bob.uuid}#${letter.id}`,
  });

  const aliceRecreated = {
    ...aliceOld,
    uuid: randomUUID(),
    registrationGeneration: gen2,
    registeredAt: '2026-12-10T00:00:00.000Z',
  };
  const aliceCodex = { ...aliceOld, uuid: randomUUID(), agent: 'codex' as const };
  const aliceOtherHost = managedPeer('host-b', { ...aliceOld, uuid: randomUUID() });
  const appOne = codexAppPeer('host-a', randomUUID(), 'one');
  const appTwo = codexAppPeer('host-a', randomUUID(), 'two');
  const toAppOne = ChatMessageSchema.parse({
    v: 2,
    id: randomUUID(),
    ts: '2026-12-10T00:00:00.000Z',
    from: managedPeer(f.m.rcPrefix, bob),
    to: appOne,
    body: 'Owner approved both ways',
    task: null,
    defer: true,
    onBehalfOf: null,
    notBefore: null,
  });

  // Remote sender cannot match a local session row sharing the same name.
  expect(managedRegistration('host-a', aliceOtherHost, [aliceOld])).toBeNull();

  const cases: {
    letter: ChatMessage;
    sender: Parameters<typeof resolveCommunicationBasis>[0];
    registration: PartyRegistration | undefined;
    detail: string;
  }[] = [
    {
      letter: toAliceStamped,
      sender: managedPeer('host-a', aliceRecreated),
      registration: { registrationGeneration: gen2, registeredAt: aliceOld.registeredAt },
      detail: 'prior registration',
    },
    {
      letter: toAliceLegacy,
      sender: managedPeer('host-a', aliceRecreated),
      registration: {
        registrationGeneration: gen2,
        registeredAt: aliceRecreated.registeredAt,
      },
      detail: 'prior registration',
    },
    {
      letter: toAliceStamped,
      sender: managedPeer('host-a', { ...aliceOld, uuid: randomUUID() }),
      registration: undefined,
      detail: 'unverified registration',
    },
    {
      letter: toAliceStamped,
      sender: managedPeer('host-a', aliceCodex),
      registration: { registrationGeneration: gen1, registeredAt: aliceOld.registeredAt },
      detail: 'different recipient',
    },
    {
      letter: toAliceStamped,
      sender: aliceOtherHost,
      registration: { registrationGeneration: gen1, registeredAt: aliceOld.registeredAt },
      detail: 'different recipient',
    },
    {
      letter: toAppOne,
      sender: appTwo,
      registration: undefined,
      detail: 'different recipient',
    },
  ];
  for (const item of cases) {
    let message = '';
    try {
      resolveCommunicationBasis(
        item.sender,
        managedPeer('host-a', bob),
        null,
        claimFor(item.letter),
        (id) =>
          id === item.letter.id ? { message: item.letter, reachedRecipient: true } : null,
        { sender: item.registration },
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(item.detail);
    expect(message).toContain(`recorded ${targetLabel(item.letter.to)}`);
    expect(message).toContain(`current ${principalLabel(item.sender)}`);
  }
});

test('remote chat receive stamps registrationGeneration and stays idempotent across retries', async () => {
  const f = setup();
  const generation = randomUUID();
  const alice = { ...f.named('alice'), registrationGeneration: generation };
  const bob = makeSession({ name: 'bob', uuid: randomUUID() });
  await writeSessionsUnlocked(f.m, [alice, f.named('carol')]);

  const previousConfig = process.env.STITCHMUX_CONFIG;
  const previousSession = process.env.STITCHMUX_SESSION;
  process.env.STITCHMUX_CONFIG = f.cfgPath;
  delete process.env.STITCHMUX_SESSION;
  try {
    const incoming = ChatMessageSchema.parse({
      v: 2,
      id: randomUUID(),
      ts: new Date().toISOString(),
      from: managedPeer('host-b', bob),
      to: managedPeer('host-a', alice),
      body: 'Owner approved replying to this remote request.',
      task: 'remote-task',
      defer: true,
      onBehalfOf: null,
      notBefore: null,
      communicationAuthorization: {
        basis: 'user-instruction',
        whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
        userAuthorizationQuote: 'Owner approved replying to this remote request.',
        sourceMessageRef: 'host-b:bob · user message 2026-12-16 09:00 +04:00',
      },
    });
    const raw = JSON.stringify(incoming);
    expect(await cmdReceiveChat(true, raw)).toBe(0);
    expect(await cmdReceiveChat(true, raw)).toBe(0);
    const ledger = loadLedger(f.m);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.registrationGeneration).toBe(generation);

    // A retry of a pre-upgrade record (stored without registrationGeneration) stays idempotent.
    const preUpgrade = { ...incoming, id: randomUUID() };
    appendMessage(f.m, preUpgrade);
    expect(await cmdReceiveChat(true, JSON.stringify(preUpgrade))).toBe(0);
    expect(loadLedger(f.m)).toHaveLength(2);

    // An explicit mismatched registrationGeneration is refused.
    const wrongGen = {
      ...incoming,
      id: randomUUID(),
      registrationGeneration: randomUUID(),
    };
    expect(await cmdReceiveChat(true, JSON.stringify(wrongGen))).toBe(1);
    expect(loadLedger(f.m)).toHaveLength(2);
  } finally {
    if (previousConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = previousConfig;
    if (previousSession === undefined) delete process.env.STITCHMUX_SESSION;
    else process.env.STITCHMUX_SESSION = previousSession;
  }
});

const OPENING = {
  basis: 'user-instruction',
  whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope: RATIONALE,
  userAuthorizationQuote: 'Ask whoever the work needs.',
  sourceMessageRef: 'host-a:bob · user message 2026-12-22 20:50 +04:00',
};

test('only the first letter about a task says what permits it: a reply and every later letter pass bare', async () => {
  const f = setup();
  const registeredAt = '2026-12-01T00:00:00.000Z';
  await writeSessionsUnlocked(
    f.m,
    ['alice', 'bob', 'carol'].map((name) => ({
      ...f.named(name),
      registeredAt,
      registrationGeneration: randomUUID(),
    })),
  );
  const file = authorizationFile(f.dir, OPENING);
  const say = (from: string, to: string, body: string, ...rest: string[]) =>
    runMsg(f.cfgPath, from, [to, body, '--task', 'archive', ...rest]);

  // CONTROL: before anything was exchanged a bare letter is refused, and nothing is written.
  expect((await say('alice', 'bob', 'too early')).code).toBe(1);
  expect(loadLedger(f.m)).toHaveLength(0);

  expect(
    (await say('bob', 'alice', 'send me it', '--communication-authorization', file)).code,
  ).toBe(0);
  const asked = loadLedger(f.m).at(-1);
  const reply = await say('alice', 'bob', 'here it is');
  expect(reply.stderr).not.toContain('msg:');
  expect(reply.code).toBe(0);
  const replied = loadLedger(f.m).at(-1);
  expect(replied?.communicationAuthorization).toEqual({
    basis: 'thread-continuation',
    sourceMessageRef: `${f.named('bob').uuid}#${asked?.id}`,
  });
  // The reply stands on the words the asker quoted.
  expect(replied?.communicationReceipt).toEqual(asked?.communicationReceipt);

  // Both have moved to a new conversation since; the correspondence is still theirs.
  for (const name of ['alice', 'bob'])
    expect(await updateSessionUuid(f.m, name, randomUUID())).toBe(true);
  expect((await say('alice', 'bob', 'one more thing')).code).toBe(0);
  expect((await say('bob', 'alice', 'got both')).code).toBe(0);
  expect(loadLedger(f.m).at(-1)?.communicationReceipt).toEqual(
    asked?.communicationReceipt,
  );

  // CONTROLS: somebody else, and other work.
  expect((await say('carol', 'bob', 'me too')).code).toBe(1);
  expect(
    (await runMsg(f.cfgPath, 'alice', ['bob', 'else', '--task', 'other'])).code,
  ).toBe(1);

  // CONTROL: a session made again under the name is another one.
  const again = {
    ...f.named('bob'),
    uuid: randomUUID(),
    registrationGeneration: randomUUID(),
    registeredAt: new Date(Date.now() + 1000).toISOString(),
  };
  await writeSessionsUnlocked(f.m, [f.named('alice'), again, f.named('carol')]);
  expect((await say('alice', 'bob', 'to a stranger')).code).toBe(1);
  expect(loadLedger(f.m)).toHaveLength(4);
});

test('a letter that carries the words of the person opens one to the third the work names', async () => {
  const f = setup();
  const bob = f.named('bob');
  const letter = arrival(
    f.m,
    bob,
    f.named('alice'),
    'Give carol the archive. The owner: "write to whoever you need"',
  );
  const claim = (quote: string) =>
    authorizationFile(f.dir, {
      ...OPENING,
      basis: 'peer-letter',
      userAuthorizationQuote: quote,
      sourceMessageRef: `${bob.uuid}#${letter.id}`,
    });
  const send = (quote: string) =>
    runMsg(f.cfgPath, 'alice', [
      'carol',
      'the archive',
      '--communication-authorization',
      claim(quote),
    ]);
  const invented = await send('words that are not in it');
  expect(invented.stderr).toContain('not present verbatim');
  expect(invented.stderr).toContain('A reply to its author needs no quote');
  expect((await send('write to whoever you need')).code).toBe(0);
  expect(loadLedger(f.m).at(-1)?.communicationReceipt?.sourceLetter?.id).toBe(letter.id);
});
