import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { managedPeer } from '../src/chat/identity.ts';
import { createControlOperations } from '../src/control/operations.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import type { ManagedRuntimeSnapshot } from '../src/runtime/schema.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { publishLiveSnapshot } from './helpers/antigravityAdoptApiFixture.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

function snapshot(m: MachineConfig, s: Session, turn: ManagedRuntimeSnapshot['turn']) {
  const now = Date.now();
  const generation = s.registrationGeneration ?? randomUUID();
  return {
    protocol: 1,
    provider: 'opencode',
    machine: m.rcPrefix,
    session: s.name,
    threadId: s.uuid,
    generation,
    registrationGeneration: generation,
    ...(s.nativeSession === undefined ? {} : { nativeSession: s.nativeSession }),
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: '2.4.5',
    connected: true,
    state: turn?.status === 'inProgress' ? 'working' : 'idle',
    reason: null,
    observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
    turn,
    events: [],
    nativeSequence: 1,
    nativeItems: [],
    pendingRequests: [],
    nativeSelection: null,
  } satisfies ManagedRuntimeSnapshot;
}

test('session.get answers the turn the status file holds now, not the last observation pass', async () => {
  const root = shortTempDir('stitchmux-row-fresh-');
  try {
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeSession({
      name: 'agent-a',
      dir: root,
      agent: 'opencode',
      runtime: 'native',
      uuid: randomUUID(),
      registrationGeneration: randomUUID(),
      nativeSession: { runtime: 'opencode', id: 'ses_a', version: '2.4.5' },
    });
    await appendSession(m, s);
    const writer = new ManagedRuntimeStatusWriter(m, s);
    const startedAt = new Date().toISOString();
    await writer.write(snapshot(m, s, { id: 'msg_u', status: 'inProgress', startedAt }));
    const publisher = new ControlPublisher(m);
    const { operations } = createControlOperations(
      m,
      publisher,
      new ExternalStatusPublisher(m.rcPrefix),
    );
    // The observation pass sees the turn running.
    publishLiveSnapshot(m, publisher, [s]);
    const target = managedPeer(m.rcPrefix, s);
    expect(operations.get({ target }).turn?.status).toBe('inProgress');

    // The turn ends; the status file says so before the next pass.
    const error = {
      code: 'runtime_error' as const,
      message: 'provider.transport: ECONNREFUSED',
    };
    await writer.write(
      snapshot(m, s, { id: 'msg_u', status: 'failed', startedAt, error }),
    );
    const row = operations.get({ target });
    expect(row.turn).toMatchObject({ status: 'failed', error });
    expect(row.state).toBe('idle');
    // The shared snapshot — and so every watcher — carries the fresh row too.
    expect(
      publisher.read().sessions.find((r) => r.identity.session === s.name)?.turn?.status,
    ).toBe('failed');
    publisher.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
