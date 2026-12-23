import { expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createApplication, type ManagedScheduleClock } from 'stitchkit/application';
import { encodeDir } from '../src/agent/claude/resume.ts';
import { readExternalContent } from '../src/external/content.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import { readExternalTranscript } from '../src/external/transcript.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import * as externalUsage from '../src/usage/external.ts';
import { readUsageFile } from '../src/usage/file.ts';
import { createUsageObservation } from '../src/usage/observation.ts';
import { UsageQuerySchema } from '../src/usage/schema.ts';
import { log } from '../src/util/log.ts';
import { makeMachine, makeSession } from './helpers.ts';

test('daemon observation yields between sources and cancels its timer at lifecycle shutdown', async () => {
  const root = mkdtempSync('/tmp/stitchmux-usage-observer-');
  const m = makeMachine({
    stateDir: root,
    projectsDir: join(root, 'projects'),
    rcPrefix: 'host-a',
  });
  const a = makeSession({ name: 'agent-a', dir: root });
  const b = makeSession({ name: 'agent-b', dir: root, uuid: crypto.randomUUID() });
  await writeSessionsUnlocked(m, [a, b]);
  const directory = join(m.projectsDir, encodeDir(root));
  mkdirSync(directory, { recursive: true });
  const paths = [a, b].map((s) => join(directory, `${s.uuid}.jsonl`));
  for (const path of paths)
    writeFileSync(
      path,
      `${JSON.stringify({
        type: 'assistant',
        message: {
          id: 'one',
          role: 'assistant',
          content: [{ type: 'text', text: 'x'.repeat(200000) }],
          usage: { input_tokens: 10 },
        },
      })}\n`,
    );
  let now = 0;
  const timers: { callback: () => void; at: number }[] = [];
  const clock: ManagedScheduleClock = {
    now: () => now,
    wallNow: () => new Date(now),
    schedule(callback, delay) {
      const timer = { callback, at: now + delay };
      timers.push(timer);
      return {
        cancel() {
          const i = timers.indexOf(timer);
          if (i >= 0) timers.splice(i, 1);
        },
      };
    },
  };
  const external = new ExternalStatusPublisher('host-a');
  const observer = createUsageObservation(() => m, external, clock);
  const app = createApplication({ id: 'usage-test', resources: [observer] });
  const tick = async () => {
    const timer = timers.shift();
    if (!timer) throw new Error('No scheduled tick');
    now = timer.at;
    timer.callback();
    await setImmediate();
  };
  try {
    await app.start();
    await tick();
    await tick();
    for (const path of paths)
      expect(
        readUsageFile('agent', path, 'claude', UsageQuerySchema.parse({})).indexedBytes,
      ).toBe(statSync(path).size);
    expect(observer.status.active).toBe(0);
    expect(observer.status.runsCompleted).toBe(2);
    await app.shutdown();
    expect(timers).toHaveLength(0);
    expect(observer.status.accepting).toBe(false);
  } finally {
    await app.shutdown();
    external.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('external compressed storage does not warn, unreadable warnings deduplicate on change, and observation skips redundant reads', async () => {
  const root = mkdtempSync('/tmp/stitchmux-usage-observer-external-');
  const codexSessionsDir = join(root, 'codex', 'sessions');
  const dayDir = join(codexSessionsDir, '2026', '11', '20');
  mkdirSync(dayDir, { recursive: true });
  const m = makeMachine({
    stateDir: root,
    projectsDir: join(root, 'projects'),
    codexSessionsDir,
    rcPrefix: 'host-a',
    externalInventory: true,
  });
  const t0 = Date.parse('2026-11-20T00:00:00.000Z');
  const compressedId = Bun.randomUUIDv7('hex', t0);
  const brokenId = Bun.randomUUIDv7('hex', t0 + 1000);
  const readableId = Bun.randomUUIDv7('hex', t0 + 2000);
  const tokenRecord = (input: number) =>
    `${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-11-20T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            output_tokens: 5,
            total_tokens: input + 5,
          },
        },
      },
    })}\n`;
  const codexBody = (id: string, input: number) =>
    `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } })}\n${tokenRecord(input)}`;

  writeFileSync(
    join(dayDir, `rollout-2026-11-20T00-00-00-${compressedId}.jsonl.zst`),
    Bun.zstdCompressSync(codexBody(compressedId, 11)),
    { mode: 0o600 },
  );
  const brokenPath = join(dayDir, `rollout-2026-11-20T00-00-01-${brokenId}.jsonl`);
  writeFileSync(brokenPath, codexBody(brokenId, 22), { mode: 0o600 });
  chmodSync(brokenPath, 0o622);
  const readablePath = join(dayDir, `rollout-2026-11-20T00-00-02-${readableId}.jsonl`);
  writeFileSync(readablePath, codexBody(readableId, 33), { mode: 0o600 });

  let now = 0;
  const timers: { callback: () => void; at: number }[] = [];
  const clock: ManagedScheduleClock = {
    now: () => now,
    wallNow: () => new Date(now),
    schedule(callback, delay) {
      const timer = { callback, at: now + delay };
      timers.push(timer);
      return {
        cancel() {
          const i = timers.indexOf(timer);
          if (i >= 0) timers.splice(i, 1);
        },
      };
    },
  };
  const external = new ExternalStatusPublisher('host-a');
  const row = (threadId: string) => ({
    identity: { provider: 'codex' as const, machine: 'host-a', threadId },
    name: null,
    dir: root,
    updatedAt: '2026-11-20T00:00:00.000Z',
    turnState: {
      state: 'unknown' as const,
      evidence: 'unknown' as const,
      source: 'codex-app-server' as const,
      turnId: null,
      startedAt: null,
      observedAt: '2026-11-20T00:00:00.000Z',
      expiresAt: '2026-11-20T01:00:00.000Z',
      reason: 'not-loaded' as const,
      remedy: null,
    },
  });
  external.publish(
    [row(compressedId), row(brokenId), row(readableId)],
    false,
    Date.now(),
  );
  const observer = createUsageObservation(() => m, external, clock);
  const app = createApplication({ id: 'usage-external-test', resources: [observer] });
  const warnSpy = spyOn(log, 'warn').mockImplementation(() => {});
  const debugSpy = spyOn(log, 'debug').mockImplementation(() => {});
  const externalUsageSpy = spyOn(externalUsage, 'readExternalUsage');
  const tick = async () => {
    const timer = timers.shift();
    if (!timer) throw new Error('No scheduled tick');
    const before = observer.status.runsCompleted;
    now = timer.at;
    timer.callback();
    for (
      const deadline = Date.now() + 5_000;
      observer.status.runsCompleted === before;
    ) {
      if (Date.now() > deadline) throw new Error('Scheduled usage tick did not complete');
      await Bun.sleep(5);
    }
  };
  try {
    await app.start();
    // Run 4 full cycles (12 ticks across 3 external threads).
    for (let i = 0; i < 12; i++) await tick();

    // Background observation skips readExternalUsage when inspectExternal already found the source unavailable.
    expect(externalUsageSpy.mock.calls.map((call) => call[1])).toEqual([readableId]);

    const externalWarns = warnSpy.mock.calls
      .map((call) => call[0])
      .filter((entry) => entry.msg === 'external transcript read unavailable');
    const compressedDebugs = debugSpy.mock.calls
      .map((call) => call[0])
      .filter((entry) => entry.msg === 'external transcript storage is compressed');

    // Compressed storage is normal Codex CLI lifecycle: zero warnings, one deduplicated debug line.
    expect(
      externalWarns.filter((entry) => String(entry.reason).includes('compressed')),
    ).toEqual([]);
    expect(compressedDebugs).toHaveLength(1);
    expect(compressedDebugs[0]?.threadId).toBe(compressedId);

    // Genuinely unreadable external storage (bad permissions) warns once on transition, not every tick.
    expect(externalWarns).toHaveLength(1);
    expect(externalWarns[0]?.threadId).toBe(brokenId);

    // Healthy external thread still indexes normally.
    expect(
      readUsageFile(
        `host-a:app/${readableId}`,
        realpathSync(readablePath),
        'codex',
        UsageQuerySchema.parse({}),
      ).self.values.inputTokens,
    ).toBe(33);

    // Explicit reads on a compressed thread preserve the unreadable/unavailable contract without warning.
    const transcript = await readExternalTranscript(
      m,
      { provider: 'codex', threadId: compressedId },
      { tail: 5 },
    );
    expect(transcript.read.available).toBe(false);
    expect(transcript.read.error).toBe('transcript file unreadable');
    const content = await readExternalContent(
      m,
      {
        target: { provider: 'codex', machine: 'host-a', threadId: compressedId },
        cursor: null,
        limit: 5,
      },
      new AbortController().signal,
    );
    expect(content.outcome).toBe('unavailable');
    const usage = await externalUsage.readExternalUsage(
      m,
      compressedId,
      `host-a:app/${compressedId}`,
      UsageQuerySchema.parse({}),
      false,
    );
    expect(usage.source).toBe('unreadable');
    expect(usage.reason).toBe('source-unreadable');
    expect(
      warnSpy.mock.calls.filter(
        (call) =>
          call[0].msg === 'external transcript read unavailable' ||
          call[0].msg === 'external content read unavailable',
      ),
    ).toHaveLength(1);

    // Fixing the broken thread clears the warning memory and indexes it; breaking it again warns anew.
    chmodSync(brokenPath, 0o600);
    for (let i = 0; i < 3; i++) await tick();
    expect(
      readUsageFile(
        `host-a:app/${brokenId}`,
        realpathSync(brokenPath),
        'codex',
        UsageQuerySchema.parse({}),
      ).self.values.inputTokens,
    ).toBe(22);
    chmodSync(brokenPath, 0o622);
    for (let i = 0; i < 3; i++) await tick();
    expect(
      warnSpy.mock.calls.filter(
        (call) => call[0].msg === 'external transcript read unavailable',
      ),
    ).toHaveLength(2);

    // Once Codex appends a new uncompressed segment to a compressed thread, observation indexes it.
    const segmentId = Bun.randomUUIDv7('hex', t0 + 86_400_000);
    const segmentPath = join(
      dayDir,
      `rollout-2026-11-21T00-00-00-${compressedId}_${segmentId}.jsonl`,
    );
    writeFileSync(segmentPath, codexBody(compressedId, 44), { mode: 0o600 });
    for (let i = 0; i < 3; i++) await tick();
    expect(
      readUsageFile(
        `host-a:app/${compressedId}`,
        realpathSync(segmentPath),
        'codex',
        UsageQuerySchema.parse({}),
      ).self.values.inputTokens,
    ).toBe(44);
  } finally {
    externalUsageSpy.mockRestore();
    warnSpy.mockRestore();
    debugSpy.mockRestore();
    await app.shutdown();
    external.close();
    rmSync(root, { recursive: true, force: true });
  }
});
