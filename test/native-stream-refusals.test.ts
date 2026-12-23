import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AppError } from 'stitchkit/contract';
import { ApiError, StreamLineLimitError, StreamTruncatedLineError } from 'stitchkit/http';
import { z } from 'zod';
import { readClaudeCommands } from '../src/agent/claude/native/commands.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { streamRefusal } from '../src/commands/controlNativeStream.ts';
import { lifecycleBlockPath } from '../src/config/paths.ts';
import { ContentProducer } from '../src/content/producer.ts';
import {
  isContentDirWatchEvent,
  isStatusFileWatchEvent,
  subscribeContent,
} from '../src/content/read.ts';
import { contentPath } from '../src/content/store.ts';
import { readNativeHistory } from '../src/context/service.ts';
import { readControlMcpServers } from '../src/control/command.ts';
import { compactControlContext, readControlHistory } from '../src/control/context.ts';
import { forkControlSession } from '../src/control/fork.ts';
import { isGrantsWatchEvent } from '../src/control/grants/streams.ts';
import { readControlModels } from '../src/control/models.ts';
import { readControlNative, subscribeControlNative } from '../src/control/nativeFeed.ts';
import {
  readControlPermission,
  updateControlPermission,
} from '../src/control/permission.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlModelsReadSchema } from '../src/control/schema/model.ts';
import {
  encodeControlNativeStreamCursor,
  NativeStreamFrameUnrepresentable,
  readControlNativeStreamCursor,
} from '../src/control/schema/nativeStreamWire.ts';
import { refusals } from '../src/control/schema/refusals.ts';
import { requireNativeIdle } from '../src/control/selection.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { stopDelegationRequest } from '../src/delegation/stopRecord.ts';
import { requestRuntimeInterrupt } from '../src/runtime/interrupt.ts';
import { defineMailbox } from '../src/runtime/mailbox.ts';
import { requestRuntimeMcp } from '../src/runtime/mcpControl.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import type { ManagedRuntimeSnapshot } from '../src/runtime/schema.ts';
import { requestRuntimeMode } from '../src/runtime/sessionMode.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { sessionBlock, writeLifecycleBlock } from '../src/session/lifecycleBlocks.ts';
import { appendSession, writeSessionsUnlocked } from '../src/session/registry.ts';
import { type SleepRecord, SleepRecordSchema } from '../src/session/sleep/schema.ts';
import { writeSleep } from '../src/session/sleep/store.ts';
import { requireSteeringTurn } from '../src/steering/preflight.ts';
import { SteeringInputSchema } from '../src/steering/schema.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

function sleepRecord(
  m: MachineConfig,
  s: Session,
  phase: SleepRecord['phase'],
): SleepRecord {
  const now = new Date().toISOString();
  const target = managedPeer(m.rcPrefix, s);
  return SleepRecordSchema.parse({
    target,
    registrationGeneration: s.registrationGeneration,
    operationId: randomUUID(),
    phase,
    updatedAt: now,
    proof: {
      target,
      registrationGeneration: s.registrationGeneration,
      revision: 'a'.repeat(64),
      generation: null,
      eligible: true,
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      reason: null,
      observedAt: now,
      processes: [],
    },
  });
}

function liveSnapshot(
  m: MachineConfig,
  s: Session,
  overrides: Partial<ManagedRuntimeSnapshot> = {},
): ManagedRuntimeSnapshot {
  const now = Date.now();
  const generation = s.registrationGeneration ?? randomUUID();
  return {
    protocol: 1,
    provider: s.agent,
    machine: m.rcPrefix,
    session: s.name,
    threadId: s.uuid,
    generation,
    registrationGeneration: generation,
    ...(s.nativeSession === undefined ? {} : { nativeSession: s.nativeSession }),
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: '1.0.0',
    connected: true,
    state: 'idle',
    reason: null,
    observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
    turn: null,
    events: [],
    nativeSequence: 1,
    nativeItems: [],
    pendingRequests: [],
    nativeSelection: null,
    ...overrides,
  };
}

function makeNativeSession(
  root: string,
  overrides: Record<string, unknown> = {},
): Session {
  const agent =
    z
      .union([
        z.literal('custom'),
        z.literal('claude'),
        z.literal('codex'),
        z.literal('opencode'),
        z.literal('antigravity'),
      ])
      .optional()
      .parse(overrides.agent) ?? 'antigravity';
  const runtime =
    z
      .union([z.literal('tui'), z.literal('app-server'), z.literal('native')])
      .optional()
      .parse(overrides.runtime) ?? (agent === 'codex' ? 'app-server' : 'native');
  return makeSession({
    name: 'agent-a',
    dir: root,
    agent,
    runtime,
    uuid: randomUUID(),
    registrationGeneration: randomUUID(),
    ...(agent === 'codex'
      ? {}
      : { nativeSession: { runtime: agent, id: randomUUID(), version: '1.0.0' } }),
    ...overrides,
  });
}

async function publishContent(
  m: MachineConfig,
  s: Session,
  generation: string,
): Promise<void> {
  const producer = new ContentProducer(m, s, generation);
  try {
    producer.buffer.text('assistant', 'turn-1', 'item-1', 'hello', 'replace', true);
    producer.publish();
    await producer.writer.flushPending();
  } finally {
    await producer.close();
  }
}

async function catchAppError(fn: () => unknown): Promise<AppError> {
  try {
    await fn();
  } catch (error) {
    if (AppError.is(error)) return error;
    throw new Error(`expected AppError, got ${String(error)}`);
  }
  throw new Error('expected call to reject with AppError');
}

async function consumeFirst<T>(iterable: AsyncIterable<T>): Promise<T> {
  for await (const item of iterable) return item;
  throw new Error('stream ended without yielding');
}

async function runNativeStreamCli(
  stdin: string,
  configPath: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(['bun', 'src/cli.ts', 'control-native-stream'], {
    cwd: resolve('.'),
    stdin: new TextEncoder().encode(stdin),
    env: {
      ...process.env,
      STITCHMUX_CONFIG: configPath,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

describe('nativeFeed inactive session refusals', () => {
  test('sleeping session (with and without content.json) returns SESSION_SLEEPING instead of UNAVAILABLE', async () => {
    const root = shortTempDir('stitchmux-feed-sleep-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    await writeSleep(m, s, sleepRecord(m, s, 'sleeping'));
    const target = managedPeer(m.rcPrefix, s);

    // Without content.json
    const readNoContent = await catchAppError(() => readControlNative(m, target, null));
    expect(readNoContent).toMatchObject({
      code: 'SESSION_SLEEPING',
      status: 409,
      retryable: false,
    });
    const subNoContent = await catchAppError(() =>
      consumeFirst(subscribeControlNative(m, target, null, AbortSignal.timeout(5_000))),
    );
    expect(subNoContent).toMatchObject({
      code: 'SESSION_SLEEPING',
      status: 409,
      retryable: false,
    });

    // With content.json present on disk
    await publishContent(m, s, s.registrationGeneration ?? randomUUID());
    const readWithContent = await catchAppError(() => readControlNative(m, target, null));
    expect(readWithContent).toMatchObject({
      code: 'SESSION_SLEEPING',
      status: 409,
      retryable: false,
    });
    const subWithContent = await catchAppError(() =>
      consumeFirst(subscribeControlNative(m, target, null, AbortSignal.timeout(5_000))),
    );
    expect(subWithContent).toMatchObject({
      code: 'SESSION_SLEEPING',
      status: 409,
      retryable: false,
    });

    // Requested sleep phase also blocks start -> SESSION_SLEEPING
    await writeSleep(m, s, sleepRecord(m, s, 'requested'));
    const readRequested = await catchAppError(() => readControlNative(m, target, null));
    expect(readRequested).toMatchObject({
      code: 'SESSION_SLEEPING',
      status: 409,
      retryable: false,
    });
  });

  test('waking session remains transiently UNAVAILABLE (negative control)', async () => {
    const root = shortTempDir('stitchmux-feed-waking-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    await writeSleep(m, s, sleepRecord(m, s, 'waking'));
    const target = managedPeer(m.rcPrefix, s);

    const readErr = await catchAppError(() => readControlNative(m, target, null));
    expect(readErr).toMatchObject({
      code: 'UNAVAILABLE',
      status: 503,
      retryable: true,
    });
    const subErr = await catchAppError(() =>
      consumeFirst(subscribeControlNative(m, target, null, AbortSignal.timeout(5_000))),
    );
    expect(subErr).toMatchObject({
      code: 'UNAVAILABLE',
      status: 503,
      retryable: true,
    });
  });

  test('archived, current-version blocked (preceding sleep, no host-path leak), older-version blocked, corrupt block, and delegation-stopped sessions return exact refusals', async () => {
    const root = shortTempDir('stitchmux-feed-states-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });

    // 1. Archived session
    const archived = makeNativeSession(root, { name: 'agent-archived', archived: true });
    await appendSession(m, archived);
    await writeSleep(m, archived, sleepRecord(m, archived, 'sleeping'));
    const archivedRead = await catchAppError(() =>
      readControlNative(m, managedPeer(m.rcPrefix, archived), null),
    );
    expect(archivedRead).toMatchObject({
      code: 'ARCHIVED',
      status: 409,
      retryable: false,
    });
    const archivedSub = await catchAppError(() =>
      consumeFirst(
        subscribeControlNative(
          m,
          managedPeer(m.rcPrefix, archived),
          null,
          AbortSignal.timeout(5_000),
        ),
      ),
    );
    expect(archivedSub).toMatchObject({
      code: 'ARCHIVED',
      status: 409,
      retryable: false,
    });

    // 2. Current-version LifecycleBlock precedes sleep.json (failed wake rollback) and never leaks block.error
    const blocked = makeNativeSession(root, { name: 'agent-blocked' });
    await appendSession(m, blocked);
    await writeSleep(m, blocked, sleepRecord(m, blocked, 'sleeping'));
    await writeLifecycleBlock(
      m,
      sessionBlock(blocked, 'spawn /Users/user/private/secret.sock failed: EACCES'),
    );
    const blockedRead = await catchAppError(() =>
      readControlNative(m, managedPeer(m.rcPrefix, blocked), null),
    );
    expect(blockedRead).toMatchObject({
      code: 'SESSION_BLOCKED',
      status: 409,
      retryable: false,
      message: refusals.definitions.SESSION_BLOCKED.message,
    });
    expect(blockedRead.message).not.toContain('/Users/user/private/secret.sock');
    const blockedSub = await catchAppError(() =>
      consumeFirst(
        subscribeControlNative(
          m,
          managedPeer(m.rcPrefix, blocked),
          null,
          AbortSignal.timeout(5_000),
        ),
      ),
    );
    expect(blockedSub).toMatchObject({
      code: 'SESSION_BLOCKED',
      status: 409,
      retryable: false,
      message: refusals.definitions.SESSION_BLOCKED.message,
    });

    // 3. Older-version LifecycleBlock does not block -> falls through to SESSION_SLEEPING or UNAVAILABLE
    const oldBlocked = makeNativeSession(root, { name: 'agent-old-block' });
    await appendSession(m, oldBlocked);
    const oldBlockPath = lifecycleBlockPath(m, oldBlocked.name);
    mkdirSync(dirname(oldBlockPath), { recursive: true });
    writeFileSync(
      oldBlockPath,
      JSON.stringify({
        ...sessionBlock(oldBlocked, 'old failure'),
        version: '0.0.1',
      }),
    );
    const oldReadNoSleep = await catchAppError(() =>
      readControlNative(m, managedPeer(m.rcPrefix, oldBlocked), null),
    );
    expect(oldReadNoSleep).toMatchObject({
      code: 'UNAVAILABLE',
      status: 503,
      retryable: true,
    });
    await writeSleep(m, oldBlocked, sleepRecord(m, oldBlocked, 'sleeping'));
    const oldReadWithSleep = await catchAppError(() =>
      readControlNative(m, managedPeer(m.rcPrefix, oldBlocked), null),
    );
    expect(oldReadWithSleep).toMatchObject({
      code: 'SESSION_SLEEPING',
      status: 409,
      retryable: false,
    });

    // 4. Corrupt LifecycleBlock file is ignored instead of crashing with SyntaxError
    const corruptBlocked = makeNativeSession(root, { name: 'agent-corrupt-block' });
    await appendSession(m, corruptBlocked);
    await writeSleep(m, corruptBlocked, sleepRecord(m, corruptBlocked, 'sleeping'));
    const corruptBlockPath = lifecycleBlockPath(m, corruptBlocked.name);
    mkdirSync(dirname(corruptBlockPath), { recursive: true });
    writeFileSync(corruptBlockPath, '{not valid json');
    const corruptRead = await catchAppError(() =>
      readControlNative(m, managedPeer(m.rcPrefix, corruptBlocked), null),
    );
    expect(corruptRead).toMatchObject({
      code: 'SESSION_SLEEPING',
      status: 409,
      retryable: false,
    });

    // 5. Delegation-stopped session precedes LifecycleBlock and sleep
    const requestId = randomUUID();
    const delegated = makeNativeSession(root, {
      name: 'agent-delegated',
      delegation: {
        requestId,
        parent: {
          target: managedPeer(m.rcPrefix, blocked),
          registrationGeneration: blocked.registrationGeneration,
        },
        policy: {
          access: 'read-only',
          readScope: 'host',
          workspace: root,
          network: false,
        },
        policyDigest: 'b'.repeat(64),
      },
    });
    await appendSession(m, delegated);
    await writeSleep(m, delegated, sleepRecord(m, delegated, 'sleeping'));
    await writeLifecycleBlock(m, sessionBlock(delegated, 'blocked after stop'));
    stopDelegationRequest(m, requestId, randomUUID(), 'cancelled');
    const delegatedRead = await catchAppError(() =>
      readControlNative(m, managedPeer(m.rcPrefix, delegated), null),
    );
    expect(delegatedRead).toMatchObject({
      code: 'DELEGATION_REFUSED',
      status: 409,
      retryable: false,
    });
  });

  test('live stream transitioning to sleeping mid-stream closes promptly with SESSION_SLEEPING', async () => {
    const root = shortTempDir('stitchmux-feed-live-sleep-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    const snap = liveSnapshot(m, s);
    const writer = new ManagedRuntimeStatusWriter(m, s);
    await writer.write(snap);
    const producer = new ContentProducer(m, s, snap.generation);
    const abort = new AbortController();
    try {
      producer.buffer.text('assistant', 'turn-1', 'item-1', 'alive', 'replace', true);
      producer.publish();
      await producer.writer.flushPending();

      const target = managedPeer(m.rcPrefix, s);
      const iterator = subscribeControlNative(m, target, null, abort.signal)[
        Symbol.asyncIterator
      ]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value?.status).toBe('live');

      const nextErr = catchAppError(() => iterator.next());
      // Transition to sleeping: write sleep.json first (as real sleep does), then stop runtime
      await writeSleep(m, s, sleepRecord(m, s, 'sleeping'));
      const started = Date.now();
      await writer.write({ ...snap, providerPid: 2_147_483_647, connected: false });

      const err = await nextErr;
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(err).toMatchObject({
        code: 'SESSION_SLEEPING',
        status: 409,
        retryable: false,
      });
    } finally {
      abort.abort();
      await producer.close();
    }
  });

  test('sleep.json watcher wakes live stream immediately without status.json rewrite once provider exits', async () => {
    const root = shortTempDir('stitchmux-feed-sleep-watch-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    const sleeper = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });
    const snap = liveSnapshot(m, s, { providerPid: sleeper.pid });
    const writer = new ManagedRuntimeStatusWriter(m, s);
    await writer.write(snap);
    const producer = new ContentProducer(m, s, snap.generation);
    const abort = new AbortController();
    try {
      producer.buffer.text('assistant', 'turn-1', 'item-1', 'alive', 'replace', true);
      producer.publish();
      await producer.writer.flushPending();

      const target = managedPeer(m.rcPrefix, s);
      const iterator = subscribeControlNative(m, target, null, abort.signal)[
        Symbol.asyncIterator
      ]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value?.status).toBe('live');

      const nextErr = catchAppError(() => iterator.next());
      // Follow production sleep order (`sleepSession` writes `requested` before provider exit,
      // then `sleeping` after release without rewriting `status.json`). While the provider is
      // still alive, `requested` keeps the stream open; once it exits, even a delayed directory
      // watch batch arriving before `sleeping` lands still observes `requested` -> `SESSION_SLEEPING`
      // instead of a crash-like `producer-stopped`.
      await writeSleep(m, s, sleepRecord(m, s, 'requested'));
      expect(await Promise.race([nextErr, Bun.sleep(50).then(() => 'pending')])).toBe(
        'pending',
      );
      sleeper.kill('SIGKILL');
      await sleeper.exited;
      await writeSleep(m, s, sleepRecord(m, s, 'sleeping'));

      const err = await nextErr;
      expect(err).toMatchObject({
        code: 'SESSION_SLEEPING',
        status: 409,
        retryable: false,
      });
    } finally {
      abort.abort();
      try {
        sleeper.kill('SIGKILL');
      } catch {
        // already exited
      }
      await producer.close();
    }
  });

  test('provider exit without sleep.json still closes live stream with UNAVAILABLE producer-stopped', async () => {
    const root = shortTempDir('stitchmux-feed-crash-watch-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    const sleeper = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });
    const snap = liveSnapshot(m, s, { providerPid: sleeper.pid });
    await new ManagedRuntimeStatusWriter(m, s).write(snap);
    const producer = new ContentProducer(m, s, snap.generation);
    const abort = new AbortController();
    try {
      producer.buffer.text('assistant', 'turn-1', 'item-1', 'alive', 'replace', true);
      producer.publish();
      await producer.writer.flushPending();

      const iterator = subscribeControlNative(
        m,
        managedPeer(m.rcPrefix, s),
        null,
        abort.signal,
      )[Symbol.asyncIterator]();
      expect((await iterator.next()).value?.status).toBe('live');

      const nextErr = catchAppError(() => iterator.next());
      sleeper.kill('SIGKILL');
      await sleeper.exited;
      writeFileSync(`${contentPath(m, s)}.notice`, String(Date.now()));

      const err = await nextErr;
      expect(err).toMatchObject({
        code: 'UNAVAILABLE',
        status: 503,
        retryable: true,
      });
      expect(err?.message).toContain('producer-stopped');
    } finally {
      abort.abort();
      try {
        sleeper.kill('SIGKILL');
      } catch {
        // already exited
      }
      await producer.close();
    }
  });

  test('directory watcher predicates accept stitchkit atomic staging names and reject unrelated files', () => {
    const staging = '.stitchkit-0123456789abcdef01234567.tmp';
    expect(isContentDirWatchEvent(null, 'content.json')).toBe(true);
    expect(isContentDirWatchEvent('sleep.json', 'content.json')).toBe(true);
    expect(isContentDirWatchEvent('status.json', 'content.json')).toBe(true);
    expect(isContentDirWatchEvent('selection.json', 'content.json')).toBe(true);
    expect(isContentDirWatchEvent('content.json.notice', 'content.json')).toBe(true);
    expect(isContentDirWatchEvent(staging, 'content.json')).toBe(true);
    expect(isContentDirWatchEvent(Buffer.from(staging), 'content.json')).toBe(true);
    expect(isContentDirWatchEvent('other.json', 'content.json')).toBe(false);
    expect(isContentDirWatchEvent('.other.tmp', 'content.json')).toBe(false);

    expect(isStatusFileWatchEvent(null, 'agent.json')).toBe(true);
    expect(isStatusFileWatchEvent('agent.json', 'agent.json')).toBe(true);
    expect(isStatusFileWatchEvent(staging, 'agent.json')).toBe(true);
    expect(isStatusFileWatchEvent('other-agent.json', 'agent.json')).toBe(false);

    expect(isGrantsWatchEvent(null)).toBe(true);
    expect(isGrantsWatchEvent('grants.json')).toBe(true);
    expect(isGrantsWatchEvent(staging)).toBe(true);
    expect(isGrantsWatchEvent('grant-requests.json')).toBe(false);
  });

  test('subscribeContent wakes from writeSleep via directory fs.watch even when fallback expiryMs is 60s', async () => {
    const root = shortTempDir('stitchmux-feed-sleep-fs-watch-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    const sleeper = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });
    const snap = liveSnapshot(m, s, { providerPid: sleeper.pid });
    const writer = new ManagedRuntimeStatusWriter(m, s);
    await writer.write(snap);
    const producer = new ContentProducer(m, s, snap.generation);
    const abort = new AbortController();
    try {
      producer.buffer.text('assistant', 'turn-1', 'item-1', 'alive', 'replace', true);
      producer.publish();
      await producer.writer.flushPending();

      const iterator = subscribeContent(m, s, null, abort.signal, { expiryMs: 60_000 })[
        Symbol.asyncIterator
      ]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value?.status).toBe('live');

      // Allow macOS FSEvents async directory watcher registration to arm before atomic sleep write.
      await Bun.sleep(150);
      sleeper.kill('SIGKILL');
      await sleeper.exited;
      const nextFrame = iterator.next();
      await writeSleep(m, s, sleepRecord(m, s, 'sleeping'));
      const second = await nextFrame;
      expect(second.done).toBe(false);
      // Strictly falsifiable: cannot be satisfied by a stale buffered live frame; requires the
      // post-sleep watcher wakeup after provider exit (without rewriting status.json).
      expect(second.value?.status).toBe('unavailable');
    } finally {
      abort.abort();
      try {
        sleeper.kill('SIGKILL');
      } catch {
        // already exited
      }
      await producer.close();
    }
  });

  test('live stream whose session is removed mid-stream closes with IDENTITY_MISMATCH', async () => {
    const root = shortTempDir('stitchmux-feed-live-remove-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    const snap = liveSnapshot(m, s);
    const writer = new ManagedRuntimeStatusWriter(m, s);
    await writer.write(snap);
    const producer = new ContentProducer(m, s, snap.generation);
    const abort = new AbortController();
    try {
      producer.buffer.text('assistant', 'turn-1', 'item-1', 'alive', 'replace', true);
      producer.publish();
      await producer.writer.flushPending();

      const target = managedPeer(m.rcPrefix, s);
      const iterator = subscribeControlNative(m, target, null, abort.signal)[
        Symbol.asyncIterator
      ]();
      const first = await iterator.next();
      expect(first.done).toBe(false);

      const nextErr = catchAppError(() => iterator.next());
      // Remove session from registry and remove content file so subscribeContent throws UNAVAILABLE
      await writeSessionsUnlocked(m, []);
      rmSync(contentPath(m, s), { force: true });

      const err = await nextErr;
      expect(err).toMatchObject({
        code: 'IDENTITY_MISMATCH',
        status: 409,
        retryable: false,
      });
    } finally {
      abort.abort();
      await producer.close();
    }
  });

  test('live stream whose content file disappears while session sleeps closes with SESSION_SLEEPING via catch re-check', async () => {
    const root = shortTempDir('stitchmux-feed-live-unlink-sleep-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { agent: 'antigravity' });
    await appendSession(m, s);
    const snap = liveSnapshot(m, s);
    const writer = new ManagedRuntimeStatusWriter(m, s);
    await writer.write(snap);
    const producer = new ContentProducer(m, s, snap.generation);
    const abort = new AbortController();
    try {
      producer.buffer.text('assistant', 'turn-1', 'item-1', 'alive', 'replace', true);
      producer.publish();
      await producer.writer.flushPending();

      const target = managedPeer(m.rcPrefix, s);
      const iterator = subscribeControlNative(m, target, null, abort.signal)[
        Symbol.asyncIterator
      ]();
      const first = await iterator.next();
      expect(first.done).toBe(false);

      const nextErr = catchAppError(() => iterator.next());
      // Keep session registered, mark sleeping & dead, and unlink content.json so subscribeContent
      // throws UNAVAILABLE and exercises the catch re-check path after controlTarget.
      await writeSleep(m, s, sleepRecord(m, s, 'sleeping'));
      await writer.write({ ...snap, providerPid: 2_147_483_647, connected: false });
      rmSync(contentPath(m, s), { force: true });

      const err = await nextErr;
      expect(err).toMatchObject({
        code: 'SESSION_SLEEPING',
        status: 409,
        retryable: false,
      });
    } finally {
      abort.abort();
      await producer.close();
    }
  });
});

describe('control-native-stream E2E against a real control server', () => {
  test('preserves exact non-retryable refusals and leaves dead daemon socket as retryable STREAM_UNAVAILABLE', async () => {
    const root = shortTempDir('stitchmux-stream-e2e-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const configPath = join(root, 'machine.json');
    writeFileSync(configPath, JSON.stringify({ stateDir: root, rcPrefix: m.rcPrefix }));

    const sleeping = makeNativeSession(root, {
      name: 'agent-sleep',
      agent: 'antigravity',
    });
    const archived = makeNativeSession(root, {
      name: 'agent-archive',
      agent: 'antigravity',
      archived: true,
    });
    const blocked = makeNativeSession(root, {
      name: 'agent-block',
      agent: 'antigravity',
    });
    await appendSession(m, sleeping);
    await appendSession(m, archived);
    await appendSession(m, blocked);
    await writeSleep(m, sleeping, sleepRecord(m, sleeping, 'sleeping'));
    await writeLifecycleBlock(
      m,
      sessionBlock(blocked, 'internal /Users/user/secret failure'),
    );

    const publisher = new ControlPublisher(m);
    const owned = createControlServer(m, publisher);
    try {
      // 1. Sleeping session
      const sleepRes = await runNativeStreamCli(
        JSON.stringify({ target: managedPeer(m.rcPrefix, sleeping), cursor: null }),
        configPath,
      );
      expect(sleepRes.code).toBe(1);
      expect(JSON.parse(sleepRes.stderr)).toEqual({
        error: 'SESSION_SLEEPING',
        retryable: false,
      });

      // 2. Non-existent session (negative control)
      const missingRes = await runNativeStreamCli(
        JSON.stringify({
          target: {
            kind: 'managed',
            source: 'stitchmux',
            machine: m.rcPrefix,
            agent: 'antigravity',
            session: 'agent-missing',
            threadId: randomUUID(),
          },
          cursor: null,
        }),
        configPath,
      );
      expect(missingRes.code).toBe(1);
      expect(JSON.parse(missingRes.stderr)).toEqual({
        error: 'IDENTITY_MISMATCH',
        retryable: false,
      });

      // 3. Archived session
      const archiveRes = await runNativeStreamCli(
        JSON.stringify({ target: managedPeer(m.rcPrefix, archived), cursor: null }),
        configPath,
      );
      expect(archiveRes.code).toBe(1);
      expect(JSON.parse(archiveRes.stderr)).toEqual({
        error: 'ARCHIVED',
        retryable: false,
      });

      // 4. Blocked session
      const blockRes = await runNativeStreamCli(
        JSON.stringify({ target: managedPeer(m.rcPrefix, blocked), cursor: null }),
        configPath,
      );
      expect(blockRes.code).toBe(1);
      expect(JSON.parse(blockRes.stderr)).toEqual({
        error: 'SESSION_BLOCKED',
        retryable: false,
      });

      // 5. Malformed stdin JSON -> INVALID_INPUT
      const badJsonRes = await runNativeStreamCli('{not-json', configPath);
      expect(badJsonRes.code).toBe(1);
      expect(JSON.parse(badJsonRes.stderr)).toEqual({
        error: 'INVALID_INPUT',
        retryable: false,
      });

      // 6. Schema-invalid stdin JSON -> VALIDATION_ERROR
      const badSchemaRes = await runNativeStreamCli('{}', configPath);
      expect(badSchemaRes.code).toBe(1);
      expect(JSON.parse(badSchemaRes.stderr)).toEqual({
        error: 'VALIDATION_ERROR',
        retryable: false,
      });

      // 7. Invalid cursor token -> INVALID_CURSOR
      const badCursorRes = await runNativeStreamCli(
        JSON.stringify({
          target: managedPeer(m.rcPrefix, sleeping),
          cursor: 'ccn_invalid_cursor',
        }),
        configPath,
      );
      expect(badCursorRes.code).toBe(1);
      expect(JSON.parse(badCursorRes.stderr)).toEqual({
        error: 'INVALID_CURSOR',
        retryable: false,
      });

      // 8. Cursor for another target -> CURSOR_MISMATCH
      const otherCursor = encodeControlNativeStreamCursor(
        managedPeer(m.rcPrefix, blocked),
        {
          generation: randomUUID(),
          sequence: 1,
        },
      );
      const mismatchCursorRes = await runNativeStreamCli(
        JSON.stringify({
          target: managedPeer(m.rcPrefix, sleeping),
          cursor: otherCursor,
        }),
        configPath,
      );
      expect(mismatchCursorRes.code).toBe(1);
      expect(JSON.parse(mismatchCursorRes.stderr)).toEqual({
        error: 'CURSOR_MISMATCH',
        retryable: false,
      });
    } finally {
      publisher.close();
      owned.external.close();
      await owned.server.shutdown({ gracePeriodMs: 200 });
      await owned.observability.close();
    }

    // 9. Missing / dead daemon socket -> retryable STREAM_UNAVAILABLE
    const deadRoot = shortTempDir('stitchmux-stream-dead-');
    const deadConfig = join(deadRoot, 'machine.json');
    writeFileSync(deadConfig, JSON.stringify({ stateDir: deadRoot, rcPrefix: 'host-a' }));
    const deadRes = await runNativeStreamCli(
      JSON.stringify({ target: managedPeer(m.rcPrefix, sleeping), cursor: null }),
      deadConfig,
    );
    expect(deadRes.code).toBe(1);
    expect(JSON.parse(deadRes.stderr)).toEqual({
      error: 'STREAM_UNAVAILABLE',
      retryable: true,
    });
  }, 20_000);

  test('live control-native-stream emits SESSION_SLEEPING on mid-stream sleep and exits cleanly on SIGTERM without unhandled rejection', async () => {
    const root = shortTempDir('stitchmux-stream-live-e2e-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const configPath = join(root, 'machine.json');
    writeFileSync(configPath, JSON.stringify({ stateDir: root, rcPrefix: m.rcPrefix }));

    const liveA = makeNativeSession(root, { name: 'agent-live-a', agent: 'antigravity' });
    const liveB = makeNativeSession(root, { name: 'agent-live-b', agent: 'antigravity' });
    await appendSession(m, liveA);
    await appendSession(m, liveB);
    const snapA = liveSnapshot(m, liveA);
    const snapB = liveSnapshot(m, liveB);
    const writerA = new ManagedRuntimeStatusWriter(m, liveA);
    const writerB = new ManagedRuntimeStatusWriter(m, liveB);
    await writerA.write(snapA);
    await writerB.write(snapB);
    const producerA = new ContentProducer(m, liveA, snapA.generation);
    const producerB = new ContentProducer(m, liveB, snapB.generation);
    producerA.buffer.text(
      'assistant',
      'turn-1',
      'item-1',
      'streaming-a',
      'replace',
      true,
    );
    producerA.publish();
    await producerA.writer.flushPending();
    producerB.buffer.text(
      'assistant',
      'turn-1',
      'item-1',
      'streaming-b',
      'replace',
      true,
    );
    producerB.publish();
    await producerB.writer.flushPending();

    const publisher = new ControlPublisher(m);
    const owned = createControlServer(m, publisher);
    const readFirstLine = async (
      stream: ReadableStream<Uint8Array>,
    ): Promise<{ line: string; rest: Promise<string> }> => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!buf.includes('\n')) {
        const next = await reader.read();
        if (next.done) break;
        buf += decoder.decode(next.value, { stream: true });
      }
      const nl = buf.indexOf('\n');
      const line = nl >= 0 ? buf.slice(0, nl) : buf;
      const tail = nl >= 0 ? buf.slice(nl + 1) : '';
      const rest = (async () => {
        let acc = tail;
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          acc += decoder.decode(next.value, { stream: true });
        }
        return acc + decoder.decode();
      })();
      return { line, rest };
    };

    try {
      // (a) Live stream -> sleep mid-stream -> exit 1 with SESSION_SLEEPING
      const childA = Bun.spawn(['bun', 'src/cli.ts', 'control-native-stream'], {
        cwd: resolve('.'),
        stdin: new TextEncoder().encode(
          JSON.stringify({ target: managedPeer(m.rcPrefix, liveA), cursor: null }),
        ),
        env: { ...process.env, STITCHMUX_CONFIG: configPath },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const firstA = await readFirstLine(childA.stdout);
      expect(JSON.parse(firstA.line).channel).toBe('data');
      await writeSleep(m, liveA, sleepRecord(m, liveA, 'sleeping'));
      await writerA.write({ ...snapA, providerPid: 2_147_483_647, connected: false });
      const [stderrA, codeA] = await Promise.all([
        new Response(childA.stderr).text(),
        childA.exited,
        firstA.rest,
      ]);
      expect(codeA).toBe(1);
      expect(JSON.parse(stderrA)).toEqual({
        error: 'SESSION_SLEEPING',
        retryable: false,
      });

      // (b) Live stream -> SIGTERM while pending next() is unsettled -> exit 0, empty stderr
      const childB = Bun.spawn(['bun', 'src/cli.ts', 'control-native-stream'], {
        cwd: resolve('.'),
        stdin: new TextEncoder().encode(
          JSON.stringify({ target: managedPeer(m.rcPrefix, liveB), cursor: null }),
        ),
        env: { ...process.env, STITCHMUX_CONFIG: configPath },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const firstB = await readFirstLine(childB.stdout);
      expect(JSON.parse(firstB.line).channel).toBe('data');
      childB.kill('SIGTERM');
      const [stderrB, codeB] = await Promise.all([
        new Response(childB.stderr).text(),
        childB.exited,
        firstB.rest,
      ]);
      expect(codeB).toBe(0);
      expect(stderrB.trim()).toBe('');
    } finally {
      await producerA.close();
      await producerB.close();
      publisher.close();
      owned.external.close();
      await owned.server.shutdown({ gracePeriodMs: 200 });
      await owned.observability.close();
    }
  }, 20_000);
});

describe('streamRefusal and cursor error classification', () => {
  test('maps every structured refusal code, line limit, truncated stream, and byte-budget error accurately', () => {
    for (const code of [
      'SESSION_SLEEPING',
      'NOT_FOUND',
      'IDENTITY_MISMATCH',
      'ARCHIVED',
      'SESSION_BLOCKED',
      'UNSUPPORTED',
      'FORBIDDEN',
      'UNAUTHORIZED',
      'TOO_LARGE',
      'INVALID_CURSOR',
      'CURSOR_MISMATCH',
      'INVALID_INPUT',
      'VALIDATION_ERROR',
      'DELEGATION_REFUSED',
    ] as const) {
      expect(streamRefusal(refusals.errors[code]())).toEqual({
        error: code,
        retryable: false,
      });
      expect(
        streamRefusal(
          new ApiError(code, {
            status: refusals.definitions[code].status,
            retryable: false,
            message: refusals.definitions[code].message,
          }),
        ),
      ).toEqual({
        error: code,
        retryable: false,
      });
    }

    // Retryable structured refusals stay retryable with their exact code
    expect(streamRefusal(refusals.errors.UNAVAILABLE())).toEqual({
      error: 'UNAVAILABLE',
      retryable: true,
    });
    expect(streamRefusal(refusals.errors.BUSY())).toEqual({
      error: 'BUSY',
      retryable: true,
    });

    // Line-limit errors map to non-retryable FRAME_UNREPRESENTABLE (including wrapped in ApiError)
    expect(streamRefusal(new NativeStreamFrameUnrepresentable(70_000))).toEqual({
      error: 'FRAME_UNREPRESENTABLE',
      retryable: false,
    });
    expect(streamRefusal(new StreamLineLimitError(65_536, 70_000))).toEqual({
      error: 'FRAME_UNREPRESENTABLE',
      retryable: false,
    });
    expect(
      streamRefusal(
        new ApiError('UNKNOWN_ERROR', {
          status: 0,
          cause: new StreamLineLimitError(65_536, 70_000),
        }),
      ),
    ).toEqual({
      error: 'FRAME_UNREPRESENTABLE',
      retryable: false,
    });

    // Non-catalog ApiError codes: non-retryable preserved, retryable collapses to STREAM_UNAVAILABLE
    expect(
      streamRefusal(
        new ApiError('RESPONSE_CONTRACT_MISMATCH', {
          status: 0,
          retryable: false,
          message: 'Response contract mismatch',
        }),
      ),
    ).toEqual({
      error: 'RESPONSE_CONTRACT_MISMATCH',
      retryable: false,
    });
    expect(
      streamRefusal(
        new ApiError('STREAM_ITEM_INVALID', {
          status: 502,
          retryable: false,
          message: 'Invalid NDJSON frame',
        }),
      ),
    ).toEqual({
      error: 'STREAM_ITEM_INVALID',
      retryable: false,
    });
    expect(
      streamRefusal(
        new ApiError('STREAM_TRUNCATED', {
          status: 0,
          retryable: true,
          message: 'Truncated stream',
        }),
      ),
    ).toEqual({
      error: 'STREAM_UNAVAILABLE',
      retryable: true,
    });

    // Truncated stream (negative control) stays retryable STREAM_UNAVAILABLE
    expect(streamRefusal(new StreamTruncatedLineError(128))).toEqual({
      error: 'STREAM_UNAVAILABLE',
      retryable: true,
    });

    // Plain stdin byte budget & socket errors
    expect(
      streamRefusal(new Error('Native stream input exceeds its byte budget')),
    ).toEqual({
      error: 'INPUT_TOO_LARGE',
      retryable: false,
    });
    expect(streamRefusal(new Error('connect ENOENT'))).toEqual({
      error: 'STREAM_UNAVAILABLE',
      retryable: true,
    });
  });

  test('readControlNativeStreamCursor throws typed INVALID_CURSOR and CURSOR_MISMATCH refusals', async () => {
    const peerA = {
      kind: 'managed' as const,
      source: 'stitchmux' as const,
      machine: 'host-a',
      agent: 'claude' as const,
      session: 'agent-a',
      threadId: randomUUID(),
    };
    const peerB = { ...peerA, session: 'agent-b', threadId: randomUUID() };

    const invalid = await catchAppError(() =>
      readControlNativeStreamCursor('ccn_bad', peerA),
    );
    expect(invalid).toMatchObject({
      code: 'INVALID_CURSOR',
      status: 400,
      retryable: false,
    });

    const other = encodeControlNativeStreamCursor(peerB, {
      generation: randomUUID(),
      sequence: 2,
    });
    const mismatch = await catchAppError(() =>
      readControlNativeStreamCursor(other, peerA),
    );
    expect(mismatch).toMatchObject({
      code: 'CURSOR_MISMATCH',
      status: 409,
      retryable: false,
    });
  });
});

describe('sibling control operations on sleeping, archived, and blocked sessions', () => {
  test('mailbox, interrupt, sessionMode, mcp, commands, permission, context, steering, fork, idle, and model.list return exact inactive refusals', async () => {
    const root = shortTempDir('stitchmux-sibling-refusals-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const signal = AbortSignal.timeout(5_000);

    // Claude native session (covers commands, mcp, permission, mode, interrupt, idle, history, compact, fork, model.list)
    const claudeSleeping = makeNativeSession(root, {
      name: 'agent-claude-sleep',
      agent: 'claude',
    });
    const claudeArchived = makeNativeSession(root, {
      name: 'agent-claude-arch',
      agent: 'claude',
      archived: true,
    });
    const claudeBlocked = makeNativeSession(root, {
      name: 'agent-claude-block',
      agent: 'claude',
    });
    const claudeLive = makeNativeSession(root, {
      name: 'agent-claude-live',
      agent: 'claude',
    });

    // Antigravity, OpenCode, Codex sessions for model.list + steering
    const agSleeping = makeNativeSession(root, {
      name: 'agent-ag-sleep',
      agent: 'antigravity',
    });
    const ocSleeping = makeNativeSession(root, {
      name: 'agent-oc-sleep',
      agent: 'opencode',
    });
    const codexSleeping = makeNativeSession(root, {
      name: 'agent-codex-sleep',
      agent: 'codex',
      runtime: 'app-server',
    });

    for (const s of [
      claudeSleeping,
      claudeArchived,
      claudeBlocked,
      claudeLive,
      agSleeping,
      ocSleeping,
      codexSleeping,
    ]) {
      await appendSession(m, s);
    }

    await writeSleep(m, claudeSleeping, sleepRecord(m, claudeSleeping, 'sleeping'));
    await writeSleep(m, agSleeping, sleepRecord(m, agSleeping, 'sleeping'));
    await writeSleep(m, ocSleeping, sleepRecord(m, ocSleeping, 'sleeping'));
    await writeSleep(m, codexSleeping, sleepRecord(m, codexSleeping, 'sleeping'));
    await writeLifecycleBlock(m, sessionBlock(claudeBlocked, 'internal failure'));

    // Archived session with live snapshot matching permissionMode still refuses ARCHIVED (no-op bypass closed)
    await new ManagedRuntimeStatusWriter(m, claudeArchived).write(
      liveSnapshot(m, claudeArchived, { permissionMode: 'plan' }),
    );
    // Live session with no mcpServers and no permissionMode (negative control for live UNAVAILABLE)
    await new ManagedRuntimeStatusWriter(m, claudeLive).write(
      liveSnapshot(m, claudeLive),
    );

    // 1. Mailbox (requestRuntimeMcp)
    expect(
      (
        await catchAppError(() =>
          requestRuntimeMcp(
            m,
            claudeSleeping,
            { operationId: randomUUID(), server: 's', action: 'enable' },
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(
      (
        await catchAppError(() =>
          requestRuntimeMcp(
            m,
            claudeBlocked,
            { operationId: randomUUID(), server: 's', action: 'enable' },
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_BLOCKED');

    // 2. Interrupt
    expect(
      (
        await catchAppError(() =>
          requestRuntimeInterrupt(
            m,
            claudeSleeping,
            claudeSleeping.registrationGeneration ?? randomUUID(),
            'turn-1',
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(
      (
        await catchAppError(() =>
          requestRuntimeInterrupt(
            m,
            claudeArchived,
            claudeArchived.registrationGeneration ?? randomUUID(),
            'turn-1',
            signal,
          ),
        )
      ).code,
    ).toBe('ARCHIVED');

    // 3. Session mode (including archived short-circuit check)
    expect(
      (
        await catchAppError(() =>
          requestRuntimeMode(
            m,
            claudeSleeping,
            { operationId: randomUUID(), mode: 'plan' },
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(
      (
        await catchAppError(() =>
          requestRuntimeMode(
            m,
            claudeArchived,
            { operationId: randomUUID(), mode: 'plan' },
            signal,
          ),
        )
      ).code,
    ).toBe('ARCHIVED');

    // 4. readControlMcpServers (sleeping/blocked -> exact refusal; live without mcpServers -> UNAVAILABLE)
    expect(
      (
        await catchAppError(() =>
          readControlMcpServers(m, managedPeer(m.rcPrefix, claudeSleeping)),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(
      (
        await catchAppError(() =>
          readControlMcpServers(m, managedPeer(m.rcPrefix, claudeBlocked)),
        )
      ).code,
    ).toBe('SESSION_BLOCKED');
    expect(
      (
        await catchAppError(() =>
          readControlMcpServers(m, managedPeer(m.rcPrefix, claudeLive)),
        )
      ).code,
    ).toBe('UNAVAILABLE');

    // 5. readClaudeCommands
    expect((await catchAppError(() => readClaudeCommands(m, claudeSleeping))).code).toBe(
      'SESSION_SLEEPING',
    );
    expect((await catchAppError(() => readClaudeCommands(m, claudeArchived))).code).toBe(
      'ARCHIVED',
    );

    // 6. Permission read (keeps native: null) vs updateControlPermission
    expect(
      readControlPermission(m, {
        target: managedPeer(m.rcPrefix, claudeSleeping),
        registrationGeneration: claudeSleeping.registrationGeneration ?? randomUUID(),
      }).native,
    ).toBeNull();
    expect(
      (
        await catchAppError(() =>
          updateControlPermission(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeSleeping),
              registrationGeneration:
                claudeSleeping.registrationGeneration ?? randomUUID(),
              operationId: randomUUID(),
              expectedMode: 'default',
              mode: 'plan',
            },
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(
      (
        await catchAppError(() =>
          updateControlPermission(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeArchived),
              registrationGeneration:
                claudeArchived.registrationGeneration ?? randomUUID(),
              operationId: randomUUID(),
              expectedMode: 'plan',
              mode: 'default',
            },
            signal,
          ),
        )
      ).code,
    ).toBe('ARCHIVED');
    expect(
      (
        await catchAppError(() =>
          updateControlPermission(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeLive),
              registrationGeneration: claudeLive.registrationGeneration ?? randomUUID(),
              operationId: randomUUID(),
              expectedMode: 'default',
              mode: 'plan',
            },
            signal,
          ),
        )
      ).code,
    ).toBe('UNAVAILABLE');

    // 7. Context (readControlHistory & compactControlContext)
    expect(
      (
        await catchAppError(() =>
          readControlHistory(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeSleeping),
              registrationGeneration:
                claudeSleeping.registrationGeneration ?? randomUUID(),
              limit: 10,
            },
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(
      (
        await catchAppError(() =>
          readControlHistory(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeArchived),
              registrationGeneration:
                claudeArchived.registrationGeneration ?? randomUUID(),
              limit: 10,
            },
            signal,
          ),
        )
      ).code,
    ).toBe('ARCHIVED');
    expect(
      (
        await catchAppError(() =>
          compactControlContext(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeSleeping),
              registrationGeneration:
                claudeSleeping.registrationGeneration ?? randomUUID(),
              operationId: randomUUID(),
              generation: randomUUID(),
            },
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');

    // 8. Steering preflight
    expect(
      (
        await catchAppError(() =>
          requireSteeringTurn(
            m,
            codexSleeping,
            SteeringInputSchema.parse({
              target: managedPeer(m.rcPrefix, codexSleeping),
              registrationGeneration: codexSleeping.registrationGeneration,
              operationId: randomUUID(),
              generation: randomUUID(),
              expectedTurnId: 'turn-1',
              body: 'continue',
            }),
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');

    // 9. Fork
    expect(
      (
        await catchAppError(() =>
          forkControlSession(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeSleeping),
              registrationGeneration:
                claudeSleeping.registrationGeneration ?? randomUUID(),
              generation: randomUUID(),
              requestId: randomUUID(),
              name: 'agent-forked',
            },
            signal,
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(
      (
        await catchAppError(() =>
          forkControlSession(
            m,
            {
              target: managedPeer(m.rcPrefix, claudeArchived),
              registrationGeneration:
                claudeArchived.registrationGeneration ?? randomUUID(),
              generation: randomUUID(),
              requestId: randomUUID(),
              name: 'agent-forked-arch',
            },
            signal,
          ),
        )
      ).code,
    ).toBe('ARCHIVED');

    // 10. requireNativeIdle
    expect((await catchAppError(() => requireNativeIdle(m, claudeSleeping))).code).toBe(
      'SESSION_SLEEPING',
    );
    expect((await catchAppError(() => requireNativeIdle(m, claudeArchived))).code).toBe(
      'ARCHIVED',
    );

    // 11. Session-scoped model.list across claude, antigravity, opencode, codex
    for (const s of [claudeSleeping, agSleeping, ocSleeping]) {
      expect(
        (
          await catchAppError(() =>
            readControlModels(
              m,
              ControlModelsReadSchema.parse({ target: managedPeer(m.rcPrefix, s) }),
              signal,
            ),
          )
        ).code,
      ).toBe('SESSION_SLEEPING');
    }
    let codexConnected = false;
    expect(
      (
        await catchAppError(() =>
          readControlModels(
            m,
            ControlModelsReadSchema.parse({
              target: managedPeer(m.rcPrefix, codexSleeping),
            }),
            signal,
            async () => {
              codexConnected = true;
              throw new Error('should not connect for sleeping session');
            },
          ),
        )
      ).code,
    ).toBe('SESSION_SLEEPING');
    expect(codexConnected).toBe(false);
  });

  test('mailbox deadline expiry re-checks inactive state and returns SESSION_SLEEPING when session sleeps mid-wait', async () => {
    const root = shortTempDir('stitchmux-mailbox-sleep-expiry-');
    const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
    const s = makeNativeSession(root, { name: 'agent-mailbox-sleep', agent: 'claude' });
    await appendSession(m, s);
    const snap = liveSnapshot(m, s);
    const writer = new ManagedRuntimeStatusWriter(m, s);
    await writer.write(snap);

    // Longer than the writes of a case take on a busy machine: they must land before it.
    const deadlineMs = 1_000;
    const ProbeSchema = z
      .object({
        operationId: z.uuid(),
        generation: z.uuid(),
        done: z.boolean(),
      })
      .strict();
    const probe = defineMailbox({
      file: 'probe-sleep',
      schema: ProbeSchema,
      identity: (receipt) => receipt.operationId,
      pollMs: 15,
      deadlineMs,
      settle: (receipt) => (receipt.done ? true : undefined),
      mismatch: () => refusals.errors.IDENTITY_MISMATCH(),
    });

    // Sleep mid-wait while mailbox polls for a reply that never arrives.
    const opId = randomUUID();
    const midWait = catchAppError(() =>
      probe.request(
        m,
        s,
        opId,
        (generation) => ({ operationId: opId, generation, done: false }),
        AbortSignal.timeout(5_000),
      ),
    );
    await Bun.sleep(20);
    await writeSleep(m, s, sleepRecord(m, s, 'sleeping'));
    await writer.write({ ...snap, providerPid: 2_147_483_647, connected: false });

    expect((await midWait).code).toBe('SESSION_SLEEPING');

    // Mid-wait archive: refreshes registry row instead of checking stale in-memory Session
    const sArch = makeNativeSession(root, {
      name: 'agent-mailbox-arch',
      agent: 'claude',
    });
    await appendSession(m, sArch);
    const snapArch = liveSnapshot(m, sArch);
    const writerArch = new ManagedRuntimeStatusWriter(m, sArch);
    await writerArch.write(snapArch);
    const opArch = randomUUID();
    const midArch = catchAppError(() =>
      probe.request(
        m,
        sArch,
        opArch,
        (generation) => ({ operationId: opArch, generation, done: false }),
        AbortSignal.timeout(5_000),
      ),
    );
    await Bun.sleep(20);
    await writeSessionsUnlocked(m, [s, { ...sArch, archived: true }]);
    expect((await midArch).code).toBe('ARCHIVED');

    // readNativeHistory mid-wait sleep, archive, and removal
    const sHist = makeNativeSession(root, { name: 'agent-hist-wait', agent: 'claude' });
    await appendSession(m, sHist);
    const snapHist = liveSnapshot(m, sHist);
    const writerHist = new ManagedRuntimeStatusWriter(m, sHist);
    await writerHist.write(snapHist);
    const histSleep = catchAppError(() =>
      readNativeHistory(m, sHist, { limit: 16 }, AbortSignal.timeout(5_000), deadlineMs),
    );
    await Bun.sleep(20);
    await writeSleep(m, sHist, sleepRecord(m, sHist, 'sleeping'));
    await writerHist.write({ ...snapHist, providerPid: 2_147_483_647, connected: false });
    expect((await histSleep).code).toBe('SESSION_SLEEPING');

    const sHistArch = makeNativeSession(root, {
      name: 'agent-hist-arch',
      agent: 'claude',
    });
    await appendSession(m, sHistArch);
    const snapHistArch = liveSnapshot(m, sHistArch);
    const writerHistArch = new ManagedRuntimeStatusWriter(m, sHistArch);
    await writerHistArch.write(snapHistArch);
    const histArch = catchAppError(() =>
      readNativeHistory(
        m,
        sHistArch,
        { limit: 16 },
        AbortSignal.timeout(5_000),
        deadlineMs,
      ),
    );
    await Bun.sleep(20);
    await writeSessionsUnlocked(m, [
      s,
      { ...sArch, archived: true },
      sHist,
      { ...sHistArch, archived: true },
    ]);
    expect((await histArch).code).toBe('ARCHIVED');

    const sHistGone = makeNativeSession(root, {
      name: 'agent-hist-gone',
      agent: 'claude',
    });
    await appendSession(m, sHistGone);
    const snapHistGone = liveSnapshot(m, sHistGone);
    const writerHistGone = new ManagedRuntimeStatusWriter(m, sHistGone);
    await writerHistGone.write(snapHistGone);
    const histGone = catchAppError(() =>
      readNativeHistory(
        m,
        sHistGone,
        { limit: 16 },
        AbortSignal.timeout(5_000),
        deadlineMs,
      ),
    );
    await Bun.sleep(20);
    await writeSessionsUnlocked(m, [
      s,
      { ...sArch, archived: true },
      sHist,
      { ...sHistArch, archived: true },
    ]);
    expect((await histGone).code).toBe('IDENTITY_MISMATCH');
  });
});
