import { expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcpDriver } from 'stitchkit/agent-executor/acp';
import { createStubAcpSession } from 'stitchkit/agent-executor/testing';
import {
  buildAntigravityDriverConfig,
  configuredAntigravityAcpMode,
} from '../src/agent/antigravity/acpMeta.ts';
import {
  readAntigravityModels,
  retiredModelRefusal,
  validateAntigravitySelection,
  writeAntigravityCatalog,
} from '../src/agent/antigravity/catalog.ts';
import {
  AntigravityOwner,
  isRetryableAntigravityResumeTimeout,
} from '../src/agent/antigravity/owner.ts';
import {
  antigravityAcpArgs,
  readAntigravityVersion,
  resetAntigravityVersionMemoryCache,
} from '../src/agent/antigravity/preflight.ts';
import {
  formatAntigravityRuntimeFailure,
  isTransientAntigravityOpenFailure,
  runAntigravityProcess,
  SIGN_IN_GRACE_MS,
  signInMayYetReturn,
} from '../src/agent/antigravity/process.ts';
import {
  validateClaudeSelection,
  writeClaudeCatalog,
} from '../src/agent/claude/native/catalog.ts';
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
import { ManagedRuntimeExit } from '../src/runtime/exit.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import { nativeProvider } from '../src/runtime/provider.ts';
import { initialTurnOptions, readSelection } from '../src/runtime/selection.ts';
import { NativeTurnOptionsSchema } from '../src/runtime/selectionSchema.ts';
import { writeRuntimeMode } from '../src/runtime/sessionMode.ts';
import { readManagedRuntimeStatus } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import type { ChatMessage, Session } from '../src/types.ts';
import { VERSION } from '../src/util/version.ts';
import { communicationAuthorization } from './communication-fixture.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { instance, standIn } from './helpers/present.ts';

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
    expect(await readAntigravityVersion(failBin)).toEqual({
      ok: true,
      version: '1.5.18',
    });

    // ACP launch args omit `--sandbox` by default (full-access sessions), include it when requested,
    // and never include `--process-per-session`.
    const args = antigravityAcpArgs(['--data-dir', '/tmp/agy']);
    expect(args).toEqual(['acp', '--stdio', '--data-dir', '/tmp/agy']);
    expect(args).not.toContain('--sandbox');
    expect(args).not.toContain('--process-per-session');

    const sandboxedArgs = antigravityAcpArgs(['--data-dir', '/tmp/agy'], {
      sandbox: true,
    });
    expect(sandboxedArgs).toEqual([
      'acp',
      '--stdio',
      '--sandbox',
      '--data-dir',
      '/tmp/agy',
    ]);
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
    expect(readManagedRuntimeStatus(f.m, admitted).snapshot?.turn?.status).toBe(
      'inProgress',
    );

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
    const interruptReq = client['turn.interrupt']({
      target,
      generation: gen,
      turnId: turn1Id,
    });
    // Pump owner.tick() while turn.interrupt waits for the owner to acknowledge interrupt.json.
    for (let i = 0; i < 400; i++) {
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
    const wakesBeforeSend2 = deliveryWakes;
    expect(wakesBeforeSend2).toBe(1);
    const sent2 = await client['message.send']({
      messageId: crypto.randomUUID(),
      target,
      body: 'second turn after effort switch',
      communicationAuthorization,
    });
    expect(sent2.accepted).toBe(true);
    expect(deliveryWakes).toBe(wakesBeforeSend2 + 1);
    expect(blockingInbound(f.m, admitted, Date.now()).map((m) => m.id)).toEqual([
      sent2.messageId,
    ]);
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
    for (let i = 0; i < 400; i++) {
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
    expect(
      readManagedRuntimeStatus(f.m, admitted).snapshot?.nativeSelection?.options,
    ).toEqual({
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
    rmSync(join(f.m.stateDir, 'native-runtime', 'antigravity-host-models.json'), {
      force: true,
    });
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
      dirFlags: [],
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

test('buildAntigravityDriverConfig inherits session/machine permissionMode, prioritizes savedMode, and keeps delegated fail-closed', async () => {
  const f = antigravityFixture();
  try {
    const generation = crypto.randomUUID();
    const session: Session = { ...f.session, registrationGeneration: generation };
    const makeCfg = (overrides: {
      m?: Partial<typeof f.m>;
      session?: Partial<Session>;
      delegated?: Parameters<typeof buildAntigravityDriverConfig>[0]['delegated'];
    }) =>
      buildAntigravityDriverConfig({
        m: { ...f.m, ...overrides.m },
        session: { ...session, ...overrides.session },
        executable: f.m.antigravityBin ?? '/usr/bin/agy',
        dirFlags: [],
        dataDir: f.m.antigravityDataDir ?? f.dir,
        extraEnv: {},
        delegated: overrides.delegated ?? null,
        sandboxProfile: undefined,
        resolveFile: async () => new Uint8Array(),
      });

    // Unconfigured machine default ('auto') and non-ACP modes stay on ACP default (mode: undefined).
    expect(makeCfg({ m: { permissionMode: 'auto' } }).mode).toBeUndefined();
    expect(makeCfg({ m: { permissionMode: 'manual' } }).mode).toBeUndefined();
    expect(makeCfg({ m: { permissionMode: 'dontAsk' } }).mode).toBeUndefined();

    // Positive control: machine permissionMode maps onto ACP mode when no savedMode exists.
    expect(makeCfg({ m: { permissionMode: 'bypassPermissions' } }).mode).toBe('auto');
    expect(makeCfg({ m: { permissionMode: 'acceptEdits' } }).mode).toBe('accept-edits');
    expect(makeCfg({ m: { permissionMode: 'plan' } }).mode).toBe('plan');

    // Positive control: per-session permissionMode overrides machine default (both up and down).
    expect(
      makeCfg({
        m: { permissionMode: 'bypassPermissions' },
        session: { permissionMode: 'plan' },
      }).mode,
    ).toBe('plan');
    expect(
      makeCfg({
        m: { permissionMode: 'bypassPermissions' },
        session: { permissionMode: 'manual' },
      }).mode,
    ).toBeUndefined();
    expect(
      makeCfg({
        m: { permissionMode: 'auto' },
        session: { permissionMode: 'bypassPermissions' },
      }).mode,
    ).toBe('auto');

    // Priority: a completed savedMode for the current generation overrides session & machine defaults.
    await writeRuntimeMode(f.m, session, {
      operationId: crypto.randomUUID(),
      generation,
      mode: 'acceptEdits',
      phase: 'complete',
      reason: null,
    });
    expect(
      makeCfg({
        m: { permissionMode: 'bypassPermissions' },
        session: { permissionMode: 'plan' },
      }).mode,
    ).toBe('accept-edits');

    // Priority (downgrade): an explicit savedMode of 'default' prevents re-escalation to machine bypassPermissions.
    await writeRuntimeMode(f.m, session, {
      operationId: crypto.randomUUID(),
      generation,
      mode: 'default',
      phase: 'complete',
      reason: null,
    });
    expect(makeCfg({ m: { permissionMode: 'bypassPermissions' } }).mode).toBe('default');

    // Stale generation savedMode is ignored and falls back to configured mode.
    await writeRuntimeMode(f.m, session, {
      operationId: crypto.randomUUID(),
      generation: crypto.randomUUID(),
      mode: 'plan',
      phase: 'complete',
      reason: null,
    });
    expect(makeCfg({ m: { permissionMode: 'bypassPermissions' } }).mode).toBe('auto');

    // Negative control: delegated read-only sessions stay fail-closed even when machine, session,
    // and savedMode all request bypassPermissions.
    await writeRuntimeMode(f.m, session, {
      operationId: crypto.randomUUID(),
      generation,
      mode: 'bypassPermissions',
      phase: 'complete',
      reason: null,
    });
    expect(
      makeCfg({
        m: { permissionMode: 'bypassPermissions' },
        session: { permissionMode: 'bypassPermissions' },
        delegated: {
          includeDefaultCustomizations: false,
          sandboxProfile: 'workspace-readonly',
        },
      }).mode,
    ).toBeUndefined();

    // Negative control: root daemon without allowEscalatedUnderRoot refuses bypassPermissions escalation.
    expect(
      configuredAntigravityAcpMode('bypassPermissions', true, false),
    ).toBeUndefined();
    expect(configuredAntigravityAcpMode('bypassPermissions', true, true)).toBe('auto');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner retries once on session/resume timeout, stays fail-closed on non-timeout or exhausted retries, and surfaces concise lifecycle errors', async () => {
  const f = antigravityFixture();
  try {
    const threadId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const resumedSession: Session = {
      ...f.session,
      registrationGeneration: generation,
      nativeSession: { runtime: 'antigravity', id: threadId, version: '1.5.27' },
    };

    const cfg = buildAntigravityDriverConfig({
      m: f.m,
      session: resumedSession,
      executable: f.m.antigravityBin ?? '/usr/bin/agy',
      dirFlags: [],
      dataDir: f.m.antigravityDataDir ?? f.dir,
      extraEnv: {},
      delegated: null,
      sandboxProfile: undefined,
      resolveFile: async () => new Uint8Array(),
    });
    expect(cfg.requestTimeoutMs).toBe(60_000);

    // Helper classification: local ACP open/resume timeouts are retryable; others are not.
    expect(
      isRetryableAntigravityResumeTimeout(
        new Error('session/resume had no answer within 60000 ms'),
      ),
    ).toBe(true);
    expect(
      isRetryableAntigravityResumeTimeout(
        new Error('session/load had no answer within 60000 ms'),
      ),
    ).toBe(true);
    expect(isRetryableAntigravityResumeTimeout(new Error('You are not logged in'))).toBe(
      false,
    );
    expect(
      isRetryableAntigravityResumeTimeout(new DOMException('Aborted', 'AbortError')),
    ).toBe(false);

    // Positive control: first session/resume timeout retries once with a fresh ACP open and succeeds.
    let positiveAttempts = 0;
    const positiveReported: unknown[] = [];
    const stubSession = createStubAcpSession({
      nativeThreadId: threadId,
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
        { id: 'mode', category: 'mode', currentValue: 'default', options: [] },
      ],
    });
    const retryOnceDriver = () =>
      standIn<AcpDriver>({
        open: async () => {
          positiveAttempts += 1;
          if (positiveAttempts === 1) {
            throw new Error('session/resume had no answer within 60000 ms');
          }
          return stubSession;
        },
      });

    const ownerOk = new AntigravityOwner(
      f.m,
      resumedSession,
      async (err) => {
        positiveReported.push(err);
      },
      retryOnceDriver,
      100,
      0,
    );
    await ownerOk.open();
    try {
      expect(positiveAttempts).toBe(2);
      expect(positiveReported).toHaveLength(1);
      expect(readManagedRuntimeStatus(f.m, ownerOk.identity).snapshot?.state).toBe(
        'idle',
      );
    } finally {
      await ownerOk.close();
    }

    // Negative control 1: two consecutive session/resume timeouts stop at 2 attempts and throw.
    let exhaustedAttempts = 0;
    const alwaysTimeoutDriver = () =>
      standIn<AcpDriver>({
        open: async () => {
          exhaustedAttempts += 1;
          throw new Error('session/resume had no answer within 60000 ms');
        },
      });
    const ownerFail = new AntigravityOwner(
      f.m,
      resumedSession,
      async () => undefined,
      alwaysTimeoutDriver,
      100,
      0,
    );
    await expect(ownerFail.open()).rejects.toThrow(
      'session/resume had no answer within 60000 ms',
    );
    expect(exhaustedAttempts).toBe(2);

    // Negative control 2: non-timeout failures and fresh session/new opens do NOT retry.
    let authAttempts = 0;
    const authFailDriver = () =>
      standIn<AcpDriver>({
        open: async () => {
          authAttempts += 1;
          throw new Error('You are not logged into Antigravity');
        },
      });
    const ownerAuth = new AntigravityOwner(
      f.m,
      resumedSession,
      async () => undefined,
      authFailDriver,
      100,
      0,
    );
    await expect(ownerAuth.open()).rejects.toThrow('You are not logged into Antigravity');
    expect(authAttempts).toBe(1);

    let freshAttempts = 0;
    const freshTimeoutDriver = () =>
      standIn<AcpDriver>({
        open: async () => {
          freshAttempts += 1;
          throw new Error('initialize had no answer within 60000 ms');
        },
      });
    const freshSession: Session = {
      ...f.session,
      registrationGeneration: generation,
      nativeSession: undefined,
    };
    const ownerFresh = new AntigravityOwner(
      f.m,
      freshSession,
      async () => undefined,
      freshTimeoutDriver,
      100,
      0,
    );
    await expect(ownerFresh.open()).rejects.toThrow(
      'initialize had no answer within 60000 ms',
    );
    expect(freshAttempts).toBe(1);

    // Lifecycle failure formatting: surfaces concise cause, scrubs secrets/paths, keeps log pointer.
    const formattedTimeout = formatAntigravityRuntimeFailure(
      'agent-a',
      new Error('session/resume had no answer within 60000 ms\n    at stack:1:1'),
    );
    expect(formattedTimeout).toBe(
      'Antigravity runtime failed: session/resume had no answer within 60000 ms (run `stitchmux logs agent-a` for details)',
    );
    const leaked = ['Bearer secret-tok', 'en-12345 at /Users/', 'u/file.json'].join('');
    const formattedSecret = formatAntigravityRuntimeFailure('agent-a', new Error(leaked));
    expect(formattedSecret).not.toContain('secret-token-12345');
    expect(formattedSecret).not.toContain(['/Users/', 'u/file.json'].join(''));
    expect(formattedSecret).toContain('[REDACTED]');
    expect(formattedSecret).toContain('stitchmux logs agent-a');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('AntigravityOwner falls back once to --dangerously-skip-permissions + accept-edits when ACP omits auto mode, and stays fail-closed for delegated/sandboxed configs', async () => {
  const f = antigravityFixture();
  try {
    const generation = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const seenConfigs: Array<{ mode: string | undefined; args: readonly string[] }> = [];
    const fallbackDriver: ConstructorParameters<typeof AntigravityOwner>[3] = (cfg) => {
      seenConfigs.push({ mode: cfg.mode, args: [...(cfg.args ?? [])] });
      return standIn<AcpDriver>({
        open: async () => {
          if (cfg.mode === 'auto') {
            throw new Error(
              "The ACP agent's mode option has no value auto (offered: default, accept-edits, plan)",
            );
          }
          return createStubAcpSession({
            nativeThreadId: threadId,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
              {
                id: 'mode',
                category: 'mode',
                currentValue: cfg.mode ?? 'default',
                options: [
                  { value: 'default', name: 'Default' },
                  { value: 'accept-edits', name: 'Accept edits' },
                  { value: 'plan', name: 'Plan' },
                ],
              },
            ],
          });
        },
      });
    };

    const bypassMachine = {
      ...f.m,
      permissionMode: 'bypassPermissions' as const,
      allowEscalatedUnderRoot: true,
    };
    const freshSession: Session = {
      ...f.session,
      registrationGeneration: generation,
      nativeSession: undefined,
    };
    const owner = new AntigravityOwner(
      bypassMachine,
      freshSession,
      async () => undefined,
      fallbackDriver,
      100,
      0,
    );
    await owner.open();
    await owner.close();
    expect(seenConfigs).toHaveLength(2);
    expect(seenConfigs[0]?.mode).toBe('auto');
    expect(seenConfigs[0]?.args).not.toContain('--dangerously-skip-permissions');
    expect(seenConfigs[1]?.mode).toBe('accept-edits');
    expect(seenConfigs[1]?.args).toContain('--dangerously-skip-permissions');

    // Negative control: delegated or sandboxed configs NEVER accept dangerouslySkipPermissions or modeOverride.
    const delegatedCfg = buildAntigravityDriverConfig({
      m: bypassMachine,
      session: freshSession,
      executable: f.m.antigravityBin ?? '/usr/bin/agy',
      dirFlags: [],
      dataDir: f.m.antigravityDataDir ?? f.dir,
      extraEnv: {},
      delegated: {
        includeDefaultCustomizations: false,
        sandboxProfile: 'workspace-readonly',
      },
      sandboxProfile: undefined,
      modeOverride: 'accept-edits',
      dangerouslySkipPermissions: true,
      resolveFile: async () => new Uint8Array(),
    });
    expect(delegatedCfg.mode).toBeUndefined();
    expect(delegatedCfg.args).not.toContain('--dangerously-skip-permissions');
    expect(delegatedCfg.args).toContain('--sandbox');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('runAntigravityProcess turns offline missing-model ACP resume into retryable ManagedRuntimeExit, while keeping fresh bootstrap and refusals fatal', async () => {
  // Pure classifier: positive controls (offline catalog loss, resume timeout, transient DNS).
  expect(
    isTransientAntigravityOpenFailure(new Error('The ACP agent offers no model option')),
  ).toBe(true);
  expect(
    isTransientAntigravityOpenFailure(
      new Error('session/resume had no answer within 60000 ms'),
    ),
  ).toBe(true);
  expect(
    isTransientAntigravityOpenFailure(
      new Error('dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host'),
    ),
  ).toBe(true);
  expect(
    isTransientAntigravityOpenFailure(new Error('getaddrinfo ENOTFOUND example.com')),
  ).toBe(true);

  // Pure classifier: negative controls (retired model refusal, unsupported mode, auth, fatal causes).
  const retired = retiredModelRefusal(
    new Error(
      "The ACP agent's model option has no value old-model (offered: gemini-4-neon)",
    ),
  );
  expect(retired).not.toBeNull();
  expect(isTransientAntigravityOpenFailure(retired)).toBe(false);
  expect(
    isTransientAntigravityOpenFailure(
      new Error(
        "The ACP agent's model option has no value old-model (offered: gemini-4-neon)",
      ),
    ),
  ).toBe(false);
  expect(
    isTransientAntigravityOpenFailure(
      new Error("The ACP agent's mode option has no value auto (offered: default, plan)"),
    ),
  ).toBe(false);
  expect(
    isTransientAntigravityOpenFailure(new Error('You are not logged into Antigravity')),
  ).toBe(false);
  expect(isTransientAntigravityOpenFailure(new Error('SUBSCRIPTION_REQUIRED'))).toBe(
    false,
  );

  // Real ACP subprocess fixture: simulates `agy acp` offline omitting `configOptions` model option.
  const f = antigravityFixture();
  try {
    const offlineAgy = join(f.dir, 'offline-agy');
    writeFileSync(
      offlineAgy,
      `#!/usr/bin/env bun
if (process.argv.includes('--version')) {
  console.log('1.5.30');
  process.exit(0);
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf('\\n');
    if (nl < 0) break;
    const raw = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {}, close: {} } },
          agentInfo: { name: 'Offline ACP', version: '1.5.30' },
        },
      }) + '\\n');
    } else if (msg.method === 'session/resume' || msg.method === 'session/load') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { configOptions: [] },
      }) + '\\n');
    } else if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { sessionId: '22222222-2222-4222-8222-222222222222', configOptions: [] },
      }) + '\\n');
    } else if (msg.method === 'session/close') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    }
  }
});
`,
    );
    chmodSync(offlineAgy, 0o755);
    const offlineMachine = { ...f.m, antigravityBin: offlineAgy };
    const modelSelection = { provider: 'antigravity', model: 'gemini-4-neon' } as const;

    // Positive control: already-admitted session resuming offline yields ManagedRuntimeExit for supervisor backoff.
    const resumedErr = await runAntigravityProcess(offlineMachine, {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity',
        id: '11111111-1111-4111-8111-111111111111',
        version: '1.5.30',
      },
      modelSelection,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(resumedErr).toBeInstanceOf(ManagedRuntimeExit);
    expect(instance(resumedErr, Error).message).toContain(
      'The ACP agent offers no model option',
    );

    // Negative control: fresh session bootstrap (`promote` supplied) stays fatal Error so create fails fast.
    const bootstrapErr = await runAntigravityProcess(
      offlineMachine,
      {
        ...f.session,
        nativeSession: undefined,
        modelSelection,
      },
      async (session) => session,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(bootstrapErr).toBeInstanceOf(Error);
    expect(bootstrapErr).not.toBeInstanceOf(ManagedRuntimeExit);
    expect(instance(bootstrapErr, Error).message).toContain(
      'The ACP agent offers no model option',
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a resume refused for want of a sign-in is tried again for a while, and a missing sign-in is final after it', async () => {
  const refusal = new Error(
    'ACP session/resume failed (Authentication required) and fallback session/load also failed (Authentication required)',
  );
  const one = { name: 'grace', registrationGeneration: 'one' };
  expect(signInMayYetReturn(one, refusal, 1_000)).toBe(true);
  expect(signInMayYetReturn(one, refusal, 1_000 + SIGN_IN_GRACE_MS - 1)).toBe(true);
  expect(signInMayYetReturn(one, refusal, 1_000 + SIGN_IN_GRACE_MS)).toBe(false);
  // Another refusal, and one that says something else, have a clock of their own or none.
  expect(signInMayYetReturn(one, refusal, 1_001 + SIGN_IN_GRACE_MS)).toBe(true);
  expect(signInMayYetReturn(one, new Error('SUBSCRIPTION_REQUIRED'), 1_000)).toBe(false);

  const f = antigravityFixture();
  try {
    const signedOut = join(f.dir, 'signed-out-agy');
    writeFileSync(
      signedOut,
      `#!/usr/bin/env bun
if (process.argv.includes('--version')) {
  console.log('1.5.30');
  process.exit(0);
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf('\\n');
    if (nl < 0) break;
    const raw = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    const answer = msg.method === 'initialize'
      ? { result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {}, close: {} } },
          agentInfo: { name: 'Signed-out ACP', version: '1.5.30' },
        } }
      : { error: { code: -32000, message: 'Authentication required' } };
    if (msg.id !== undefined)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...answer }) + '\\n');
  }
});
`,
    );
    chmodSync(signedOut, 0o755);
    const machine = { ...f.m, antigravityBin: signedOut };
    const outcome = (
      nativeSession: typeof f.session.nativeSession,
      promote?: (session: typeof f.session) => Promise<typeof f.session>,
    ) =>
      runAntigravityProcess(machine, { ...f.session, nativeSession }, promote).then(
        () => null,
        (error: unknown) => error,
      );
    const resumed = await outcome({
      runtime: 'antigravity',
      id: '11111111-1111-4111-8111-111111111111',
      version: '1.5.30',
    });
    expect(resumed).toBeInstanceOf(ManagedRuntimeExit);
    expect(instance(resumed, Error).message).toContain('Authentication required');

    // A new session has a person waiting for the answer: it is told at once.
    const created = await outcome(undefined, async (session) => session);
    expect(created).toBeInstanceOf(Error);
    expect(created).not.toBeInstanceOf(ManagedRuntimeExit);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
