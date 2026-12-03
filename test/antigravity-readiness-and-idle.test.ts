import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAntigravityDriverConfig } from '../src/agent/antigravity/acpMeta.ts';
import {
  readAntigravityModels,
  validateAntigravitySelection,
  writeAntigravityCatalog,
} from '../src/agent/antigravity/catalog.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import {
  antigravityAcpArgs,
  readAntigravityVersion,
  resetAntigravityVersionMemoryCache,
} from '../src/agent/antigravity/preflight.ts';
import { validateClaudeSelection, writeClaudeCatalog } from '../src/agent/claude/native/catalog.ts';
import { loadAckedIds } from '../src/chat/ackLog.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { managedPeer, managedPeerKey } from '../src/chat/identity.ts';
import { blockingInbound } from '../src/chat/inboundHold.ts';
import { appendMessage, loadLedger } from '../src/chat/ledger.ts';
import { CHAT_GENERATION } from '../src/chat/messageSchema.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import { waitControlSession } from '../src/control/native.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import {
  type MonitoringSnapshot,
  STATUS_MAX_AGE_MS,
  STATUS_MAX_BYTES,
  STATUS_MAX_ITEMS,
} from '../src/monitoring/schema.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import { nativeProvider } from '../src/runtime/provider.ts';
import { initialTurnOptions, readSelection } from '../src/runtime/selection.ts';
import { NativeTurnOptionsSchema } from '../src/runtime/selectionSchema.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import type { ChatMessage, Session } from '../src/types.ts';
import { VERSION } from '../src/util/version.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

function liveMonitoringSnapshot(rcPrefix: string): MonitoringSnapshot {
  const now = new Date().toISOString();
  return {
    protocol: 1,
    version: VERSION,
    generation: crypto.randomUUID(),
    sequence: 1,
    pid: process.pid,
    rcPrefix,
    scope: 'managed',
    observedAt: now,
    generatedAt: now,
    refreshDurationMs: 1,
    maxAgeMs: STATUS_MAX_AGE_MS,
    limits: { items: STATUS_MAX_ITEMS, bytes: STATUS_MAX_BYTES },
    idleSleep: {
      enabled: false,
      idleAfterMinutes: 60,
      minAwakePerProfile: 1,
      checkIntervalSeconds: 60,
    },
    omitted: 0,
    sessions: [],
  };
}

function makeChatMessage(
  rcPrefix: string,
  target: Session,
  body: string,
  turnOptions?: ChatMessage['turnOptions'],
): ChatMessage {
  return {
    v: CHAT_GENERATION,
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    from: { kind: 'cli', source: 'stitchmux', machine: rcPrefix },
    to: managedPeer(rcPrefix, target),
    body,
    task: null,
    defer: false,
    onBehalfOf: null,
    notBefore: null,
    ...(turnOptions === undefined ? {} : { turnOptions }),
  };
}

test('antigravity version disk cache persists across memory resets and invalidates on binary change or failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-vcache-'));
  const bin = join(root, 'agy-counted');
  const countFile = join(root, 'count');
  const failBin = join(root, 'agy-flaky');
  const allowPass = join(root, 'allow-pass');
  const writeScript = (version: string, padding = '') => {
    writeFileSync(
      bin,
      `#!/bin/sh
n=0
[ -f "${countFile}" ] && n=$(cat "${countFile}")
echo $((n + 1)) > "${countFile}"
echo "${version}"${padding}
`,
      { mode: 0o700 },
    );
  };
  writeFileSync(
    failBin,
    `#!/bin/sh
if [ -f "${allowPass}" ]; then
  echo "1.5.18"
  exit 0
fi
exit 1
`,
    { mode: 0o700 },
  );

  try {
    writeScript('1.5.18');
    resetAntigravityVersionMemoryCache();
    expect(await readAntigravityVersion(bin)).toEqual({ ok: true, version: '1.5.18' });
    expect(readFileSync(countFile, 'utf8').trim()).toBe('1');

    // Simulates a fresh child process (e.g. `_run` worker): in-memory cache is empty, disk cache hits.
    resetAntigravityVersionMemoryCache();
    expect(await readAntigravityVersion(bin)).toEqual({ ok: true, version: '1.5.18' });
    expect(readFileSync(countFile, 'utf8').trim()).toBe('1');

    // Negative control A: upgrading the binary changes size/mtime and invalidates the disk cache.
    writeScript('1.5.19', ' # upgraded binary');
    const future = new Date(Date.now() + 5_000);
    utimesSync(bin, future, future);
    resetAntigravityVersionMemoryCache();
    expect(await readAntigravityVersion(bin)).toEqual({ ok: true, version: '1.5.19' });
    expect(readFileSync(countFile, 'utf8').trim()).toBe('2');

    // Negative control B: failed probes are never persisted to disk cache.
    resetAntigravityVersionMemoryCache();
    const failed = await readAntigravityVersion(failBin);
    expect(failed.ok).toBe(false);
    writeFileSync(allowPass, '1');
    resetAntigravityVersionMemoryCache();
    expect(await readAntigravityVersion(failBin)).toEqual({ ok: true, version: '1.5.18' });

    // ACP launch args omit `--sandbox` by default (full-access sessions), include it when requested,
    // and never include `--process-per-session`.
    const args = antigravityAcpArgs(['--data-dir', '/tmp/agy']);
    expect(args).toEqual(['acp', '--stdio', '--data-dir', '/tmp/agy']);
    expect(args).not.toContain('--sandbox');
    expect(args).not.toContain('--process-per-session');

    const sandboxedArgs = antigravityAcpArgs(['--data-dir', '/tmp/agy'], { sandbox: true });
    expect(sandboxedArgs).toEqual(['acp', '--stdio', '--sandbox', '--data-dir', '/tmp/agy']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ControlPublisher.upsertNativeSession serves session.get immediately and preserves unavailable negative controls', async () => {
  const f = antigravityFixture();
  const owner = new AntigravityOwner(f.m, f.session, async () => undefined);
  const publisher = new ControlPublisher(f.m);
  const server = createControlServer(f.m, publisher);
  const client = createControlClient({ socket: controlSocket(f.m) });
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);
    const target = managedPeer(f.m.rcPrefix, admitted);

    // Negative control A: while the daemon's publisher has no live snapshot yet, upsert is refused
    // and session.get still returns 503 UNAVAILABLE.
    expect(publisher.upsertNativeSession(f.m, admitted)).toBe(false);
    await expect(client['session.get']({ target })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      status: 503,
    });

    // Once the daemon has a live snapshot (with 0 sessions in it), session.get projects the live
    // native session on demand without waiting for the periodic observation tick.
    publisher.publish(f.m, liveMonitoringSnapshot(f.m.rcPrefix));
    const got = await client['session.get']({ target });
    expect(got.availability).toBe('live');
    expect(got.state).toBe('idle');
    expect(got.identity).toEqual(target);

    // Negative control B: once the owner stops (status.json is unavailable), upsert returns false
    // and a publisher that drops the session returns 503 UNAVAILABLE again.
    await owner.close();
    publisher.publish(f.m, liveMonitoringSnapshot(f.m.rcPrefix));
    expect(publisher.upsertNativeSession(f.m, admitted)).toBe(false);
    await expect(client['session.get']({ target })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      status: 503,
    });
  } finally {
    await client.close();
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
    await owner.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('selection.update succeeds immediately after terminal before delivery reaps pickup, and still refuses while busy or queued', async () => {
  const f = antigravityFixture();
  const owner = new AntigravityOwner(f.m, f.session, async () => undefined);
  const publisher = new ControlPublisher(f.m);
  let deliveryWakes = 0;
  const server = createControlServer(f.m, publisher, undefined, () => f.m, undefined, {
    wakeDelivery: () => {
      deliveryWakes++;
    },
  });
  const client = createControlClient({ socket: controlSocket(f.m) });
  try {
    await owner.open();
    const admitted = owner.identity;
    await appendSession(f.m, admitted);
    publisher.publish(f.m, liveMonitoringSnapshot(f.m.rcPrefix));
    expect(publisher.upsertNativeSession(f.m, admitted)).toBe(true);
    const target = managedPeer(f.m.rcPrefix, admitted);
    const key = managedPeerKey(target);

    // 1. Send turn 1 (slow controllable turn so we can test negative control while in-progress).
    const msg1 = makeChatMessage(
      f.m.rcPrefix,
      admitted,
      'HOLD_FOR_CANCEL',
      readSelection(f.m, admitted) ?? undefined,
    );
    appendMessage(f.m, msg1);
    const delivered1 = await deliverNativeRuntimePending(
      f.m,
      admitted,
      loadLedger(f.m),
      loadCursors(f.m),
      loadAckedIds(f.m),
      false,
    );
    expect(delivered1).toBe(1);
    expect(loadCursors(f.m).pickups[key]?.messageId).toBe(msg1.id);

    // Negative control A: while queued (before owner accepts), selection.update MUST refuse 409 NOT_IDLE.
    await expect(
      client['selection.update']({
        target,
        registrationGeneration: admitted.registrationGeneration ?? '',
        operationId: crypto.randomUUID(),
        expectedRevision: 0,
        options: {
          runtime: 'antigravity',
          model: { provider: 'antigravity', model: 'gemini-4-neon' },
          effort: 'low',
        },
      }),
    ).rejects.toMatchObject({ code: 'NOT_IDLE', status: 409 });

    // Tick owner to start turn 1 (`inProgress`).
    await owner.tick();
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.turn?.status).toBe('inProgress');

    // Negative control B: while turn is inProgress, selection.update MUST refuse 409 NOT_IDLE.
    await expect(
      client['selection.update']({
        target,
        registrationGeneration: admitted.registrationGeneration ?? '',
        operationId: crypto.randomUUID(),
        expectedRevision: 0,
        options: {
          runtime: 'antigravity',
          model: { provider: 'antigravity', model: 'gemini-4-neon' },
          effort: 'low',
        },
      }),
    ).rejects.toMatchObject({ code: 'NOT_IDLE', status: 409 });

    // Interrupt turn 1 so it transitions cleanly to terminal + idle WITHOUT running delivery reaping.
    const gen = readManagedRuntimeStatus(f.m, admitted).snapshot?.generation ?? '';
    const turn1Id = readManagedRuntimeStatus(f.m, admitted).snapshot?.turn?.id ?? '';
    const interruptReq = client['turn.interrupt']({ target, generation: gen, turnId: turn1Id });
    // Pump owner.tick() while turn.interrupt waits for the owner to acknowledge interrupt.json.
    for (let i = 0; i < 40; i++) {
      await owner.tick();
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (snap?.state === 'idle' && snap.turn?.status === 'interrupted') break;
      await Bun.sleep(25);
    }
    await interruptReq;
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.state).toBe('idle');
    // Confirm the stale pickup is STILL armed in chat-cursors.json (delivery has NOT run yet!).
    expect(loadCursors(f.m).pickups[key]?.messageId).toBe(msg1.id);
    expect(blockingInbound(f.m, admitted, Date.now())).toEqual([]);

    // Core regression assertion: selection.update MUST succeed immediately right after terminal!
    const updated = await client['selection.update']({
      target,
      registrationGeneration: admitted.registrationGeneration ?? '',
      operationId: crypto.randomUUID(),
      expectedRevision: 0,
      options: {
        runtime: 'antigravity',
        model: { provider: 'antigravity', model: 'gemini-4-neon' },
        effort: 'low',
      },
    });
    expect(updated.current.revision).toBe(1);
    expect(updated.current.options).toEqual({
      runtime: 'antigravity',
      model: { provider: 'antigravity', model: 'gemini-4-neon' },
      effort: 'low',
    });

    // waitControlSession also completes on the next fresh owner heartbeat (~1s),
    // even while the settled pickup is still in chat-cursors.json.
    const waitPromise = waitControlSession(
      f.m,
      publisher,
      target,
      4_000,
      AbortSignal.timeout(15_000),
    );
    await Bun.sleep(1_050);
    await owner.tick();
    publisher.upsertNativeSession(f.m, admitted);
    const waited = await waitPromise;
    expect(waited.outcome).toBe('interrupted');

    // Negative control C: sending a second due message via control API wakes delivery AND blocks
    // selection.update with 409 NOT_IDLE even though msg1's pickup is settled.
    const sent2 = await client['message.send']({
      messageId: crypto.randomUUID(),
      target,
      body: 'second turn after effort switch',
      communicationAuthorization,
    });
    expect(sent2.accepted).toBe(true);
    expect(deliveryWakes).toBe(1);
    expect(blockingInbound(f.m, admitted, Date.now()).map((m) => m.id)).toEqual([sent2.messageId]);
    await expect(
      client['selection.update']({
        target,
        registrationGeneration: admitted.registrationGeneration ?? '',
        operationId: crypto.randomUUID(),
        expectedRevision: 1,
        options: {
          runtime: 'antigravity',
          model: { provider: 'antigravity', model: 'gemini-4-neon' },
          effort: 'high',
        },
      }),
    ).rejects.toMatchObject({ code: 'NOT_IDLE', status: 409 });

    // A single delivery pass reaps msg1's settled pickup AND dispatches msg2 in the same pass!
    const delivered2 = await deliverNativeRuntimePending(
      f.m,
      admitted,
      loadLedger(f.m),
      loadCursors(f.m),
      loadAckedIds(f.m),
      false,
    );
    expect(delivered2).toBe(1);
    expect(loadCursors(f.m).pickups[key]?.messageId).toBe(sent2.messageId);
    expect(readRuntimeInput(f.m, admitted)?.messageId).toBe(sent2.messageId);

    // Run turn 2 and confirm the switched effort (`low`) took effect on the ACP session.
    await owner.tick();
    for (let i = 0; i < 60; i++) {
      const snap = readManagedRuntimeStatus(f.m, admitted).snapshot;
      if (snap?.state === 'idle' && snap.turn?.status === 'completed') break;
      await Bun.sleep(25);
    }
    const snap2 = readManagedRuntimeStatus(f.m, admitted).snapshot;
    expect(snap2?.turn?.status).toBe('completed');
    expect(snap2?.nativeItems.find((item) => item.kind === 'assistant')?.text).toBe(
      'model=gemini-4-neon;effort=low;mode=default;images=0',
    );
  } finally {
    await client.close();
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
    await owner.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('modelSelection.effort at session.create applies directly on open and refuses unsupported efforts/runtimes', async () => {
  const f = antigravityFixture();
  const ownerSession: Session = {
    ...f.session,
    modelSelection: { provider: 'antigravity', model: 'gemini-4-neon', effort: 'low' },
  };
  const owner = new AntigravityOwner(f.m, ownerSession, async () => undefined);
  try {
    // 1. AntigravityOwner opens directly in effort='low' without needing selection.update.
    await owner.open();
    const admitted = owner.identity;
    expect(readSelection(f.m, admitted)?.options).toEqual({
      runtime: 'antigravity',
      model: { provider: 'antigravity', model: 'gemini-4-neon' },
      effort: 'low',
    });
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.nativeSelection?.options).toEqual({
      runtime: 'antigravity',
      model: { provider: 'antigravity', model: 'gemini-4-neon' },
      effort: 'low',
    });

    // 2. Session catalog on `gemini-4-neon` lacks efforts for `claude-opus-5-5`; validating an
    // effort for `claude-opus-5-5` falls back to the host probe and accepts `medium`.
    await appendSession(f.m, admitted);
    await writeAntigravityCatalog(
      f.m,
      admitted,
      [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'low',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      true,
    );
    await validateAntigravitySelection(
      f.m,
      { provider: 'antigravity', model: 'claude-opus-5-5', effort: 'medium' },
      AbortSignal.timeout(15_000),
    );

    // 3. Negative controls: unknown effort or model without thought_level refuses with UNSUPPORTED.
    await expect(
      validateAntigravitySelection(
        f.m,
        { provider: 'antigravity', model: 'gemini-4-neon', effort: 'ultra-fake' },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(
      validateAntigravitySelection(
        f.m,
        { provider: 'antigravity', model: 'gpt-oss-120b-medium', effort: 'low' },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    // Verify no ACP spawn ever used `--process-per-session`.
    const spawnLog = readFileSync(join(f.dir, 'acp-spawns.log'), 'utf8');
    expect(spawnLog).not.toContain('--process-per-session');

    // 4. Negative controls: opencode and custom refuse modelSelection.effort with UNSUPPORTED.
    await expect(
      createControlSession(
        f.m,
        {
          requestId: crypto.randomUUID(),
          name: 'oc-effort',
          workspace: f.workspace,
          runtime: 'opencode',
          modelSelection: { provider: 'openai', model: 'gpt-5', effort: 'low' },
        },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(
      createControlSession(
        f.m,
        {
          requestId: crypto.randomUUID(),
          name: 'custom-effort',
          workspace: f.workspace,
          runtime: 'custom',
          modelSelection: { provider: 'local', model: 'm1', effort: 'low' },
        },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    // 5. initialTurnOptions preserves effort where supported and keeps `model` strict.
    const agyInitial = NativeTurnOptionsSchema.parse(
      initialTurnOptions(ownerSession, {
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'low',
      }),
    );
    expect(agyInitial).toEqual({
      runtime: 'antigravity',
      model: { provider: 'antigravity', model: 'gemini-4-neon' },
      effort: 'low',
    });
    const agyNoEffort = NativeTurnOptionsSchema.parse(
      initialTurnOptions(f.session, { provider: 'antigravity', model: 'gemini-4-neon' }),
    );
    expect(agyNoEffort).toEqual({
      runtime: 'antigravity',
      model: { provider: 'antigravity', model: 'gemini-4-neon' },
    });

    // 6. Claude host catalog effort validation positive & negative controls.
    const claudeUuid = crypto.randomUUID();
    const claudeSession: Session = {
      ...f.session,
      name: 'claude-1',
      agent: 'claude',
      runtime: 'native',
      uuid: claudeUuid,
      registrationGeneration: crypto.randomUUID(),
      nativeSession: { runtime: 'claude', id: claudeUuid, version: '2.0.0' },
    };
    mkdirSync(f.m.projectsDir, { recursive: true });
    await appendSession(f.m, claudeSession);
    await writeClaudeCatalog(f.m, claudeSession, [
      {
        provider: 'claude',
        id: 'sonnet',
        model: 'sonnet',
        displayName: 'Sonnet',
        description: '',
        hidden: false,
        isDefault: true,
        inputModalities: ['text', 'image'],
        serviceTiers: [],
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }],
      },
    ]);
    await expect(
      validateClaudeSelection(
        f.m,
        { provider: 'claude', model: 'sonnet', effort: 'high' },
        AbortSignal.timeout(15_000),
      ),
    ).resolves.toBeUndefined();
    await expect(
      validateClaudeSelection(
        f.m,
        { provider: 'claude', model: 'sonnet', effort: 'ultra-fake' },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toThrow(/does not offer the requested effort/);

    // Sanity check host catalog read succeeds without `--process-per-session`.
    const hostModels = await readAntigravityModels(
      f.m,
      { runtime: 'antigravity', cursor: null, limit: 64, includeHidden: false },
      undefined,
      AbortSignal.timeout(15_000),
    );
    expect(hostModels.data.length).toBe(3);

    // 7. A stopped Antigravity session with an outdated models.json must not shadow the fresh host catalog.
    await owner.close();
    await writeAntigravityCatalog(
      f.m,
      f.session,
      [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      ],
      true,
    );
    await expect(
      validateAntigravitySelection(
        f.m,
        { provider: 'antigravity', model: 'claude-opus-5-5' },
        AbortSignal.timeout(15_000),
      ),
    ).resolves.toBeUndefined();

    // Even after the cached host catalog is gone/expired, the stopped session's outdated models.json
    // must not skip `probeAntigravityHostModels`.
    rmSync(join(f.m.stateDir, 'native-runtime', 'antigravity-host-models.json'), { force: true });
    const spawnsBefore = readFileSync(join(f.dir, 'acp-spawns.log'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean).length;
    await expect(
      validateAntigravitySelection(
        f.m,
        { provider: 'antigravity', model: 'claude-opus-5-5' },
        AbortSignal.timeout(15_000),
      ),
    ).resolves.toBeUndefined();
    const spawnsAfter = readFileSync(join(f.dir, 'acp-spawns.log'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean).length;
    expect(spawnsAfter).toBeGreaterThan(spawnsBefore);
  } finally {
    await owner.close().catch(() => undefined);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity ACP omits --sandbox for unsandboxed full-access sessions and preserves it for sandboxed/delegated sessions', () => {
  const f = antigravityFixture();
  try {
    const baseInput = {
      m: f.m,
      session: f.session,
      executable: f.m.antigravityBin ?? '/usr/bin/agy',
      dirFlags: [] as readonly string[],
      dataDir: f.m.antigravityDataDir ?? f.dir,
      extraEnv: {},
      resolveFile: async () => new Uint8Array(),
    };
    const fullAccess = buildAntigravityDriverConfig({
      ...baseInput,
      delegated: null,
      sandboxProfile: undefined,
    });
    expect(fullAccess.args).toEqual(['acp', '--stdio']);
    const providerArgv = nativeProvider('antigravity').buildArgv(
      f.session,
      f.m,
      baseInput.executable,
      false,
    );
    expect(providerArgv.slice(0, 3)).toEqual([baseInput.executable, 'acp', '--stdio']);
    expect(providerArgv).not.toContain('--sandbox');

    const sandboxed = buildAntigravityDriverConfig({
      ...baseInput,
      delegated: null,
      sandboxProfile: 'workspace-strict',
    });
    expect(sandboxed.args).toEqual(['acp', '--stdio', '--sandbox']);
    expect(
      nativeProvider('antigravity').buildArgv(
        { ...f.session, sandbox: 'workspace-strict' },
        f.m,
        baseInput.executable,
        false,
      ),
    ).toContain('--sandbox');

    const delegated = buildAntigravityDriverConfig({
      ...baseInput,
      delegated: {
        includeDefaultCustomizations: false,
        sandboxProfile: 'workspace-readonly',
      },
      sandboxProfile: undefined,
    });
    expect(delegated.args).toEqual([
      'acp',
      '--stdio',
      '--sandbox',
      '--include-default-customizations=false',
    ]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
