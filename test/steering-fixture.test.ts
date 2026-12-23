import { expect } from 'bun:test';
import { OwnedCodexProjection } from '../src/agent/codex/owned/projection.ts';
import type { ManagedRuntimeRead } from '../src/runtime/schema.ts';
import { SteeringInputSchema } from '../src/steering/schema.ts';
import {
  readNativeSteering,
  type SteeringCodexClient,
  type SteeringDependencies,
  steerNativeTurn,
} from '../src/steering/service.ts';
import { readSteeringJournal } from '../src/steering/store.ts';
import { attachmentFixture } from './attachments-fixture.test.ts';
import frames from './fixtures/codex-pane/v0.147.0.json';

export async function steeringFixture() {
  const f = await attachmentFixture();
  // Interactive tmux-hosted Codex fixture: tmuxBin must exist on disk so `hasTmuxHost(f.machine)`
  // is true while `deps.typing`/`deps.gate`/`deps.capture` are mocked below.
  f.machine.tmuxBin = '/bin/sh';
  const projection = new OwnedCodexProjection(f.machine, f.session, process.pid);
  const expectedTurnId = crypto.randomUUID();
  projection.event({
    method: 'turn/started',
    params: {
      threadId: f.session.uuid,
      turn: { id: expectedTurnId, status: 'inProgress' },
    },
  });
  let state: ManagedRuntimeRead = {
    protocol: 1,
    status: 'live',
    reason: null,
    snapshot: projection.snapshot(),
  };
  const input = SteeringInputSchema.parse({
    target: f.target,
    registrationGeneration: f.session.registrationGeneration,
    generation: projection.snapshot().generation,
    expectedTurnId,
    operationId: crypto.randomUUID(),
    body: 'Focus on the first test.',
  });
  const calls: string[] = [];
  const submissions: unknown[] = [];
  type Turns = Awaited<ReturnType<SteeringCodexClient['listTurns']>>;
  let nativeStatus: Awaited<
    ReturnType<SteeringCodexClient['readThread']>
  >['thread']['status'] = { type: 'active', activeFlags: [] };
  let pane = frames.working;
  let recentlyTyped = false;
  let receipts: Turns['data'] = [];
  let onListTurns: ((params: unknown) => Promise<Turns>) | null = null;
  let onSteer: (params: unknown) => Promise<{ readonly turnId: string }> = async () => ({
    turnId: input.expectedTurnId,
  });
  const rpc: SteeringCodexClient = {
    async close() {
      calls.push('close');
    },
    async readThread() {
      calls.push('thread/read');
      return { thread: { id: f.session.uuid, status: nativeStatus } };
    },
    async listTurns(params) {
      calls.push('thread/turns/list');
      if (onListTurns) return await onListTurns(params);
      return { data: receipts };
    },
    async steerTurn(params) {
      calls.push('turn/steer');
      expect(readSteeringJournal(f.machine, f.session).operations.at(-1)?.phase).toBe(
        'intent',
      );
      submissions.push(params);
      return onSteer(params);
    },
  };
  const deps: SteeringDependencies = {
    connect: async () => {
      calls.push('connect');
      return rpc;
    },
    readStatus: () => state,
    typing: async () => recentlyTyped,
    gate: async (_m, _s, enabled) => {
      calls.push(enabled ? 'ungate' : 'gate');
      return true;
    },
    capture: async () => pane,
    images: async () => undefined,
  };
  const selector = {
    target: input.target,
    registrationGeneration: input.registrationGeneration,
    operationId: input.operationId,
  };
  return {
    ...f,
    input,
    deps,
    calls,
    submissions,
    projection,
    selector,
    setState(value: ManagedRuntimeRead) {
      state = value;
    },
    setPane(value: string) {
      pane = value;
    },
    setStatus(value: typeof nativeStatus) {
      nativeStatus = value;
    },
    setTyping(value: boolean) {
      recentlyTyped = value;
    },
    setSteer(value: (params: unknown) => Promise<{ readonly turnId: string }>) {
      onSteer = value;
    },
    receipts(value: typeof receipts) {
      receipts = value;
    },
    setListTurns(value: ((params: unknown) => Promise<Turns>) | null) {
      onListTurns = value;
    },
    run: () => steerNativeTurn(f.machine, f.principal, input, f.signal, deps),
    read: () => readNativeSteering(f.machine, f.principal, selector, f.signal, deps),
  };
}
