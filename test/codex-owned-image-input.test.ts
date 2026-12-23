import { expect, test } from 'bun:test';
import { readFileSync, realpathSync } from 'node:fs';
import { z } from 'zod';
import { codexImageDir } from '../src/agent/codex/owned/images.ts';
import {
  applyOwnedCodexInput,
  type OwnedCodexInputClient,
  type ownedInputDependencies,
} from '../src/agent/codex/owned/input.ts';
import { OwnedCodexProjection } from '../src/agent/codex/owned/projection.ts';
import { readRuntimeInput, writeRuntimeInput } from '../src/runtime/input.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { attachmentFixture, digest, pin, upload } from './attachments-fixture.test.ts';
import frames from './fixtures/codex-pane/v0.147.0.json';

test('an owned Codex turn names a staged copy of each image, never the shared store', async () => {
  const f = await attachmentFixture();
  const s = f.session;
  const first = await upload(f);
  const second = await upload(f);
  const messageId = crypto.randomUUID();
  await pin(f, messageId, [first, second], async () => true);
  privateRuntimeDirectory(managedRuntimeRoot(f.machine, s));
  await writeRuntimeInput(f.machine, s, {
    messageId,
    nativeId: messageId,
    text: 'compare them',
    phase: 'queued',
    images: [first, second],
  });
  const projection = new OwnedCodexProjection(f.machine, s, process.pid);
  projection.reconcile({ type: 'idle' }, 0);
  const sent: unknown[] = [];
  const thread = () => ({
    id: s.uuid,
    name: s.name,
    source: 'appServer',
    status: { type: 'idle' },
    canAcceptDirectInput: true,
  });
  const rpc: OwnedCodexInputClient = {
    readThread: async () => ({ thread: thread() }),
    resumeThread: async () => ({ thread: thread() }),
    listSkills: async () => ({ data: [] }),
    listCollaborationModes: async () => ({ data: [] }),
    listTurns: async () => ({ data: [] }),
    async startTurn(turnInput) {
      sent.push(turnInput.input);
      return {
        nativeTurnId: 'native-turn',
        deltas: (async function* () {})(),
        interrupt: async () => {},
        respond: async () => {},
      };
    },
  };
  const deps: typeof ownedInputDependencies = {
    sessions: () => [s],
    typing: async () => false,
    gate: async () => true,
    capture: async () => frames.idle,
    hold: async (_name, _id, reason) => {
      throw new Error(`held: ${reason}`);
    },
    clearHold: () => {},
  };
  expect(
    await applyOwnedCodexInput(f.machine, s, rpc, () => projection.snapshot(), deps),
  ).toBe(true);
  expect(readRuntimeInput(f.machine, s)?.phase).toBe('accepted');
  const images = z
    .array(z.looseObject({ type: z.string(), path: z.string().optional() }))
    .parse(sent[0])
    .filter((part) => part.type === 'localImage');
  expect(images.map((part) => part.path)).toEqual([
    `${codexImageDir(s)}/${first.id}.png`,
    `${codexImageDir(s)}/${second.id}.png`,
  ]);
  const state = realpathSync(f.machine.stateDir);
  for (const [index, part] of images.entries()) {
    expect(realpathSync(part.path ?? '').startsWith(`${state}/`)).toBe(false);
    expect(digest(readFileSync(part.path ?? ''))).toBe(
      [first, second][index]?.digest ?? '',
    );
  }
});
