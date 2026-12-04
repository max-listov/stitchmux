import { describe, expect, spyOn, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { cmdAttach } from '../src/commands/sleep.ts';
import { readControlNative, subscribeControlNative } from '../src/control/nativeFeed.ts';
import { ControlNativeSnapshotSchema } from '../src/control/schema/native.ts';
import { controlNativeStreamFrame } from '../src/control/schema/nativeStreamContract.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import { managedRuntimeRoot, readManagedRuntimeStatus } from '../src/runtime/status.ts';
import {
  appendSession,
  setSessionChatEnabled,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import type { MachineConfig } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { createBackendTestScope } from './helpers/nativeClientBackendFixture.ts';
import { makeMachine, makePeer, makeSession } from './helpers.ts';

const { mkRoot } = createBackendTestScope();

describe('7. Native snapshot live projection fields (readControlNative, subscribeControlNative, controlNativeStreamFrame)', () => {
  test('readControlNative, subscribeControlNative stamp dedup at constant sequence, and controlNativeStreamFrame preserve all 5 fields', async () => {
    const f = antigravityFixture();
    const m: MachineConfig = { ...f.m, chatEnabled: false };
    const owner = new AntigravityOwner(m, f.session, async () => undefined);
    try {
      await owner.open();
      const session = owner.identity;
      await appendSession(m, session);
      const target = managedPeer(m.rcPrefix, session);
      const statusFile = join(managedRuntimeRoot(m, session), 'status.json');

      const fixedObservedMs = Date.now();
      const fixedObservedAt = new Date(fixedObservedMs).toISOString();
      const fixedExpiresAt = new Date(fixedObservedMs + NATIVE_RUNTIME_TTL_MS).toISOString();
      const mutateStatus = (patch: Record<string, unknown>) => {
        const cur = readManagedRuntimeStatus(m, session).snapshot;
        if (cur === null) throw new Error('expected live snapshot');
        writeFileSync(
          statusFile,
          JSON.stringify({
            ...cur,
            observedAt: fixedObservedAt,
            expiresAt: fixedExpiresAt,
            ...patch,
          }),
          { mode: 0o600 },
        );
      };

      const initialUsage = {
        usedTokens: 12_000,
        limitTokens: 100_000,
        rawLimitTokens: 200_000,
        percent: 12,
        window: 'compaction-window' as const,
        observedAt: new Date().toISOString(),
      };
      const initialTurn = {
        id: 'turn-live-1',
        status: 'inProgress' as const,
        startedAt: new Date().toISOString(),
      };
      mutateStatus({
        state: 'working',
        turn: initialTurn,
        permissionMode: 'plan',
        contextUsage: initialUsage,
      });

      const snap = readControlNative(m, target, null);
      expect(snap.state).toBe('working');
      expect(snap.turn).toEqual(initialTurn);
      expect(snap.chatEnabled).toBe(false);
      expect(snap.permissionMode).toBe('plan');
      expect(snap.contextUsage).toEqual(initialUsage);

      // controlNativeStreamFrame preserves all 5 fields
      const framed = controlNativeStreamFrame(snap);
      const decoded = ControlNativeSnapshotSchema.parse(JSON.parse(framed.data));
      expect(decoded.state).toBe('working');
      expect(decoded.turn).toEqual(initialTurn);
      expect(decoded.chatEnabled).toBe(false);
      expect(decoded.permissionMode).toBe('plan');
      expect(decoded.contextUsage).toEqual(initialUsage);

      // subscribeControlNative stamp dedup emits new frame for EACH of the 5 field changes at constant sequence
      const abort = new AbortController();
      const received: Array<ReturnType<typeof readControlNative>> = [];
      const iter = subscribeControlNative(m, target, null, abort.signal)[Symbol.asyncIterator]();
      const nextFrame = async () => {
        const res = await Promise.race([
          iter.next(),
          Bun.sleep(4_000).then(() => {
            throw new Error('Timed out waiting for subscribeControlNative frame');
          }),
        ]);
        if (res.done || !res.value) throw new Error('stream ended unexpectedly');
        received.push(res.value);
        return res.value;
      };

      try {
        const f0 = await nextFrame();
        const baseSeq = f0.sequence;
        expect(f0.state).toBe('working');

        // 1. state change at constant sequence
        mutateStatus({ state: 'idle' });
        const f1 = await nextFrame();
        expect(f1.sequence).toBe(baseSeq);
        expect(f1.state).toBe('idle');

        // 2. turn change at constant sequence
        mutateStatus({ turn: null });
        const f2 = await nextFrame();
        expect(f2.sequence).toBe(baseSeq);
        expect(f2.turn).toBeNull();

        // 3. chatEnabled change at constant sequence (touch status to wake fs.watch / poll)
        await setSessionChatEnabled(m, session.name, true);
        mutateStatus({});
        const f3 = await nextFrame();
        expect(f3.sequence).toBe(baseSeq);
        expect(f3.chatEnabled).toBe(true);

        // 4. permissionMode change at constant sequence
        mutateStatus({ permissionMode: 'acceptEdits' });
        const f4 = await nextFrame();
        expect(f4.sequence).toBe(baseSeq);
        expect(f4.permissionMode).toBe('acceptEdits');

        // 5. contextUsage change at constant sequence
        const nextUsage = { ...initialUsage, usedTokens: 25_000, percent: 25 };
        mutateStatus({ contextUsage: nextUsage });
        const f5 = await nextFrame();
        expect(f5.sequence).toBe(baseSeq);
        expect(f5.contextUsage?.percent).toBe(25);
        expect(received).toHaveLength(6);

        // Negative control: rewriting identical status (same fixed timestamps + fields) emits no duplicate frame.
        mutateStatus({});
        const noDup = await Promise.race([
          iter.next().then(() => 'emitted'),
          Bun.sleep(350).then(() => 'quiet'),
        ]);
        expect(noDup).toBe('quiet');
      } finally {
        abort.abort();
        await iter.return?.();
      }
    } finally {
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('8. cmdAttach local and remote routing matrix', () => {
  test('attachRemoteNative happy path + all refusals, local headless with tmux host, negative controls, and --compact override', async () => {
    const root = mkRoot('stitchmux-cmd-attach-');
    const cfgPath = join(root, 'machine.json');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      projectsDir: join(root, 'projects'),
      rcPrefix: 'host-a',
      tmuxBin: '/usr/bin/true',
      pluginMode: false,
      terminalClient: {
        autoWake: true,
        detail: 'verbose',
        showReasoning: false,
        remoteOrigin: null,
      },
      remoteTransport: {
        kind: 'stitchwire',
        agentSocket: join(root, 'wire.sock'),
        peers: ['host-b'],
      },
    });
    writeFileSync(cfgPath, JSON.stringify(m));

    const agyLocal = makeSession({
      name: 'agy-legacy-tmux',
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1' },
      registrationGeneration: crypto.randomUUID(),
    });
    const codexLocal = makeSession({
      name: 'codex-app',
      dir: root,
      agent: 'codex',
      runtime: 'app-server',
      registrationGeneration: crypto.randomUUID(),
    });
    const claudeTui = makeSession({
      name: 'claude-tui',
      dir: root,
      agent: 'claude',
      runtime: 'tui',
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [agyLocal, codexLocal, claudeTui]);

    const prevCfg = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = cfgPath;
    const errors: string[] = [];
    const errSpy = spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args.map(String).join(' '));
    });

    const remoteIdentity = makePeer({
      machine: 'host-b',
      session: 'agent-b',
      agent: 'antigravity',
    });
    const nowIso = new Date().toISOString();
    const makeRemoteSnap = (
      overrides: Partial<{
        status: 'live' | 'stale' | 'unavailable';
        reason: string | null;
        omitted: number;
        runtime: 'native' | 'cli';
        canStart: boolean;
        includeRow: boolean;
      }> = {},
    ) => ({
      protocol: 1 as const,
      version: '1.0.0',
      machine: 'host-b',
      generation: crypto.randomUUID(),
      sequence: 1,
      status: overrides.status ?? ('live' as const),
      reason: overrides.reason ?? null,
      observedAt: nowIso,
      expiresAt: nowIso,
      omitted: overrides.omitted ?? 0,
      sessions:
        overrides.includeRow === false
          ? []
          : [
              {
                identity: remoteIdentity,
                registrationGeneration: crypto.randomUUID(),
                runtime: overrides.runtime ?? ('native' as const),
                pinned: false,
                state: 'idle' as const,
                availability: 'live' as const,
                reason: null,
                observedAt: nowIso,
                expiresAt: nowIso,
                turn: null,
                model: null,
                selection: null,
                nativeSelection: null,
                capabilities: {
                  message: true,
                  start: overrides.canStart ?? true,
                  interrupt: true,
                  wait: true,
                },
              },
            ],
    });

    try {
      // 1. Remote happy path with listRemote
      let launched: Record<string, unknown> | null = null;
      expect(
        await cmdAttach(['host-b:agent-b'], {
          isTTY: () => true,
          listRemote: async () => makeRemoteSnap(),
          runNative: async (opts) => {
            launched = opts as unknown as Record<string, unknown>;
            return 0;
          },
        }),
      ).toBe(0);
      expect(launched).toMatchObject({
        isRemote: true,
        target: remoteIdentity,
        autoWake: true,
        detail: 'verbose',
      });

      // 2. Remote non-peer refusal
      errors.length = 0;
      expect(await cmdAttach(['host-z:agent-z'], { isTTY: () => true })).toBe(1);
      expect(errors.join('\n')).toContain('host-z');

      // 3. Remote non-TTY refusal (never calls listRemote)
      let listCalls = 0;
      errors.length = 0;
      expect(
        await cmdAttach(['host-b:agent-b'], {
          isTTY: () => false,
          listRemote: async () => {
            listCalls += 1;
            return makeRemoteSnap();
          },
        }),
      ).toBe(1);
      expect(listCalls).toBe(0);
      expect(errors.join('\n')).toContain('TTY');

      // 4. Stale remote status refusal
      errors.length = 0;
      expect(
        await cmdAttach(['host-b:agent-b'], {
          isTTY: () => true,
          listRemote: async () => makeRemoteSnap({ status: 'stale', reason: 'heartbeat lag' }),
        }),
      ).toBe(1);
      expect(errors.join('\n')).toContain('stale');
      expect(errors.join('\n')).toContain('heartbeat lag');

      // 5. Missing session with omitted > 0
      errors.length = 0;
      expect(
        await cmdAttach(['host-b:missing-one'], {
          isTTY: () => true,
          listRemote: async () => makeRemoteSnap({ includeRow: false, omitted: 4 }),
        }),
      ).toBe(1);
      expect(errors.join('\n')).toContain('4 sessions omitted');

      // 6. Archived remote session (!capabilities.start)
      errors.length = 0;
      expect(
        await cmdAttach(['host-b:agent-b'], {
          isTTY: () => true,
          listRemote: async () => makeRemoteSnap({ canStart: false }),
        }),
      ).toBe(1);
      expect(errors.join('\n')).toContain('archived');

      // 7. Remote CLI session refusal
      errors.length = 0;
      expect(
        await cmdAttach(['host-b:agent-b'], {
          isTTY: () => true,
          listRemote: async () => makeRemoteSnap({ runtime: 'cli' }),
        }),
      ).toBe(1);
      expect(errors.join('\n')).toContain('SSH');

      // 8. Local headless native with tmux host configured STILL routes to runNative, and --compact overrides terminalClient.detail: 'verbose'
      launched = null;
      expect(
        await cmdAttach([agyLocal.name, '--compact'], {
          isTTY: () => true,
          runNative: async (opts) => {
            launched = opts as unknown as Record<string, unknown>;
            return 0;
          },
        }),
      ).toBe(0);
      expect(launched).toMatchObject({
        isRemote: false,
        detail: 'compact',
        target: { session: agyLocal.name, agent: 'antigravity' },
      });

      // 9. Negative control: codex app-server and claude tui do NOT route to runNative
      let nativeCalls = 0;
      const trackNative = async () => {
        nativeCalls += 1;
        return 0;
      };
      // Point tmuxBin at /usr/bin/false so hasSession fails cleanly without spawning a real tmux client
      writeFileSync(cfgPath, JSON.stringify({ ...m, tmuxBin: '/usr/bin/false' }));
      expect(
        await cmdAttach([codexLocal.name, '--no-wake'], {
          isTTY: () => true,
          runNative: trackNative,
        }),
      ).toBe(1);
      expect(
        await cmdAttach([claudeTui.name, '--no-wake'], {
          isTTY: () => true,
          runNative: trackNative,
        }),
      ).toBe(1);
      expect(nativeCalls).toBe(0);
    } finally {
      errSpy.mockRestore();
      if (prevCfg === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevCfg;
    }
  });
});
