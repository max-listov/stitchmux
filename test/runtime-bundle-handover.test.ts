import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeStamp, type RuntimeBundleInfo } from '../src/agent/launch/launchStamp.ts';
import { appendAck, loadAckedIds } from '../src/chat/ackLog.ts';
import { loadCursors, saveRecipientCursor } from '../src/chat/cursors.ts';
import { deliverPending } from '../src/chat/deliver.ts';
import { managedPeer, managedPeerKey } from '../src/chat/identity.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { readRuntimeInput, writeRuntimeInput } from '../src/runtime/input.ts';
import {
  NATIVE_RUNTIME_TTL_MS,
  type NativeSnapshot,
} from '../src/runtime/projectionSchema.ts';
import { writeSelection } from '../src/runtime/selection.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { RuntimeBundleHandoverCoordinator } from '../src/session/bundleHandover.ts';
import {
  startDirectSupervisor,
  stopDirectSupervisor,
} from '../src/session/directHost.ts';
import {
  isSafeForRuntimeBundleHandover,
  readHandoverAttempt,
} from '../src/session/handoverEligibility.ts';
import {
  ANTIGRAVITY_MODEL_CATALOG_HOST,
  ANTIGRAVITY_MODEL_CATALOG_PORT,
  probeProviderHandoverReadiness,
  probeTcpEndpoint,
  resolveAntigravityProbeEndpoint,
} from '../src/session/handoverReadiness.ts';
import { appendSession } from '../src/session/registry.ts';
import { readChatHold, writeLaunchStamp } from '../src/session/status.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { createBackendTestScope } from './helpers/nativeClientBackendFixture.ts';
import { makeChatMessage, makeMachine, makePeer, makeSession } from './helpers.ts';

const { mkRoot } = createBackendTestScope();

const ALWAYS_READY = async () => true;
const newReadyCoordinator = () =>
  new RuntimeBundleHandoverCoordinator({ probeProviderReady: ALWAYS_READY });

const OLD_BUNDLE: RuntimeBundleInfo = {
  digest: '1111111111111111',
  mtimeMs: 1_700_000_000_000,
};
const NEW_BUNDLE: RuntimeBundleInfo = {
  digest: '2222222222222222',
  mtimeMs: 1_700_000_100_000,
};
const NEXT_BUNDLE: RuntimeBundleInfo = {
  digest: '3333333333333333',
  mtimeMs: 1_700_000_200_000,
};
const CLI = '/usr/local/bin/stitchmux';

async function setupEnv(prefix: string) {
  const root = mkRoot(prefix);
  const dir = join(root, 'proj');
  const agyDataDir = join(root, 'agy-data');
  const fakeAgy = join(root, 'agy');
  mkdirSync(dir, { recursive: true });
  writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n');
  chmodSync(fakeAgy, 0o755);
  const m = makeMachine({
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
    chatEnabled: true,
    antigravityBin: fakeAgy,
    antigravityDataDir: agyDataDir,
  });
  return { root, dir, agyDataDir, m };
}

function nativeSession(dir: string, name: string, convId: string): Session {
  return makeSession({
    name,
    uuid: crypto.randomUUID(),
    dir,
    agent: 'antigravity',
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'antigravity', id: convId, version: '1.5.27' },
  });
}

async function writeLiveSnapshot(
  m: MachineConfig,
  s: Session,
  now: number,
  overrides: Partial<NativeSnapshot> = {},
): Promise<void> {
  const writer = new ManagedRuntimeStatusWriter(m, s);
  const base: NativeSnapshot = {
    protocol: 1,
    provider: 'antigravity',
    machine: m.rcPrefix,
    session: s.name,
    threadId: s.uuid,
    generation: s.registrationGeneration ?? crypto.randomUUID(),
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: '1.5.27',
    connected: true,
    state: 'idle',
    reason: null,
    observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
    turn: {
      id: 'turn-1',
      status: 'completed',
      startedAt: new Date(now - 10_000).toISOString(),
    },
    events: [],
    nativeSequence: 0,
    nativeItems: [],
    pendingRequests: [],
    nativeSelection: null,
    subagents: [],
    backgroundTasks: [],
    scheduledWaits: [],
    ...overrides,
  };
  await writer.write({
    ...base,
    registrationGeneration: s.registrationGeneration ?? crypto.randomUUID(),
    nativeSession: s.nativeSession ?? {
      runtime: 'antigravity',
      id: crypto.randomUUID(),
      version: '1.5.27',
    },
  });
}

async function seedNativeSelection(m: MachineConfig, s: Session): Promise<void> {
  await writeSelection(
    m,
    s,
    {
      revision: 1,
      options: {
        runtime: 'antigravity',
        model: { provider: 'antigravity', model: 'gemini-4-neon' },
        effort: 'high',
      },
    },
    crypto.randomUUID(),
    '0'.repeat(64),
  );
}

describe('runtime-bundle clean-idle automatic handover', () => {
  test('positive control: hands over clean-idle native session after quiet window, clears stale, and preserves resumedId', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-pos-');
    const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const session = nativeSession(dir, 'agent-a', convId);
    await appendSession(m, session);
    writeLaunchStamp(session.name, computeStamp(session, m, CLI, OLD_BUNDLE));

    const t0 = Date.now();
    await writeLiveSnapshot(m, session, t0);

    const coordinator = newReadyCoordinator();
    const restarted: Array<{ name: string; nativeId: string | undefined }> = [];
    const restart = async (_m: MachineConfig, s: Session) => {
      restarted.push({ name: s.name, nativeId: s.nativeSession?.id });
      // Simulate the new owner writing its launch stamp on the updated bundle.
      writeLaunchStamp(s.name, computeStamp(s, _m, CLI, NEW_BUNDLE));
    };

    // First clean-idle sighting starts the quiet window without restarting yet.
    const pass1 = await coordinator.pass(m, {
      now: t0,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass1.restarted).toEqual([]);
    expect(pass1.skipped).toContainEqual({
      name: 'agent-a',
      reason: 'waiting-quiet-window',
    });

    // Still inside the quiet window at +2s.
    const pass2 = await coordinator.pass(m, {
      now: t0 + 2_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass2.restarted).toEqual([]);

    // Quiet window elapsed at +4s -> graceful restart fires with preserved nativeSession.id.
    const pass3 = await coordinator.pass(m, {
      now: t0 + 4_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass3.restarted).toEqual(['agent-a']);
    expect(pass3.failed).toEqual([]);
    expect(restarted).toEqual([{ name: 'agent-a', nativeId: convId }]);

    // After restart on the new bundle, the session is no longer stale.
    const pass4 = await coordinator.pass(m, {
      now: t0 + 6_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass4.restarted).toEqual([]);
    expect(pass4.skipped).toContainEqual({ name: 'agent-a', reason: 'not-stale' });
  });

  test('negative controls: never interrupts working, subagents, background tasks, scheduled waits, approvals, pending mail, or TUI', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-neg-');
    const convId = '11111111-2222-4333-8444-555555555555';
    const session = nativeSession(dir, 'agent-busy', convId);
    const tui = makeSession({
      name: 'agent-tui',
      uuid: crypto.randomUUID(),
      dir,
      agent: 'claude',
      runtime: 'tui',
    });
    await appendSession(m, session);
    await appendSession(m, tui);
    writeLaunchStamp(session.name, computeStamp(session, m, CLI, OLD_BUNDLE));
    writeLaunchStamp(tui.name, computeStamp(tui, m, CLI, OLD_BUNDLE));

    const now = Date.now();

    // TUI session is never eligible.
    expect(
      isSafeForRuntimeBundleHandover(m, tui, { now, cli: CLI, bundleInfo: NEW_BUNDLE }),
    ).toEqual({ eligible: false, reason: 'not-native' });

    // Active working state.
    await writeLiveSnapshot(m, session, now, { state: 'working' });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }),
    ).toEqual({ eligible: false, reason: 'not-idle' });

    // Idle with inProgress turn.
    await writeLiveSnapshot(m, session, now, {
      state: 'idle',
      turn: {
        id: 'turn-active',
        status: 'inProgress',
        startedAt: new Date(now - 1_000).toISOString(),
      },
    });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }),
    ).toEqual({ eligible: false, reason: 'active-turn' });

    // Idle with working subagent.
    await writeLiveSnapshot(m, session, now, {
      subagents: [
        {
          conversationId: '99999999-aaaa-4bbb-8ccc-dddddddddddd',
          parentSessionId: convId,
          role: 'Auditor',
          typeName: 'research',
          agentName: 'research',
          state: 'working',
          stepCount: 3,
          nestingDepth: 1,
          directInput: false,
        },
      ],
    });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }),
    ).toEqual({ eligible: false, reason: 'working-subagents' });

    // Idle with running background task (blocked), then exited task (allowed).
    await writeLiveSnapshot(m, session, now, {
      backgroundTasks: [
        {
          callId: 'call-bg-1',
          taskId: 'task-1',
          command: 'bun run check',
          cwd: dir,
          isDaemon: false,
          startedAt: new Date(now - 5_000).toISOString(),
          state: 'running',
          endedAt: null,
          exitCode: null,
          outputPath: null,
          outputPreview: null,
          pid: null,
        },
      ],
    });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }),
    ).toEqual({ eligible: false, reason: 'active-background-tasks' });

    await writeLiveSnapshot(m, session, now, {
      backgroundTasks: [
        {
          callId: 'call-bg-1',
          taskId: 'task-1',
          command: 'bun run check',
          cwd: dir,
          isDaemon: false,
          startedAt: new Date(now - 5_000).toISOString(),
          state: 'exited',
          endedAt: new Date(now - 1_000).toISOString(),
          exitCode: 0,
          outputPath: null,
          outputPreview: null,
          pid: null,
        },
      ],
    });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }).eligible,
    ).toBe(true);

    // Idle with waiting schedule (blocked), then fired schedule (allowed).
    await writeLiveSnapshot(m, session, now, {
      scheduledWaits: [
        {
          callId: 'call-sched-1',
          prompt: 'Check build',
          durationSeconds: 60,
          cronExpression: null,
          startedAt: new Date(now - 5_000).toISOString(),
          expectedAt: new Date(now + 55_000).toISOString(),
          state: 'waiting',
          firedAt: null,
        },
      ],
    });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }),
    ).toEqual({ eligible: false, reason: 'active-scheduled-waits' });

    await writeLiveSnapshot(m, session, now, {
      scheduledWaits: [
        {
          callId: 'call-sched-1',
          prompt: 'Check build',
          durationSeconds: 60,
          cronExpression: null,
          startedAt: new Date(now - 65_000).toISOString(),
          expectedAt: new Date(now - 5_000).toISOString(),
          state: 'fired',
          firedAt: new Date(now - 5_000).toISOString(),
        },
      ],
    });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }).eligible,
    ).toBe(true);

    // Idle with pending approval request.
    await writeLiveSnapshot(m, session, now, {
      pendingRequests: [
        {
          requestId: 'req-1',
          rpcId: 1,
          kind: 'approval',
          approvalKind: 'command',
          turnId: 'turn-1',
          itemId: 'item-1',
          reason: 'Run command',
          scope: null,
          decisions: ['accept', 'decline'],
          questions: [],
          requestedAt: new Date(now - 1_000).toISOString(),
        },
      ],
    });
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }),
    ).toEqual({ eligible: false, reason: 'pending-requests' });

    // Idle with pending queued chat message (blocked), then delivered (allowed).
    await writeLiveSnapshot(m, session, now);
    await writeSelection(
      m,
      session,
      {
        revision: 1,
        options: {
          runtime: 'antigravity',
          model: { provider: 'antigravity', model: 'gemini-4-neon' },
          effort: 'high',
        },
      },
      crypto.randomUUID(),
      '0'.repeat(64),
    );
    const letter = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: managedPeer(m.rcPrefix, session),
      body: 'Queued letter waiting for delivery',
      defer: true,
    });
    await appendMessage(m, letter);
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }),
    ).toEqual({ eligible: false, reason: 'pending-messages' });

    appendAck(m, letter.id, 'daemon', letter.to);
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
      }).eligible,
    ).toBe(true);
  });

  test('crash-loop guard: attempts at most once per targetBundleSha across failures and daemon restarts, then retries on a newer bundle', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-loop-');
    const session = nativeSession(
      dir,
      'agent-loop',
      '22222222-3333-4444-8555-666666666666',
    );
    await appendSession(m, session);
    writeLaunchStamp(session.name, computeStamp(session, m, CLI, OLD_BUNDLE));

    const t0 = Date.now();
    await writeLiveSnapshot(m, session, t0);

    let attempts = 0;
    const failingRestart = async () => {
      attempts++;
      throw new Error('simulated restart failure');
    };

    const coord1 = newReadyCoordinator();
    await coord1.pass(m, {
      now: t0,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 3_000,
      restart: failingRestart,
    });
    const failedPass = await coord1.pass(m, {
      now: t0 + 3_500,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 3_000,
      restart: failingRestart,
    });
    expect(failedPass.failed).toHaveLength(1);
    expect(attempts).toBe(1);
    expect(readHandoverAttempt(m, session)?.targetBundle).toBe(NEW_BUNDLE.digest);

    // Subsequent passes in the same coordinator never retry the same targetBundle.
    await writeLiveSnapshot(m, session, t0 + 10_000);
    const retrySame = await coord1.pass(m, {
      now: t0 + 10_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 3_000,
      restart: failingRestart,
    });
    expect(retrySame.restarted).toEqual([]);
    expect(retrySame.failed).toEqual([]);
    expect(retrySame.skipped).toContainEqual({
      name: 'agent-loop',
      reason: 'already-attempted',
    });
    expect(attempts).toBe(1);

    // Even a fresh coordinator (daemon restart) honors the persisted bundle-handover.json guard.
    await writeLiveSnapshot(m, session, t0 + 20_000);
    const coord2 = newReadyCoordinator();
    const afterDaemonRestart = await coord2.pass(m, {
      now: t0 + 20_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 3_000,
      restart: failingRestart,
    });
    expect(afterDaemonRestart.skipped).toContainEqual({
      name: 'agent-loop',
      reason: 'already-attempted',
    });
    expect(attempts).toBe(1);

    // When a brand-new bundle arrives later, one fresh automatic handover attempt is permitted.
    await writeLiveSnapshot(m, session, t0 + 25_000);
    let nextAttempts = 0;
    const okRestart = async () => {
      nextAttempts++;
    };
    await coord2.pass(m, {
      now: t0 + 25_000,
      cli: CLI,
      bundleInfo: NEXT_BUNDLE,
      quietWindowMs: 3_000,
      restart: okRestart,
    });
    const nextPass = await coord2.pass(m, {
      now: t0 + 29_000,
      cli: CLI,
      bundleInfo: NEXT_BUNDLE,
      quietWindowMs: 3_000,
      restart: okRestart,
    });
    expect(nextPass.restarted).toEqual(['agent-loop']);
    expect(nextAttempts).toBe(1);
  });

  test('quiet window resets when a session briefly leaves clean idle and defers until the next clean idle', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-quiet-');
    const session = nativeSession(
      dir,
      'agent-burst',
      '33333333-4444-4555-8666-777777777777',
    );
    await appendSession(m, session);
    writeLaunchStamp(session.name, computeStamp(session, m, CLI, OLD_BUNDLE));

    const t0 = Date.now();
    await writeLiveSnapshot(m, session, t0, { state: 'idle' });
    const coord = newReadyCoordinator();
    let restarts = 0;
    const restart = async () => {
      restarts++;
    };

    // Enters clean idle at t0.
    await coord.pass(m, {
      now: t0,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    // Briefly becomes working at t0 + 2s -> resets quiet window.
    await writeLiveSnapshot(m, session, t0 + 2_000, { state: 'working' });
    await coord.pass(m, {
      now: t0 + 2_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    // Back to idle at t0 + 3s -> starts a brand new 4s window (not eligible at t0 + 5s!).
    await writeLiveSnapshot(m, session, t0 + 3_000, { state: 'idle' });
    await coord.pass(m, {
      now: t0 + 3_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    const early = await coord.pass(m, {
      now: t0 + 5_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(early.restarted).toEqual([]);
    expect(restarts).toBe(0);

    // At t0 + 7s (4s since t0 + 3s) -> hands over cleanly.
    const ready = await coord.pass(m, {
      now: t0 + 7_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(ready.restarted).toEqual(['agent-burst']);
    expect(restarts).toBe(1);
  });

  test('pre-delivery positive control: deliverPending hands over stale clean-idle session before dispatching queued mail, then delivers to the updated owner', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-predelivery-pos-');
    const convId = '44444444-5555-4666-8777-888888888888';
    const session = nativeSession(dir, 'agent-queued', convId);
    await appendSession(m, session);
    await seedNativeSelection(m, session);
    writeLaunchStamp(session.name, computeStamp(session, m, CLI, OLD_BUNDLE));

    const now = Date.now();
    await writeLiveSnapshot(m, session, now);
    await startDirectSupervisor(m, {
      name: session.name,
      dir,
      sessionId: session.uuid,
      cmd: ['/bin/sleep', '30'],
    });
    try {
      const letter = makeChatMessage({
        id: crypto.randomUUID(),
        from: makePeer({
          machine: 'host-a',
          agent: 'antigravity',
          session: 'agent-peer',
        }),
        to: managedPeer(m.rcPrefix, session),
        body: 'Queued letter must land on updated bundle',
        defer: true,
      });
      await appendMessage(m, letter);

      // Background pass still skips because of pending-messages, while allowPendingMessages permits
      // pre-delivery handover on clean idle.
      expect(
        isSafeForRuntimeBundleHandover(m, session, {
          now,
          cli: CLI,
          bundleInfo: NEW_BUNDLE,
        }),
      ).toEqual({ eligible: false, reason: 'pending-messages' });
      expect(
        isSafeForRuntimeBundleHandover(m, session, {
          now,
          cli: CLI,
          bundleInfo: NEW_BUNDLE,
          allowPendingMessages: true,
        }).eligible,
      ).toBe(true);

      const coord = newReadyCoordinator();
      const restarted: Array<{ name: string; nativeId: string | undefined }> = [];
      const restart = async (_m: MachineConfig, s: Session) => {
        restarted.push({ name: s.name, nativeId: s.nativeSession?.id });
        // Simulate new owner starting cleanly on the updated bundle.
        writeLaunchStamp(s.name, computeStamp(s, _m, CLI, NEW_BUNDLE));
        await writeLiveSnapshot(_m, s, now, { turn: null });
      };

      // Pass 1: triggers pre-delivery handover instead of feeding the old bundle.
      await deliverPending(m, undefined, {
        bundleHandover: coord,
        bundleHandoverOptions: { now, cli: CLI, bundleInfo: NEW_BUNDLE, restart },
      });
      expect(restarted).toEqual([{ name: 'agent-queued', nativeId: convId }]);
      expect(readRuntimeInput(m, session)).toBeNull();
      expect(readChatHold(session.name)).toBeNull();
      expect(readHandoverAttempt(m, session)?.targetBundle).toBe(NEW_BUNDLE.digest);

      // Pass 2: updated owner is live and idle -> queued letter is delivered without loss or extra restart.
      await deliverPending(m, undefined, {
        bundleHandover: coord,
        bundleHandoverOptions: { now, cli: CLI, bundleInfo: NEW_BUNDLE, restart },
      });
      expect(restarted).toHaveLength(1);
      expect(readRuntimeInput(m, session)?.messageId).toBe(letter.id);
      expect(readRuntimeInput(m, session)?.phase).toBe('queued');
    } finally {
      await stopDirectSupervisor(m, session.name).catch(() => undefined);
    }
  });

  test('pre-delivery reaps an already-settled pickup before handing over, then delivers the next queued letter to the fresh owner', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-settled-pickup-');
    const convId = '55555555-6666-4777-8888-999999999999';
    const session = nativeSession(dir, 'agent-settled', convId);
    await appendSession(m, session);
    await seedNativeSelection(m, session);
    writeLaunchStamp(session.name, computeStamp(session, m, CLI, OLD_BUNDLE));

    const now = Date.now();
    await writeLiveSnapshot(m, session, now, {
      state: 'idle',
      turn: {
        id: 'turn-a',
        status: 'completed',
        startedAt: new Date(now - 5_000).toISOString(),
      },
    });
    const target = managedPeer(m.rcPrefix, session);
    const key = managedPeerKey(target);
    const letterA = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: target,
      body: 'Completed first letter',
      defer: true,
    });
    const letterB = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: target,
      body: 'Next queued letter after wave ends',
      defer: true,
    });
    await appendMessage(m, letterA);
    await appendMessage(m, letterB);
    await saveRecipientCursor(m, key, {
      delivered: 0,
      read: 0,
      pickup: {
        messageId: letterA.id,
        injectedAt: new Date(now - 6_000).toISOString(),
        ledgerIndex: 0,
        conditional: true,
        native: { phase: 'accepted', turnId: 'turn-a' },
      },
    });
    await writeRuntimeInput(m, session, {
      messageId: letterA.id,
      nativeId: 'native-a',
      phase: 'accepted',
      turnId: 'turn-a',
      terminal: 'completed',
      text: letterA.body,
    });

    // While the settled pickup is still armed in cursors, direct evaluation refuses with dispatch-pending.
    expect(
      isSafeForRuntimeBundleHandover(m, session, {
        now,
        cli: CLI,
        bundleInfo: NEW_BUNDLE,
        allowPendingMessages: true,
      }),
    ).toEqual({ eligible: false, reason: 'dispatch-pending' });

    const coord = newReadyCoordinator();
    let restarts = 0;
    const restart = async (_m: MachineConfig, s: Session) => {
      restarts++;
      writeLaunchStamp(s.name, computeStamp(s, _m, CLI, NEW_BUNDLE));
      // New owner starts with turn: null; because pickup A was reaped first, nothing wedges.
      await writeLiveSnapshot(_m, s, now, { turn: null });
    };

    const delivered1 = await deliverNativeRuntimePending(
      m,
      session,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
      now,
      {
        bundleHandover: coord,
        bundleHandoverOptions: { now, cli: CLI, bundleInfo: NEW_BUNDLE, restart },
      },
    );
    expect(delivered1).toBe(0);
    expect(restarts).toBe(1);
    expect(loadCursors(m).pickups[key]).toBeUndefined();
    expect(loadAckedIds(m).has(letterA.id)).toBe(true);
    // Letter B was NOT dispatched to the old owner yet.
    expect(readRuntimeInput(m, session)?.messageId).toBe(letterA.id);

    const delivered2 = await deliverNativeRuntimePending(
      m,
      session,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
      now,
      {
        bundleHandover: coord,
        bundleHandoverOptions: { now, cli: CLI, bundleInfo: NEW_BUNDLE, restart },
      },
    );
    expect(delivered2).toBe(1);
    expect(restarts).toBe(1);
    expect(readRuntimeInput(m, session)?.messageId).toBe(letterB.id);
    expect(readRuntimeInput(m, session)?.phase).toBe('queued');
  });

  test('pre-delivery negative controls: skips restart on working subagents, running backgroundTasks, unsettled pickup, or exhausted attempt, and never stalls delivery on restart failure', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-predelivery-neg-');
    const now = Date.now();

    // 1. Working subagents (background-wait idle) -> no restart, delivery proceeds immediately.
    const subSession = nativeSession(
      dir,
      'agent-sub',
      '66666666-7777-4888-8999-aaaaaaaaaaaa',
    );
    await appendSession(m, subSession);
    await seedNativeSelection(m, subSession);
    writeLaunchStamp(subSession.name, computeStamp(subSession, m, CLI, OLD_BUNDLE));
    await writeLiveSnapshot(m, subSession, now, {
      state: 'idle',
      subagents: [
        {
          conversationId: '77777777-8888-4999-8aaa-bbbbbbbbbbbb',
          parentSessionId: '66666666-7777-4888-8999-aaaaaaaaaaaa',
          role: 'Worker',
          typeName: 'self',
          agentName: 'self',
          state: 'working',
          stepCount: 2,
          nestingDepth: 1,
          directInput: false,
        },
      ],
    });
    const subLetter = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: managedPeer(m.rcPrefix, subSession),
      body: 'Deliver while subagent runs without restarting',
      defer: true,
    });
    await appendMessage(m, subLetter);

    let subRestarts = 0;
    const coord = newReadyCoordinator();
    const subDelivered = await deliverNativeRuntimePending(
      m,
      subSession,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
      now,
      {
        bundleHandover: coord,
        bundleHandoverOptions: {
          now,
          cli: CLI,
          bundleInfo: NEW_BUNDLE,
          restart: async () => {
            subRestarts++;
          },
        },
      },
    );
    expect(subRestarts).toBe(0);
    expect(subDelivered).toBe(1);
    expect(readRuntimeInput(m, subSession)?.messageId).toBe(subLetter.id);

    // 2. Running backgroundTasks -> no restart, delivery proceeds immediately.
    const bgSession = nativeSession(
      dir,
      'agent-bg',
      '88888888-9999-4aaa-8bbb-cccccccccccc',
    );
    await appendSession(m, bgSession);
    await seedNativeSelection(m, bgSession);
    writeLaunchStamp(bgSession.name, computeStamp(bgSession, m, CLI, OLD_BUNDLE));
    await writeLiveSnapshot(m, bgSession, now, {
      state: 'idle',
      backgroundTasks: [
        {
          callId: 'call-bg-2',
          taskId: 'task-2',
          command: 'bun run check',
          cwd: dir,
          isDaemon: false,
          startedAt: new Date(now - 2_000).toISOString(),
          state: 'running',
          endedAt: null,
          exitCode: null,
          outputPath: null,
          outputPreview: null,
          pid: null,
        },
      ],
    });
    const bgLetter = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: managedPeer(m.rcPrefix, bgSession),
      body: 'Deliver while background task runs',
      defer: true,
    });
    await appendMessage(m, bgLetter);

    let bgRestarts = 0;
    const bgDelivered = await deliverNativeRuntimePending(
      m,
      bgSession,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
      now,
      {
        bundleHandover: coord,
        bundleHandoverOptions: {
          now,
          cli: CLI,
          bundleInfo: NEW_BUNDLE,
          restart: async () => {
            bgRestarts++;
          },
        },
      },
    );
    expect(bgRestarts).toBe(0);
    expect(bgDelivered).toBe(1);
    expect(readRuntimeInput(m, bgSession)?.messageId).toBe(bgLetter.id);

    // 3. Unsettled pickup (queued in input.json) -> no restart, no duplicate dispatch.
    const pickupSession = nativeSession(
      dir,
      'agent-pickup',
      '99999999-aaaa-4bbb-8ccc-dddddddddddd',
    );
    await appendSession(m, pickupSession);
    await seedNativeSelection(m, pickupSession);
    writeLaunchStamp(pickupSession.name, computeStamp(pickupSession, m, CLI, OLD_BUNDLE));
    await writeLiveSnapshot(m, pickupSession, now, { state: 'idle' });
    const pickupTarget = managedPeer(m.rcPrefix, pickupSession);
    const pickupKey = managedPeerKey(pickupTarget);
    const pickupLetter = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: pickupTarget,
      body: 'In-flight queued pickup',
      defer: false,
    });
    await appendMessage(m, pickupLetter);
    await saveRecipientCursor(m, pickupKey, {
      delivered: 0,
      read: 0,
      pickup: {
        messageId: pickupLetter.id,
        injectedAt: new Date(now - 1_000).toISOString(),
        ledgerIndex: loadLedger(m).length - 1,
        conditional: false,
        native: { phase: 'intent', turnId: null },
      },
    });
    await writeRuntimeInput(m, pickupSession, {
      messageId: pickupLetter.id,
      nativeId: 'native-queued',
      phase: 'queued',
      text: pickupLetter.body,
    });
    let pickupRestarts = 0;
    const pickupDelivered = await deliverNativeRuntimePending(
      m,
      pickupSession,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
      now,
      {
        bundleHandover: coord,
        bundleHandoverOptions: {
          now,
          cli: CLI,
          bundleInfo: NEW_BUNDLE,
          restart: async () => {
            pickupRestarts++;
          },
        },
      },
    );
    expect(pickupRestarts).toBe(0);
    expect(pickupDelivered).toBe(0);

    // 4. Restart throws on first attempt -> persists bundle-handover.json, falls through to deliver
    //    immediately without hanging, and a fresh coordinator (daemon restart) never retries.
    const failSession = nativeSession(
      dir,
      'agent-fail',
      'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff',
    );
    await appendSession(m, failSession);
    await seedNativeSelection(m, failSession);
    writeLaunchStamp(failSession.name, computeStamp(failSession, m, CLI, OLD_BUNDLE));
    await writeLiveSnapshot(m, failSession, now, { state: 'idle' });
    const failLetter1 = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: managedPeer(m.rcPrefix, failSession),
      body: 'Must deliver even when handover restart throws',
      defer: true,
    });
    await appendMessage(m, failLetter1);

    let failAttempts = 0;
    const failingRestart = async () => {
      failAttempts++;
      throw new Error('simulated pre-delivery restart failure');
    };
    const failDelivered1 = await deliverNativeRuntimePending(
      m,
      failSession,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
      now,
      {
        bundleHandover: coord,
        bundleHandoverOptions: {
          now,
          cli: CLI,
          bundleInfo: NEW_BUNDLE,
          restart: failingRestart,
        },
      },
    );
    expect(failAttempts).toBe(1);
    expect(failDelivered1).toBe(1);
    expect(readHandoverAttempt(m, failSession)?.targetBundle).toBe(NEW_BUNDLE.digest);
    expect(readRuntimeInput(m, failSession)?.messageId).toBe(failLetter1.id);

    // Settle letter 1, queue letter 2, and use a brand-new coordinator (simulating daemon restart):
    // persisted bundle-handover.json suppresses a second restart and delivers letter 2 immediately.
    const failKey = managedPeerKey(managedPeer(m.rcPrefix, failSession));
    await saveRecipientCursor(m, failKey, { delivered: 0, read: 0, pickup: null });
    appendAck(m, failLetter1.id, 'daemon', failLetter1.to);
    await writeRuntimeInput(m, failSession, {
      messageId: failLetter1.id,
      nativeId: 'native-fail-1',
      phase: 'accepted',
      turnId: 'turn-fail-1',
      terminal: 'completed',
      text: failLetter1.body,
    });
    const failLetter2 = makeChatMessage({
      id: crypto.randomUUID(),
      from: makePeer({ machine: 'host-a', agent: 'antigravity', session: 'agent-peer' }),
      to: managedPeer(m.rcPrefix, failSession),
      body: 'Second letter after exhausted handover attempt',
      defer: true,
    });
    await appendMessage(m, failLetter2);

    const freshCoord = newReadyCoordinator();
    const failDelivered2 = await deliverNativeRuntimePending(
      m,
      failSession,
      loadLedger(m),
      loadCursors(m),
      loadAckedIds(m),
      false,
      now + 1_000,
      {
        bundleHandover: freshCoord,
        bundleHandoverOptions: {
          now: now + 1_000,
          cli: CLI,
          bundleInfo: NEW_BUNDLE,
          restart: failingRestart,
        },
      },
    );
    expect(failAttempts).toBe(1);
    expect(failDelivered2).toBe(1);
    expect(readRuntimeInput(m, failSession)?.messageId).toBe(failLetter2.id);
  });

  test('offline provider readiness defers clean-idle and pre-delivery handover without burning bundle-handover.json, then hands over once reachable', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-offline-');
    const convId = 'ffffffff-1111-4222-8333-444444444444';
    const session = nativeSession(dir, 'agent-offline', convId);
    await appendSession(m, session);
    writeLaunchStamp(session.name, computeStamp(session, m, CLI, OLD_BUNDLE));

    const t0 = Date.now();
    await writeLiveSnapshot(m, session, t0);

    let online = false;
    let probeCalls = 0;
    let restarts = 0;
    const coord = new RuntimeBundleHandoverCoordinator({
      probeProviderReady: async () => {
        probeCalls += 1;
        return online;
      },
    });
    const restart = async (_m: MachineConfig, s: Session) => {
      restarts += 1;
      writeLaunchStamp(s.name, computeStamp(s, _m, CLI, NEW_BUNDLE));
    };

    // Pass 1 starts quiet window (probe not called yet).
    const pass1 = await coord.pass(m, {
      now: t0,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass1.skipped).toEqual([
      { name: session.name, reason: 'waiting-quiet-window' },
    ]);
    expect(probeCalls).toBe(0);

    // Pass 2 after quiet window while offline: defers with provider-unreachable, no restart, no marker written.
    await writeLiveSnapshot(m, session, t0 + 5_000);
    const pass2 = await coord.pass(m, {
      now: t0 + 5_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass2.restarted).toEqual([]);
    expect(pass2.skipped).toEqual([
      { name: session.name, reason: 'provider-unreachable' },
    ]);
    expect(probeCalls).toBe(1);
    expect(restarts).toBe(0);
    expect(readHandoverAttempt(m, session)).toBeNull();

    // Pre-delivery handover while offline also skips without burning attempt budget.
    const preOffline = await coord.handoverBeforePendingDelivery(m, session, {
      now: t0 + 6_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      restart,
    });
    expect(preOffline).toEqual({ status: 'skipped', reason: 'provider-unreachable' });
    expect(restarts).toBe(0);
    expect(readHandoverAttempt(m, session)).toBeNull();

    // Once back online, clean-idle handover re-arms its quiet window and succeeds cleanly.
    online = true;
    await writeLiveSnapshot(m, session, t0 + 10_000);
    const pass3 = await coord.pass(m, {
      now: t0 + 10_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass3.skipped).toEqual([
      { name: session.name, reason: 'waiting-quiet-window' },
    ]);

    await writeLiveSnapshot(m, session, t0 + 15_000);
    const pass4 = await coord.pass(m, {
      now: t0 + 15_000,
      cli: CLI,
      bundleInfo: NEW_BUNDLE,
      quietWindowMs: 4_000,
      restart,
    });
    expect(pass4.restarted).toEqual([session.name]);
    expect(restarts).toBe(1);
    expect(readHandoverAttempt(m, session)?.targetBundle).toBe(NEW_BUNDLE.digest);
  });

  test('probeProviderHandoverReadiness checks real TCP reachability, honors HTTPS_PROXY/NO_PROXY, and passes non-Antigravity sessions immediately', async () => {
    const { dir, m } = await setupEnv('stitchmux-handover-probe-');
    const agySession = nativeSession(
      dir,
      'agent-probe-agy',
      '12345678-1111-4222-8333-444444444444',
    );
    const claudeSession = makeSession({
      name: 'agent-probe-claude',
      uuid: crypto.randomUUID(),
      dir,
      agent: 'claude',
      runtime: 'native',
      registrationGeneration: crypto.randomUUID(),
    });

    // Proxy and NO_PROXY endpoint resolution.
    expect(resolveAntigravityProbeEndpoint({})).toEqual({
      host: ANTIGRAVITY_MODEL_CATALOG_HOST,
      port: ANTIGRAVITY_MODEL_CATALOG_PORT,
    });
    expect(
      resolveAntigravityProbeEndpoint({ HTTPS_PROXY: 'http://127.0.0.1:8888' }),
    ).toEqual({
      host: '127.0.0.1',
      port: 8888,
    });
    expect(
      resolveAntigravityProbeEndpoint({
        HTTPS_PROXY: 'http://127.0.0.1:8888',
        NO_PROXY: 'localhost,.googleapis.com',
      }),
    ).toEqual({
      host: ANTIGRAVITY_MODEL_CATALOG_HOST,
      port: ANTIGRAVITY_MODEL_CATALOG_PORT,
    });

    // Non-antigravity native sessions never require upstream Antigravity endpoint reachability.
    let called = false;
    expect(
      await probeProviderHandoverReadiness(m, claudeSession, {
        probe: async () => {
          called = true;
          return false;
        },
      }),
    ).toBe(true);
    expect(called).toBe(false);

    // Real loopback TCP positive and negative controls.
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data() {},
      },
    });
    const livePort = server.port;
    try {
      expect(await probeTcpEndpoint({ host: '127.0.0.1', port: livePort }, 1_000)).toBe(
        true,
      );
      expect(
        await probeProviderHandoverReadiness(m, agySession, {
          env: { HTTPS_PROXY: `http://127.0.0.1:${livePort}` },
          timeoutMs: 1_000,
        }),
      ).toBe(true);
    } finally {
      server.stop(true);
    }
    expect(await probeTcpEndpoint({ host: '127.0.0.1', port: livePort }, 500)).toBe(
      false,
    );
    expect(
      await probeProviderHandoverReadiness(m, agySession, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${livePort}` },
        timeoutMs: 500,
      }),
    ).toBe(false);
  });
});
