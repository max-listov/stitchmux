import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { observe } from '../src/events/observe.ts';
import { collectRows } from '../src/inventory/rows.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import type { ManagedRuntimeSnapshot } from '../src/runtime/schema.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { validateRuntimeLiveness } from '../src/runtime/statusFile.ts';
import { managedRuntimeView } from '../src/runtime/view.ts';
import { appendSession } from '../src/session/registry.ts';
import type { Session } from '../src/types.ts';
import { makeMachine, shortTempDir } from './helpers.ts';

async function fixture() {
  const stateDir = shortTempDir('stitchmux-transient-expiry-');
  const m = makeMachine({ stateDir, rcPrefix: 'host-a' });
  const registrationGeneration = randomUUID();
  const s: Session = {
    name: 'agent-a',
    agent: 'antigravity',
    runtime: 'native',
    dir: stateDir,
    uuid: randomUUID(),
    flags: [],
    archived: false,
    resumeText: '',
    promptModules: [],
    registrationGeneration,
    nativeSession: { runtime: 'antigravity', id: randomUUID(), version: '1.0.0' },
  };
  await appendSession(m, s);
  const now = Date.now();
  const snapshot: ManagedRuntimeSnapshot = {
    protocol: 1,
    provider: 'antigravity',
    machine: m.rcPrefix,
    session: s.name,
    threadId: s.uuid,
    generation: registrationGeneration,
    registrationGeneration,
    nativeSession: s.nativeSession,
    sequence: 12,
    pid: process.pid,
    providerPid: process.pid,
    version: '0.99.0',
    connected: true,
    state: 'working',
    reason: null,
    observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
    turn: {
      id: 'turn-1',
      status: 'inProgress',
      startedAt: new Date(now - 5_000).toISOString(),
    },
    events: [],
    nativeSequence: 1,
    nativeItems: [],
    pendingRequests: [],
    nativeSelection: null,
  };
  return { stateDir, m, s, now, snapshot };
}

test('transiently expired heartbeat with alive PID does not report blocked or lifecycleError', async () => {
  const { stateDir, m, s, now, snapshot } = await fixture();
  try {
    const writer = new ManagedRuntimeStatusWriter(m, s);
    await writer.write(snapshot);

    // 10s past the 5s lease while both PIDs remain alive (e.g. brief CPU load spike).
    const lagNow = now + NATIVE_RUNTIME_TTL_MS + 10_000;

    const liveness = validateRuntimeLiveness(snapshot, lagNow);
    expect(liveness).toMatchObject({
      status: 'stale',
      reason: 'expired',
      transient: true,
      snapshot: null,
    });

    const view = managedRuntimeView(m, s, lagNow);
    expect(view.read.status).toBe('stale');
    expect(view.read.transient).toBe(true);
    expect(view.state).not.toBe('blocked');
    expect(view.state).toBe('unknown');
    expect(view.lifecycleError).toBeNull();

    // Inventory row and observation pass must not fabricate a terminal lifecycle failure.
    const expiredSnap: ManagedRuntimeSnapshot = {
      ...snapshot,
      observedAt: new Date(now - NATIVE_RUNTIME_TTL_MS - 3_000).toISOString(),
      expiresAt: new Date(now - 3_000).toISOString(),
    };
    await writer.write(expiredSnap);
    const rows = await collectRows(m, {
      only: s.name,
      observation: {
        created: new Map([[s.name, Math.floor((now - 60_000) / 1000)]]),
        agentPanes: new Map(),
        panes: new Map(),
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.running).toBe(true);
    expect(rows[0]?.state).toBe('unknown');
    expect(rows[0]?.lifecycleError).toBeNull();

    const observed = observe(m, s, true, null, now);
    expect(observed.blocked).toBeNull();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('dead process, explicit disconnect, and prolonged hang still fail closed as blocked with lifecycleError', async () => {
  const { stateDir, m, s, now, snapshot } = await fixture();
  try {
    const writer = new ManagedRuntimeStatusWriter(m, s);

    // Negative control 1: dead provider PID -> unavailable/producer-stopped -> blocked + lifecycleError.
    const deadPidSnap: ManagedRuntimeSnapshot = { ...snapshot, providerPid: 2147483647 };
    await writer.write(deadPidSnap);
    const deadView = managedRuntimeView(m, s, now);
    expect(deadView.read.status).toBe('unavailable');
    expect(deadView.read.reason).toBe('producer-stopped');
    expect(deadView.state).toBe('blocked');
    const deadRows = await collectRows(m, {
      only: s.name,
      observation: {
        created: new Map([[s.name, Math.floor((now - 60_000) / 1000)]]),
        agentPanes: new Map(),
        panes: new Map(),
      },
    });
    expect(deadRows[0]?.state).toBe('blocked');
    expect(deadRows[0]?.lifecycleError).toBe(
      'native status unavailable: producer-stopped',
    );
    expect(observe(m, s, true, null, now).blocked).toBe(
      'native status unavailable: producer-stopped',
    );

    // Negative control 2: explicit disconnect -> blocked + lifecycleError.
    const disconnectedSnap: ManagedRuntimeSnapshot = {
      ...snapshot,
      connected: false,
      reason: 'disconnected',
    };
    await writer.write(disconnectedSnap);
    expect(managedRuntimeView(m, s, now).state).toBe('blocked');
    expect(observe(m, s, true, null, now).blocked).toBe(
      'native status unavailable: disconnected',
    );

    // Negative control 3: prolonged hang past grace window (e.g. SIGSTOPped/deadlocked > 60s).
    const hungSnap: ManagedRuntimeSnapshot = {
      ...snapshot,
      observedAt: new Date(now - 65_000).toISOString(),
      expiresAt: new Date(now - 60_000).toISOString(),
    };
    await writer.write(hungSnap);
    const hungView = managedRuntimeView(m, s, now);
    expect(hungView.read.status).toBe('stale');
    expect(hungView.read.reason).toBe('expired');
    expect(hungView.read.transient).toBeUndefined();
    expect(hungView.state).toBe('blocked');
    expect(hungView.lifecycleError).toBe('native status unavailable: expired');
    const hungRows = await collectRows(m, {
      only: s.name,
      observation: {
        created: new Map([[s.name, Math.floor((now - 120_000) / 1000)]]),
        agentPanes: new Map(),
        panes: new Map(),
      },
    });
    expect(hungRows[0]?.state).toBe('blocked');
    expect(hungRows[0]?.lifecycleError).toBe('native status unavailable: expired');
    expect(observe(m, s, true, null, now).blocked).toBe(
      'native status unavailable: expired',
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
