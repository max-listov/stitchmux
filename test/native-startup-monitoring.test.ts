import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownedCodexStatusPath } from '../src/agent/codex/owned/paths.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { type Observed, observe, observeOnce, UNSEEN } from '../src/events/observe.ts';
import { collectRows } from '../src/inventory/rows.ts';
import { projectMonitoringRow } from '../src/monitoring/project.ts';
import {
  MonitoringSnapshotSchema,
  STATUS_MAX_AGE_MS,
  STATUS_MAX_BYTES,
  STATUS_MAX_ITEMS,
} from '../src/monitoring/schema.ts';
import { NATIVE_RUNTIME_STARTUP_GRACE_MS } from '../src/runtime/projectionSchema.ts';
import {
  type ManagedRuntimeRead,
  ManagedRuntimeSnapshotSchema,
} from '../src/runtime/schema.ts';
import { managedRuntimeRoot, readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { isNativeRuntimeStarting } from '../src/runtime/view.ts';
import {
  listDirectSupervisors,
  startDirectSupervisor,
  stopDirectSupervisor,
} from '../src/session/directHost.ts';
import { appendSession } from '../src/session/registry.ts';
import type { Session } from '../src/types.ts';
import { makeMachine } from './helpers.ts';

function nativeClaudeSession(dir: string, name = 'native-boot'): Session {
  return {
    name,
    agent: 'claude',
    runtime: 'native',
    dir,
    uuid: crypto.randomUUID(),
    registrationGeneration: crypto.randomUUID(),
    flags: [],
    resumeText: '',
    promptModules: [],
    archived: false,
    nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: '1' },
  };
}

function ownedCodexSession(dir: string, name = 'codex-boot'): Session {
  return {
    name,
    agent: 'codex',
    runtime: 'app-server',
    dir,
    uuid: crypto.randomUUID(),
    registrationGeneration: crypto.randomUUID(),
    flags: [],
    resumeText: '',
    promptModules: [],
    archived: false,
  };
}

function writeStaleNativeStatus(
  m: ReturnType<typeof makeMachine>,
  s: Session,
  deadPid: number,
  observedIso: string,
): string {
  const root = managedRuntimeRoot(m, s);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, 'status.json');
  const snapshot = ManagedRuntimeSnapshotSchema.parse({
    protocol: 1,
    provider: s.agent,
    machine: m.rcPrefix,
    session: s.name,
    threadId: s.uuid,
    generation: crypto.randomUUID(),
    sequence: 1,
    version: '0.102.1',
    registrationGeneration: s.registrationGeneration,
    nativeSession: s.nativeSession,
    pid: deadPid,
    providerPid: deadPid,
    connected: true,
    state: 'idle',
    reason: null,
    observedAt: observedIso,
    expiresAt: new Date(Date.parse(observedIso) + 5_000).toISOString(),
    turn: null,
    events: [],
    nativeItems: [],
    pendingRequests: [],
  });
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

test('live DirectSessionHost start over stale producer-stopped status.json reports starting inside startup window and unknown after expiry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-native-boot-'));
  const workDir = join(root, 'work');
  const stateDir = join(root, 'state');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const m = makeMachine({ stateDir, rcPrefix: 'host-a', tmuxBin: undefined });
  const session = nativeClaudeSession(workDir);
  await appendSession(m, session);

  // Spawn and await a short-lived process so we hold a guaranteed-dead PID for the stale snapshot.
  const deadProc = Bun.spawn(['/bin/sh', '-c', 'exit 0']);
  const deadPid = deadProc.pid;
  await deadProc.exited;
  writeStaleNativeStatus(
    m,
    session,
    deadPid,
    new Date(Date.now() - 60_000).toISOString(),
  );

  try {
    // Launch a real DirectSessionHost supervisor process (simulating `_run` still booting).
    const started = await startDirectSupervisor(m, {
      name: session.name,
      dir: workDir,
      sessionId: session.uuid,
      cmd: ['/bin/sleep', '60'],
    });
    const inv = await listDirectSupervisors(m);
    const startedAtSec = inv.startedAt.get(session.name);
    expect(startedAtSec).toBe(started.startedAt);
    if (startedAtSec === undefined)
      throw new Error('expected live DirectSessionHost startedAt');

    // Confirm underlying status reader genuinely reports producer-stopped from the dead prior PID.
    const rawRead = readManagedRuntimeStatus(m, session, startedAtSec * 1000 + 2_000);
    expect(rawRead.status).toBe('unavailable');
    expect(rawRead.reason).toBe('producer-stopped');

    // Inside startup window (+2s): monitoring reports `starting`, never `unknown`, and observe does not block.
    const bootingNow = startedAtSec * 1000 + 2_000;
    const bootingRow = projectMonitoringRow(
      m,
      session,
      startedAtSec,
      null,
      UNSEEN,
      bootingNow,
    );
    expect(bootingRow.running).toBe(true);
    expect(bootingRow.state).toBe('starting');
    expect(
      observe(m, session, true, null, bootingNow, null, startedAtSec).blocked,
    ).toBeNull();

    // End-to-end wiring: `observeOnce` threads `startedAt` from live DirectSessionHost into
    // `observeWithInputs` (no false `blocked` event) and into the sample callback (`state: 'starting'`).
    const previous = new Map<string, Observed>();
    const observedRowStates: string[] = [];
    await observeOnce(
      m,
      previous,
      bootingNow,
      (cfg, s, sStartedAt, pane, seen, inputs) => {
        if (s.name !== session.name) return;
        observedRowStates.push(
          projectMonitoringRow(
            cfg,
            s,
            sStartedAt,
            pane,
            seen,
            bootingNow,
            null,
            null,
            inputs,
          ).state,
        );
      },
    );
    expect(previous.get(session.name)?.running).toBe(true);
    expect(previous.get(session.name)?.blocked).toBeNull();
    expect(observedRowStates).toEqual(['starting']);

    // End-to-end wiring: `collectRows` (`stitchmux list`) threads `startedAt` into
    // `managedRuntimeView` so a booting session does not appear as `blocked` with a lifecycleError.
    const [listedRow] = await collectRows(m, { only: session.name });
    expect(listedRow).toBeDefined();
    expect(listedRow?.running).toBe(true);
    expect(listedRow?.state).toBe('unknown');
    expect(listedRow?.lifecycleError).toBeNull();

    // Small negative clock jitter (observeOnce sampled `now` up to 1s before `startedAt`): still `starting`.
    const jitterRow = projectMonitoringRow(
      m,
      session,
      startedAtSec,
      null,
      UNSEEN,
      startedAtSec * 1000 - 1_000,
    );
    expect(jitterRow.state).toBe('starting');

    // Gross future skew (>2s ahead): fail closed to `unknown`.
    const skewedRow = projectMonitoringRow(
      m,
      session,
      startedAtSec,
      null,
      UNSEEN,
      startedAtSec * 1000 - 5_000,
    );
    expect(skewedRow.state).toBe('unknown');

    // ControlPublisher cleanly publishes snapshots containing a `starting` MonitoringRow.
    const publisher = new ControlPublisher(m);
    const snap = MonitoringSnapshotSchema.parse({
      protocol: 1,
      version: '0.102.1',
      generation: crypto.randomUUID(),
      sequence: 1,
      pid: process.pid,
      rcPrefix: m.rcPrefix,
      scope: 'managed',
      observedAt: new Date(bootingNow).toISOString(),
      generatedAt: new Date(bootingNow).toISOString(),
      refreshDurationMs: 1,
      maxAgeMs: STATUS_MAX_AGE_MS,
      limits: { items: STATUS_MAX_ITEMS, bytes: STATUS_MAX_BYTES },
      omitted: 0,
      idleSleep: { ...m.idleSleep },
      sessions: [bootingRow],
    });
    publisher.publish(m, snap);
    expect(publisher.read(bootingNow).sessions[0]?.availability).toBe('unavailable');
    publisher.close();

    // After startup window expires: stale producer-stopped status.json reverts to `unknown` + blocked observe.
    const expiredNow = startedAtSec * 1000 + NATIVE_RUNTIME_STARTUP_GRACE_MS + 1_000;
    const expiredRow = projectMonitoringRow(
      m,
      session,
      startedAtSec,
      null,
      UNSEEN,
      expiredNow,
    );
    expect(expiredRow.running).toBe(true);
    expect(expiredRow.state).toBe('unknown');
    expect(
      observe(m, session, true, null, expiredNow, null, startedAtSec).blocked,
    ).toContain('producer-stopped');
  } finally {
    await stopDirectSupervisor(m, session.name);
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing status.json reports starting within window while corrupt (invalid) status.json reports unknown immediately for native and owned Codex', () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-native-corrupt-'));
  const workDir = join(root, 'work');
  const stateDir = join(root, 'state');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const m = makeMachine({ stateDir, rcPrefix: 'host-a', tmuxBin: undefined });
  const claude = nativeClaudeSession(workDir, 'claude-boot');
  const codex = ownedCodexSession(workDir, 'codex-boot');

  try {
    const startedAtSec = Math.floor(Date.now() / 1000);
    const inWindowNow = startedAtSec * 1000 + 2_000;
    const afterWindowNow = startedAtSec * 1000 + NATIVE_RUNTIME_STARTUP_GRACE_MS + 1_000;

    // 1. Missing status.json → reason 'missing', state 'starting' inside window, 'unknown' after.
    expect(readManagedRuntimeStatus(m, claude, inWindowNow).reason).toBe('missing');
    expect(readManagedRuntimeStatus(m, codex, inWindowNow).reason).toBe('missing');
    expect(
      projectMonitoringRow(m, claude, startedAtSec, null, UNSEEN, inWindowNow).state,
    ).toBe('starting');
    expect(
      projectMonitoringRow(m, codex, startedAtSec, null, UNSEEN, inWindowNow).state,
    ).toBe('starting');
    expect(
      projectMonitoringRow(m, claude, startedAtSec, null, UNSEEN, afterWindowNow).state,
    ).toBe('unknown');
    expect(
      projectMonitoringRow(m, codex, startedAtSec, null, UNSEEN, afterWindowNow).state,
    ).toBe('unknown');

    // 2. Corrupt status.json → reason 'invalid', state 'unknown' immediately even inside startup window.
    const claudeFile = join(managedRuntimeRoot(m, claude), 'status.json');
    mkdirSync(managedRuntimeRoot(m, claude), { recursive: true, mode: 0o700 });
    writeFileSync(claudeFile, '{corrupt-json', { mode: 0o600 });
    chmodSync(claudeFile, 0o600);

    const codexFile = ownedCodexStatusPath(m, codex.name);
    mkdirSync(join(codexFile, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(codexFile, '{corrupt-json', { mode: 0o600 });
    chmodSync(codexFile, 0o600);

    expect(readManagedRuntimeStatus(m, claude, inWindowNow).reason).toBe('invalid');
    expect(readManagedRuntimeStatus(m, codex, inWindowNow).reason).toBe('invalid');
    expect(
      projectMonitoringRow(m, claude, startedAtSec, null, UNSEEN, inWindowNow).state,
    ).toBe('unknown');
    expect(
      projectMonitoringRow(m, codex, startedAtSec, null, UNSEEN, inWindowNow).state,
    ).toBe('unknown');

    // 3. Direct branch checks on isNativeRuntimeStarting: live+unknown & bootable unavailable
    // reasons return true inside the window and false after, while hard errors always return false.
    const liveUnknownRead: ManagedRuntimeRead = {
      protocol: 1,
      status: 'live',
      reason: null,
      snapshot: ManagedRuntimeSnapshotSchema.parse({
        protocol: 1,
        provider: 'claude',
        machine: m.rcPrefix,
        session: claude.name,
        threadId: claude.uuid,
        generation: crypto.randomUUID(),
        sequence: 1,
        version: '0.102.1',
        pid: process.pid,
        providerPid: process.pid,
        connected: true,
        state: 'unknown',
        reason: 'starting',
        observedAt: new Date(inWindowNow).toISOString(),
        expiresAt: new Date(inWindowNow + 5_000).toISOString(),
        turn: null,
        events: [],
        nativeItems: [],
        pendingRequests: [],
      }),
    };
    expect(isNativeRuntimeStarting(liveUnknownRead, startedAtSec, inWindowNow)).toBe(
      true,
    );
    expect(isNativeRuntimeStarting(liveUnknownRead, startedAtSec, afterWindowNow)).toBe(
      false,
    );
    for (const reason of ['starting', 'disconnected', 'identity-mismatch']) {
      expect(
        isNativeRuntimeStarting(
          { protocol: 1, status: 'unavailable', reason, snapshot: null },
          startedAtSec,
          inWindowNow,
        ),
      ).toBe(true);
    }
    for (const reason of [
      'invalid',
      'unauthorized',
      'oversized',
      'clock-skew',
      'unavailable',
    ]) {
      expect(
        isNativeRuntimeStarting(
          { protocol: 1, status: 'unavailable', reason, snapshot: null },
          startedAtSec,
          inWindowNow,
        ),
      ).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
