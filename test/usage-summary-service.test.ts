import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cmdUsage } from '../src/commands/usage.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import type { OperationContext } from '../src/control/operations/context.ts';
import { usageOperations } from '../src/control/operations/usage.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { UsageStore } from '../src/usage/store.ts';
import { UsageSummaryCache, usageSummaryCachePath } from '../src/usage/summary/cache.ts';
import { discoverUsageRoots } from '../src/usage/summary/roots.ts';
import { MachineUsageClosedError, MachineUsageService } from '../src/usage/summary/service.ts';
import {
  MachineUsageBucketSchema,
  MachineUsageSummaryInputSchema,
  MachineUsageSummarySchema,
  MachineUsageTokenTotalsSchema,
  totalTokensOf,
} from '../src/usage/summarySchema.ts';
import { makeMachine } from './helpers.ts';

const tempDirs: string[] = [];
const services: MachineUsageService[] = [];

afterEach(() => {
  for (const svc of services.splice(0)) svc.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeIsolatedHost() {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-usage-svc-'));
  tempDirs.push(root);
  const claudeDir = join(root, 'claude', 'projects');
  const claudeWorkDir = join(root, 'claude-work');
  const codexDir = join(root, 'codex', 'sessions');
  const agDir = join(root, 'antigravity');
  const ocDir = join(root, 'opencode');
  const stateDir = join(root, 'state');
  mkdirSync(join(claudeDir, 'proj-a'), { recursive: true });
  mkdirSync(join(claudeWorkDir, 'projects', 'proj-b'), { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(join(agDir, 'conversations'), { recursive: true });
  mkdirSync(ocDir, { recursive: true });
  mkdirSync(join(stateDir, 'usage'), { recursive: true });

  const machine = makeMachine({
    projectsDir: claudeDir,
    claudeProfiles: { work: claudeWorkDir },
    codexHome: join(root, 'codex'),
    codexSessionsDir: codexDir,
    antigravityDataDir: agDir,
    opencodeDataDir: ocDir,
    stateDir,
    rcPrefix: 'host-a',
  });
  return { root, machine, claudeDir, claudeWorkDir, codexDir, agDir, ocDir, stateDir };
}

test('discoverUsageRoots stays strictly isolated from operator home in tests and pluginMode', () => {
  const roots = discoverUsageRoots(makeMachine());
  const home = homedir();
  for (const root of roots) {
    expect(root.rootPath.startsWith(`${home}/`)).toBe(false);
    expect(root.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  }
  const pluginMachine = makeMachine({
    pluginMode: true,
    antigravityDataDir: undefined,
    opencodeDataDir: undefined,
    codexSessionsDir: undefined,
    codexHome: undefined,
  });
  const pluginRoots = discoverUsageRoots(pluginMachine);
  for (const root of pluginRoots) {
    expect(root.rootPath.startsWith(`${home}/`)).toBe(false);
  }
});

test('SQLite scan cache is born 0o600 inside a 0o700 directory even under restrictive umask', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-cache-perm-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'nested', 'summary.sqlite');
  const prevUmask = process.umask(0o777);
  let cache: UsageSummaryCache | undefined;
  try {
    cache = new UsageSummaryCache(dbPath);
  } finally {
    process.umask(prevUmask);
    cache?.close();
  }
  expect(statSync(dirname(dbPath)).mode & 0o777).toBe(0o700);
  expect(statSync(dbPath).mode & 0o777).toBe(0o600);
});

test('MachineUsageService separates promptTier and costBasis, deduplicates distinctSessions, enforces byte budget, and leaks zero raw paths', async () => {
  const host = makeIsolatedHost();
  const svc = new MachineUsageService();
  services.push(svc);

  // Two turns in the same Claude session across 2 days + 2 prompt tiers + 2 cost bases
  writeFileSync(
    join(host.claudeDir, 'proj-a', 's1.jsonl'),
    [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T23:30:00.000Z',
        sessionId: 'sess-span',
        requestId: 'r1',
        costUSD: 0.25,
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 200 },
        },
      }),
      // Long-context (>200k prompt) unreported turn on next UTC day in same session
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-02T00:30:00.000Z',
        sessionId: 'sess-span',
        requestId: 'r2',
        message: {
          id: 'm2',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 5000, cache_read_input_tokens: 210_000, output_tokens: 300 },
        },
      }),
    ].join('\n'),
  );

  // Named profile 'work' Claude session
  writeFileSync(
    join(host.claudeWorkDir, 'projects', 'proj-b', 's2.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-02T01:00:00.000Z',
      sessionId: 'sess-work',
      requestId: 'r-work',
      message: {
        id: 'm-work',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 100 },
      },
    }),
  );

  // Timeless custom ledger row -> unattributed
  const store = new UsageStore(join(host.stateDir, 'usage', 'custom-1.sqlite'));
  store.put({
    id: 'c1',
    runtime: 'custom',
    model: 'local-custom',
    provider: null,
    at: null,
    observedAt: '2026-12-02T01:00:00.000Z',
    scope: 'run',
    mode: 'replacement',
    epoch: 'sess-custom-null',
    inputIncludesCache: false,
    outputIncludesReasoning: true,
    metrics: {
      inputTokens: 77,
      outputTokens: 33,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 110,
    },
    cost: null,
    identity: 'native',
  });
  store.close();

  // Cold read with awaitRefresh: false returns provisional immediately while background scan completes
  const provisional = await svc.readSummary(host.machine, {
    since: '2026-12-01T00:00:00.000Z',
    until: '2026-12-03T00:00:00.000Z',
    awaitRefresh: false,
  });
  expect(provisional.provisional).toBe(true);
  expect(provisional.retryAfterMs).toBe(1000);

  // Await refresh -> complete, accurate buckets
  const full = await svc.readSummary(host.machine, {
    since: '2026-12-01T00:00:00.000Z',
    until: '2026-12-03T00:00:00.000Z',
    timezone: 'UTC',
    resolution: 'day',
    awaitRefresh: true,
    includeUnattributed: true,
  });
  expect(full.provisional).toBe(false);
  expect(full.refreshing).toBe(false);
  expect(full.truncated).toBe(false);
  // 2 distinct Claude sessions (sess-span spanned 2 days -> counted ONCE, plus sess-work)
  expect(full.distinctSessions).toBe(2);
  const claudeProv = full.providers.find((p) => p.provider === 'claude');
  expect(claudeProv?.distinctSessions).toBe(2);
  expect(full.buckets).toHaveLength(3);

  const reported = full.buckets.find((b) => b.costBasis === 'provider-reported');
  expect(reported?.promptTier).toBe('base');
  expect(reported?.reportedCostUsd).toBe(0.25);

  const longCtx = full.buckets.find((b) => b.promptTier === 'above_200k');
  expect(longCtx).toBeDefined();
  expect(longCtx?.costBasis).toBe('unreported');
  expect(longCtx?.reportedCostUsd).toBeNull();
  if (longCtx) {
    expect(totalTokensOf(longCtx.totals)).toBe(215_300);
  }

  expect(full.unattributed).toHaveLength(1);
  expect(full.unattributed[0]?.provider).toBe('custom');

  // Privacy: ZERO raw filesystem paths anywhere in the serialized payload!
  const serialized = JSON.stringify(full);
  expect(serialized).not.toContain(host.root);
  expect(serialized).not.toContain(host.claudeWorkDir);
  expect(serialized).not.toContain(usageSummaryCachePath(host.stateDir));

  // Hourly resolution carries UTC hourStart
  const hourly = await svc.readSummary(host.machine, {
    since: '2026-12-01T20:00:00.000Z',
    until: '2026-12-02T04:00:00.000Z',
    resolution: 'hour',
    awaitRefresh: true,
  });
  expect(hourly.buckets.length).toBeGreaterThan(0);
  expect(hourly.buckets.every((b) => b.hourStart?.endsWith(':00:00.000Z') === true)).toBe(true);

  // Explicit byte-budget truncation (never silent)
  const tiny = await svc.readSummary(
    host.machine,
    {
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-03T00:00:00.000Z',
      awaitRefresh: true,
    },
    { maxBytes: 1_800 },
  );
  expect(tiny.truncated).toBe(true);
  expect(tiny.omittedBuckets).toBeGreaterThan(0);
});

test('usage.summary over Unix control server enforces App Grant scope and profile filtering', async () => {
  const host = makeIsolatedHost();
  writeFileSync(
    join(host.claudeDir, 'proj-a', 'def.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-02T10:00:00.000Z',
      sessionId: 'sess-default',
      requestId: 'rd',
      message: {
        id: 'md',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    }),
  );
  writeFileSync(
    join(host.claudeWorkDir, 'projects', 'proj-b', 'work.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-02T10:00:00.000Z',
      sessionId: 'sess-work-secret',
      requestId: 'rw',
      message: {
        id: 'mw',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 900, output_tokens: 50 },
      },
    }),
  );

  const publisher = new ControlPublisher(host.machine);
  const { server, controls, grantStreams } = createControlServer(host.machine, publisher);
  const sock = controlSocket(host.machine);

  try {
    // 1. Owner local IPC sees both default and work profiles
    const owner = createControlClient({ socket: sock });
    try {
      const res = await owner['usage.summary']({
        since: '2026-12-02T00:00:00.000Z',
        until: '2026-12-03T00:00:00.000Z',
        providers: ['claude'],
        awaitRefresh: true,
      });
      expect(res.distinctSessions).toBe(2);
      expect(res.sources.map((s) => s.profileLabel).sort()).toEqual(['default', 'work']);
    } finally {
      await owner.close();
    }

    // 2. Default App Grant does NOT allow usage.summary (default-deny)
    const defaultGrant = await issueAppGrant(host.machine, {
      appId: 'app-default',
      scope: 'owned-only',
    });
    const defaultClient = createControlClient({ socket: sock, grantToken: defaultGrant.token });
    try {
      await expect(defaultClient['usage.summary']({})).rejects.toThrow(/does not allow operation/);
    } finally {
      await defaultClient.close();
    }

    // 3. owned-only App Grant explicitly given usage.summary is STILL refused (requires scope: 'all')
    const narrowGrant = await issueAppGrant(host.machine, {
      appId: 'app-narrow',
      scope: 'owned-only',
      operations: ['usage.summary'],
    });
    const narrowClient = createControlClient({ socket: sock, grantToken: narrowGrant.token });
    try {
      await expect(narrowClient['usage.summary']({})).rejects.toThrow(/scope "all"/);
    } finally {
      await narrowClient.close();
    }

    // 4. scope: 'all' App Grant restricted to default profile sees ONLY default, never 'work'
    const scopedAll = await issueAppGrant(host.machine, {
      appId: 'app-monitor',
      scope: 'all',
      operations: ['usage.summary'],
      profiles: ['claude:default'],
    });
    const scopedClient = createControlClient({ socket: sock, grantToken: scopedAll.token });
    try {
      const res = await scopedClient['usage.summary']({
        since: '2026-12-02T00:00:00.000Z',
        until: '2026-12-03T00:00:00.000Z',
        providers: ['claude'],
        awaitRefresh: true,
      });
      expect(res.distinctSessions).toBe(1);
      expect(res.sources.map((s) => s.profileLabel)).toEqual(['default']);
      expect(res.buckets.every((b) => b.model === 'claude-opus-5-5')).toBe(true);
    } finally {
      await scopedClient.close();
    }
  } finally {
    controls.machineUsage.close();
    grantStreams.close();
    publisher.close();
    await server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
  }
});

test('CLI usage --summary rejects conflicting and empty flags cleanly and executes live against control server', async () => {
  expect(await cmdUsage(['--summary', '--fleet'])).toBe(1);
  expect(await cmdUsage(['--summary', 'host-a:agent-a'])).toBe(1);
  expect(await cmdUsage(['--resolution', 'hour'])).toBe(1);
  expect(await cmdUsage(['--summary', '--cursor', ''])).toBe(1);
  expect(await cmdUsage(['--summary', '--resolution', ''])).toBe(1);
  expect(await cmdUsage(['--summary', '--timezone', ''])).toBe(1);

  const host = makeIsolatedHost();
  const prevConfig = process.env.STITCHMUX_CONFIG;
  const cfgPath = join(host.root, 'machine.json');
  writeFileSync(cfgPath, JSON.stringify(host.machine));
  process.env.STITCHMUX_CONFIG = cfgPath;
  const publisher = new ControlPublisher(host.machine);
  const { server, controls, grantStreams } = createControlServer(host.machine, publisher);
  try {
    writeFileSync(
      join(host.claudeDir, 'proj-a', 'cli.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-02T10:00:00.000Z',
        sessionId: 'sess-cli',
        requestId: 'rc',
        message: {
          id: 'mc',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 50, output_tokens: 25 },
        },
      }),
    );
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(join(host.claudeDir, 'proj-a', 'cli.jsonl'), oldTime, oldTime);

    // Non-awaiting cold read returns exit 2 (provisional)
    const provisionalCode = await cmdUsage([
      '--summary',
      '--provider',
      'claude',
      '--since',
      '2026-12-01T00:00:00.000Z',
      '--until',
      '2026-12-03T00:00:00.000Z',
      '--json',
    ]);
    expect(provisionalCode).toBe(2);

    // Awaiting settled read returns exit 0 (complete)
    const readyCode = await cmdUsage([
      '--summary',
      '--provider',
      'claude',
      '--since',
      '2026-12-01T00:00:00.000Z',
      '--until',
      '2026-12-03T00:00:00.000Z',
      '--await-refresh',
      '--json',
    ]);
    expect(readyCode).toBe(0);
  } finally {
    if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfig;
    controls.machineUsage.close();
    grantStreams.close();
    publisher.close();
    await server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
  }
});

test('MachineUsageSummary schemas enforce strict invariants, unattributed byte budget, DST timezone, prune, cache hit, codex archived grant, pluginMode, and safe close', async () => {
  // 1. Schema invariants (negative controls)
  expect(
    MachineUsageTokenTotalsSchema.safeParse({
      uncachedInputTokens: 10,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
      outputTokens: 5,
      reasoningTokens: 6,
    }).success,
  ).toBe(false);
  expect(
    MachineUsageBucketSchema.safeParse({
      sourceFingerprint: 'a'.repeat(64),
      day: '2026-12-01',
      hourStart: '2026-12-01T12:34:56.789Z',
      provider: 'claude',
      model: 'claude-opus-5-5',
      rateModel: null,
      speed: 'standard',
      promptTier: 'base',
      costBasis: 'unreported',
      totals: {
        uncachedInputTokens: 1,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        cacheCreation1hTokens: 0,
        outputTokens: 1,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      records: 1,
      sessions: 1,
      coverage: 'full',
    }).success,
  ).toBe(false);
  expect(
    MachineUsageSummarySchema.safeParse({
      contractVersion: 1,
      machine: 'host-a',
      readAt: '2026-12-02T00:00:00.000Z',
      timezone: 'UTC',
      resolution: 'day',
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-02T00:00:00.000Z',
      provisional: false,
      refreshing: false,
      retryAfterMs: null,
      scanDurationMs: 1,
      truncated: false,
      omittedBuckets: 3,
      distinctSessions: 0,
      buckets: [],
      unattributed: [],
      providers: [],
      sources: [],
    }).success,
  ).toBe(false);
  // Mixed-precision ISO timestamps compare chronologically, not lexicographically ('Z' > '.')
  const mixedBase = {
    contractVersion: 1 as const,
    machine: 'host-a',
    readAt: '2026-01-01T00:00:01.000Z',
    timezone: 'UTC',
    resolution: 'day' as const,
    provisional: false,
    refreshing: false,
    retryAfterMs: null,
    scanDurationMs: 1,
    truncated: false,
    omittedBuckets: 0,
    distinctSessions: 0,
    buckets: [],
    unattributed: [],
    providers: [],
    sources: [],
  };
  expect(
    MachineUsageSummarySchema.safeParse({
      ...mixedBase,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-01T00:00:00.500Z',
    }).success,
  ).toBe(true);
  expect(
    MachineUsageSummarySchema.safeParse({
      ...mixedBase,
      since: '2026-01-01T00:00:00.500Z',
      until: '2026-01-01T00:00:00Z',
    }).success,
  ).toBe(false);
  expect(
    MachineUsageSummaryInputSchema.safeParse({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-20T00:00:00.000Z',
      resolution: 'hour',
    }).success,
  ).toBe(false);

  // 2. pluginMode isolation holds even when STITCHMUX_TEST_HOME is unset
  const host = makeIsolatedHost();
  const prevTestHome = process.env.STITCHMUX_TEST_HOME;
  delete process.env.STITCHMUX_TEST_HOME;
  try {
    const fakeHome = mkdtempSync(join(tmpdir(), 'stitchmux-fake-home-'));
    tempDirs.push(fakeHome);
    mkdirSync(join(fakeHome, '.codex', 'sessions'), { recursive: true });
    const pluginRoots = discoverUsageRoots(
      { ...host.machine, pluginMode: true },
      { home: fakeHome },
    );
    expect(pluginRoots.every((r) => !r.rootPath.startsWith(fakeHome))).toBe(true);
  } finally {
    if (prevTestHome !== undefined) process.env.STITCHMUX_TEST_HOME = prevTestHome;
  }

  // 3. Codex archived_sessions is authorized under provider "codex" and profile "default"
  const codexArchived = join(host.root, 'codex', 'archived_sessions');
  mkdirSync(codexArchived, { recursive: true });
  const codexRoots = discoverUsageRoots(host.machine, {
    providers: ['codex'],
    allowProfile: (prov, profile) => prov === 'codex' && profile === 'default',
  });
  expect(codexRoots.map((r) => r.profileLabel).sort()).toEqual(['archived', 'default']);

  // 4. DST timezone bucketing + warm cache reuse + file deletion pruning + unattributed byte budget + close
  const f1 = join(host.claudeDir, 'proj-a', 'tz.jsonl');
  writeFileSync(
    f1,
    [
      // 2026-07-01T22:30Z is 2026-07-02 00:30 in Europe/Berlin (CEST, +02:00)
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-07-01T22:30:00.000Z',
        sessionId: 's-tz-summer',
        requestId: 'rtz-s',
        message: {
          id: 'mtz-s',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 40, output_tokens: 10 },
        },
      }),
      // 2026-12-01T22:30Z is 2026-12-01 23:30 in Europe/Berlin (CET, +01:00)
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T22:30:00.000Z',
        sessionId: 's-tz-winter',
        requestId: 'rtz-w',
        message: {
          id: 'mtz-w',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 30, output_tokens: 10 },
        },
      }),
      // Timeless records for unattributed budget test
      ...Array.from({ length: 12 }, (_, idx) =>
        JSON.stringify({
          type: 'assistant',
          sessionId: `s-unattr-${idx}`,
          requestId: `ru-${idx}`,
          message: {
            id: `mu-${idx}`,
            model: `claude-model-unattributed-${idx}`,
            usage: { input_tokens: 10 + idx, output_tokens: 5 },
          },
        }),
      ),
    ].join('\n'),
  );
  const past = new Date(Date.now() - 10_000);
  utimesSync(f1, past, past);
  // Wait past RACY_WINDOW_MS (50ms) so `ctime` from `writeFileSync`/`utimesSync` is settled.
  await Bun.sleep(70);

  const svc = new MachineUsageService();
  const tzRes = await svc.readSummary(host.machine, {
    since: '2026-07-01T00:00:00.000Z',
    until: '2026-12-03T00:00:00.000Z',
    timezone: 'Europe/Berlin',
    providers: ['claude'],
    awaitRefresh: true,
  });
  expect(tzRes.buckets.find((b) => b.model === 'claude-opus-5-5')?.day).toBe('2026-07-02');
  expect(tzRes.buckets.find((b) => b.model === 'claude-sonnet-4-5')?.day).toBe('2026-12-01');

  // Warm cache hit must NOT re-scan or rewrite `updatedAt` for an unchanged settled file.
  const cacheProbe = new UsageSummaryCache(usageSummaryCachePath(host.stateDir));
  const claudeFp = tzRes.sources.find((s) => s.profileLabel === 'default')?.fingerprint ?? '';
  const canonicalF1 = realpathSync(f1);
  const beforeRow = cacheProbe.listFilesForRoots([claudeFp]).get(canonicalF1);
  expect(beforeRow).toBeDefined();
  await Bun.sleep(15);
  const warmRes = await svc.readSummary(host.machine, {
    since: '2026-07-01T00:00:00.000Z',
    until: '2026-12-03T00:00:00.000Z',
    timezone: 'Europe/Berlin',
    providers: ['claude'],
    awaitRefresh: true,
  });
  expect(warmRes.provisional).toBe(false);
  const afterRow = cacheProbe.listFilesForRoots([claudeFp]).get(canonicalF1);
  expect(afterRow?.updatedAt).toBe(beforeRow?.updatedAt);
  cacheProbe.close();

  // Unattributed byte budget must truncate fail-closed and keep encoded bytes <= maxBytes
  const capped = await svc.readSummary(
    host.machine,
    {
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-03T00:00:00.000Z',
      providers: ['claude'],
      includeUnattributed: true,
      awaitRefresh: true,
    },
    { maxBytes: 1_800 },
  );
  expect(capped.truncated).toBe(true);
  expect(capped.omittedBuckets).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThanOrEqual(1_800);

  // Delete source file -> pruneRootFiles removes stale cached records
  unlinkSync(f1);
  const afterDelete = await svc.readSummary(host.machine, {
    since: '2026-07-01T00:00:00.000Z',
    until: '2026-12-03T00:00:00.000Z',
    providers: ['claude'],
    awaitRefresh: true,
  });
  expect(afterDelete.buckets).toEqual([]);
  expect(afterDelete.distinctSessions).toBe(0);

  // Concurrent active + joined `awaitRefresh: true` during `close()` both reject with MachineUsageClosedError
  const bigLines = Array.from({ length: 400 }, (_, idx) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T12:00:00.000Z',
      sessionId: `s-race-${idx}`,
      requestId: `rr-${idx}`,
      message: {
        id: `mr-${idx}`,
        model: 'claude-opus-5-5',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }),
  ).join('\n');
  writeFileSync(join(host.claudeDir, 'proj-a', 'race.jsonl'), bigLines);
  const firstCall = svc.readSummary(host.machine, {
    since: '2026-12-01T00:00:00.000Z',
    until: '2026-12-02T00:00:00.000Z',
    providers: ['claude'],
    awaitRefresh: true,
  });
  const joinedCall = svc.readSummary(host.machine, {
    since: '2026-12-01T00:00:00.000Z',
    until: '2026-12-02T00:00:00.000Z',
    providers: ['claude'],
    awaitRefresh: true,
  });
  svc.close();
  const [r1, r2] = await Promise.allSettled([firstCall, joinedCall]);
  expect(r1.status).toBe('rejected');
  expect(r2.status).toBe('rejected');
  if (r1.status === 'rejected') expect(r1.reason).toBeInstanceOf(MachineUsageClosedError);
  if (r2.status === 'rejected') expect(r2.reason).toBeInstanceOf(MachineUsageClosedError);
  await expect(svc.readSummary(host.machine, { providers: ['claude'] })).rejects.toBeInstanceOf(
    MachineUsageClosedError,
  );

  // Operation error mapping: caller AbortSignal -> CANCELLED; closed service -> UNAVAILABLE
  const opSvc = new MachineUsageService();
  services.push(opSvc);
  const ops = usageOperations({
    m: host.machine,
    machineUsage: opSvc,
    dependencies: {},
  } as unknown as OperationContext);
  const aborted = new AbortController();
  aborted.abort();
  await expect(
    ops.usageSummary(
      MachineUsageSummaryInputSchema.parse({ providers: ['claude'], awaitRefresh: true }),
      aborted.signal,
    ),
  ).rejects.toMatchObject({ code: 'CANCELLED' });
  opSvc.close();
  await expect(
    ops.usageSummary(MachineUsageSummaryInputSchema.parse({ providers: ['claude'] })),
  ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
});
