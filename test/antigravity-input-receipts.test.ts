import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityInputReceipts } from '../src/agent/antigravity/inputReceipts.ts';
import { readRuntimeInput, writeRuntimeInput } from '../src/runtime/input.ts';
import { makeMachine, makeSession } from './helpers.ts';

test('an early ACP result survives a late acknowledgement and cannot settle the next input', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smx-receipts-'));
  try {
    const m = makeMachine({ stateDir });
    const s = makeSession({ agent: 'antigravity' });
    const receipts = new AntigravityInputReceipts(m, s);
    const dispatch = async () => {
      const id = crypto.randomUUID();
      await writeRuntimeInput(m, s, {
        messageId: id,
        nativeId: id,
        phase: 'dispatching',
        text: 'test',
      });
      return id;
    };

    const first = await dispatch();
    await Promise.all([receipts.record(first, 'failed'), receipts.record(first)]);
    await receipts.record(first, 'uncertain');
    expect(readRuntimeInput(m, s)).toMatchObject({
      messageId: first,
      phase: 'accepted',
      turnId: first,
      terminal: 'failed',
    });

    const next = await dispatch();
    await receipts.record(first, 'completed');
    expect(readRuntimeInput(m, s)).toMatchObject({
      messageId: next,
      phase: 'dispatching',
    });
    await Promise.all([receipts.record(next), receipts.record(next, 'completed')]);
    expect(readRuntimeInput(m, s)).toMatchObject({
      messageId: next,
      phase: 'accepted',
      turnId: next,
      terminal: 'completed',
    });

    const uncertain = await dispatch();
    await receipts.record(uncertain, 'uncertain');
    await receipts.record(uncertain);
    expect(readRuntimeInput(m, s)).toMatchObject({
      messageId: uncertain,
      phase: 'uncertain',
    });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
