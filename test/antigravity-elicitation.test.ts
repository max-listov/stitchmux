import { expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import {
  nativeResponseFingerprint,
  readNativeReceipt,
  writeNativeCommand,
} from '../src/runtime/response.ts';
import type { ManagedRuntimeSnapshot } from '../src/runtime/schema.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import type { Session } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

async function waitForSnapshot(
  read: () => ManagedRuntimeSnapshot | null,
  check: (snapshot: ManagedRuntimeSnapshot) => boolean,
): Promise<ManagedRuntimeSnapshot> {
  for (let i = 0; i < 200; i++) {
    const snapshot = read();
    if (snapshot !== null && check(snapshot)) return snapshot;
    await Bun.sleep(25);
  }
  throw new Error(`snapshot never matched: ${JSON.stringify(read())}`);
}

async function turnAnswer(
  f: ReturnType<typeof antigravityFixture>,
  owner: AntigravityOwner,
  session: Session,
  turnId: string,
): Promise<unknown> {
  const done = await waitForSnapshot(
    () => readManagedRuntimeStatus(f.m, session).snapshot,
    (s) => s.turn?.id === turnId && s.turn.status === 'completed' && s.state === 'idle',
  );
  await owner.tick();
  const text = done.nativeItems.findLast((item) => item.kind === 'assistant')?.text ?? '';
  expect(text.startsWith('answers=')).toBe(true);
  return JSON.parse(text.slice('answers='.length));
}

test('an ask_question form is shown to the operator and answered with its typed content', async () => {
  const f = antigravityFixture();
  const owner = new AntigravityOwner(f.m, f.session, async () => {});
  try {
    await owner.open();
    const session = owner.identity;
    const capabilities = readFileSync(join(f.dir, 'acp-client-capabilities.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(capabilities.at(-1)?.elicitation).toEqual({ form: {} });

    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, session, {
      messageId: turnId,
      nativeId: turnId,
      text: 'NEED_QUESTION',
      phase: 'queued',
    });
    await owner.tick();
    const waiting = await waitForSnapshot(
      () => readManagedRuntimeStatus(f.m, session).snapshot,
      (s) => s.state === 'waiting-input' && s.pendingRequests.length === 1,
    );
    const request = waiting.pendingRequests[0];
    if (!request) throw new Error('no pending request');
    expect(request).toMatchObject({ kind: 'input', reason: 'Deployment questions' });
    expect(request.questions.map((q) => [q.id, q.multiple, q.isOther])).toEqual([
      ['q1', false, true],
      ['q2', false, true],
      ['q3', false, false],
    ]);
    expect(request.questions[0]?.options?.map((o) => o.value)).toEqual([
      'staging',
      'prod',
    ]);

    // A free answer to the choice goes to its folded `_other` field; the rest keep their types.
    const answers = { q1: ['eu-west canary'], q2: ['3'], q3: ['Yes'] };
    const generation = waiting.generation;
    await writeNativeCommand(f.m, session.name, {
      operationId: crypto.randomUUID(),
      generation,
      requestId: request.requestId,
      fingerprint: nativeResponseFingerprint({
        generation,
        requestId: request.requestId,
        kind: 'input',
        decision: null,
        answers,
      }),
      kind: 'input',
      decision: null,
      answers,
    });
    await owner.tick();
    expect(readNativeReceipt(f.m, session.name)?.outcome).toBe('submitted');
    expect(await turnAnswer(f, owner, session, turnId)).toEqual([
      { action: 'accept', content: { q1_other: 'eu-west canary', q2: 3, q3: true } },
    ]);
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a form that cannot be shown is declined instead of stranding the turn', async () => {
  const f = antigravityFixture();
  const owner = new AntigravityOwner(f.m, f.session, async () => {});
  try {
    await owner.open();
    const session = owner.identity;
    const turnId = crypto.randomUUID();
    await writeRuntimeInput(f.m, session, {
      messageId: turnId,
      nativeId: turnId,
      text: 'NEED_ODD_QUESTION',
      phase: 'queued',
    });
    await owner.tick();
    expect(await turnAnswer(f, owner, session, turnId)).toEqual([{ action: 'decline' }]);
    expect(readManagedRuntimeStatus(f.m, session).snapshot?.pendingRequests).toEqual([]);
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
