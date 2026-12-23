import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_GENERATION } from '../src/chat/messageSchema.ts';
import { TranscriptLetterSchema } from '../src/chat/transcriptLetterSchema.ts';
import {
  type LetterCall,
  letterReader,
  MSG_SWITCHES,
  storedCall,
} from '../src/chat/transcriptLetters.ts';
import { COMMANDS } from '../src/commands/help.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import { appendOutbound } from '../src/fleet/outbox.ts';
import type { ChatMessage, ManagedPeer, TranscriptMessage } from '../src/types.ts';
import { standIn } from './helpers/present.ts';

const SENT_AT = '2026-08-05T10:00:05.000Z';

const machine = () =>
  MachineConfigSchema.parse({
    claudeBin: '/bin/claude',
    tmuxBin: '/bin/tmux',
    projectsDir: '/p',
    rcPrefix: 'host-a',
    stateDir: mkdtempSync(join(tmpdir(), 'stitchmux-letters-')),
    bootLabel: 'b',
  });
const peer = (host: string, session: string): ManagedPeer => ({
  kind: 'managed',
  source: 'stitchmux',
  machine: host,
  agent: 'claude',
  session,
  threadId: randomUUID(),
});
const letter = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  v: CHAT_GENERATION,
  id: randomUUID(),
  ts: SENT_AT,
  from: peer('host-a', 'agent-a'),
  to: peer('host-b', 'agent-b'),
  body: 'the whole text',
  task: 'build',
  defer: false,
  onBehalfOf: null,
  notBefore: null,
  ...over,
});
const call = (command: string, over: Partial<TranscriptMessage> = {}): LetterCall =>
  storedCall(
    standIn<TranscriptMessage>({
      id: 'm1',
      seq: 1,
      kind: 'tool_call',
      role: 'assistant',
      toolName: 'Bash',
      input: JSON.stringify({ command }),
      text: command,
      createdAt: '2026-08-05T10:00:00.000Z',
      doneAt: '2026-08-05T10:00:06.000Z',
      done: true,
      status: null,
      resultText: null,
      ...over,
    }),
  );

test('a sent letter is read from the record, whatever its command shows of it', () => {
  const m = machine();
  const sent = letter();
  appendOutbound(m, { kind: 'msg', envelope: sent, result: { ok: true, detail: '' } });
  // The text came from a file: the command does not have it, the record does.
  const [read, ...rest] = letterReader(
    m,
    'agent-a',
  )(call('stitchmux msg host-b:agent-b "$(cat letter.txt)" --task build --json'));
  expect(rest).toEqual([]);
  expect(TranscriptLetterSchema.parse(read)).toEqual({
    state: 'accepted',
    id: sent.id,
    to: 'host-b:agent-b',
    peer: {
      agent: 'claude',
      machine: 'host-b',
      session: 'agent-b',
      address: 'host-b:agent-b',
      threadId: sent.to.kind === 'managed' ? sent.to.threadId : null,
    },
    task: 'build',
    text: 'the whole text',
  });
});

test('the letters of a call are its own: not another session’s, another time’s or another recipient’s', () => {
  const m = machine();
  for (const other of [
    letter({ from: peer('host-a', 'agent-c') }),
    letter({ ts: '2026-08-05T09:00:00.000Z' }),
    letter({ to: peer('host-b', 'agent-d') }),
  ])
    appendOutbound(m, { kind: 'msg', envelope: other, result: { ok: true, detail: '' } });
  expect(letterReader(m, 'agent-a')(call('stitchmux msg host-b:agent-b hello'))).toEqual(
    [],
  );
});

test('one call that sent two letters has both, in the order they were sent', () => {
  const m = machine();
  const second = letter({
    to: peer('host-b', 'agent-d'),
    ts: '2026-08-05T10:00:06.000Z',
  });
  const first = letter();
  for (const envelope of [second, first])
    appendOutbound(m, { kind: 'msg', envelope, result: { ok: true, detail: '' } });
  const read = letterReader(
    m,
    'agent-a',
  )(call('stitchmux msg host-b:agent-b one && stitchmux msg host-b:agent-d two'));
  expect(read.map(({ id }) => id)).toEqual([first.id, second.id]);
});

test('before it is recorded a letter is what its command says, as far as the command says it', () => {
  const read = letterReader(machine(), 'agent-a');
  const running = {
    done: false,
    doneAt: null,
    status: null,
  };
  expect(
    read(
      call(
        `stitchmux msg host-b:agent-b 'it''s "green"' --task build --after 60; ls`,
        running,
      ),
    ),
  ).toEqual([
    {
      state: 'sending',
      id: null,
      to: 'host-b:agent-b',
      peer: {
        agent: null,
        machine: 'host-b',
        session: 'agent-b',
        address: 'host-b:agent-b',
        threadId: null,
      },
      task: 'build',
      text: 'its "green"',
    },
  ]);
  const hidden = read(call('stitchmux msg "$to" "$(cat text.txt)"', running));
  expect(hidden).toMatchObject([{ to: '…', peer: null, text: null }]);
  const failed = read(call('stitchmux msg host-b:agent-b hello', { status: 'error' }));
  expect(failed).toMatchObject([{ state: 'failed', text: 'hello' }]);
});

test('reading mail is not sending it', () => {
  const read = letterReader(machine(), 'agent-a');
  for (const command of [
    'stitchmux msg pending build',
    'stitchmux msg sent --json',
    'stitchmux msg cancel build',
    'stitchmux msg --schema',
    'stitchmux list',
  ])
    expect(read(call(command, { done: false, doneAt: null }))).toEqual([]);
});

test('the options without a value are those the command declares', () => {
  const declared = COMMANDS.find(({ verb }) => verb === 'msg')?.flags ?? [];
  expect(
    declared
      .filter(({ kind }) => kind === 'boolean')
      .map(({ name }) => name)
      .sort(),
  ).toEqual([...MSG_SWITCHES].sort());
});
