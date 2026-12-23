import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machineConfigPath } from '../src/config/location.ts';
import { issueAppGrant } from '../src/control/grants/store.ts';
import {
  effectiveMachineConfig,
  setAccountPrice,
} from '../src/control/host/profileConfig.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import type { RemoteResult } from '../src/fleet/transport.ts';
import { bundledPrices } from '../src/usage/pricing/prices.ts';
import { aggregateMachineUsage } from '../src/usage/summary/aggregate.ts';
import { UsageSummaryCache } from '../src/usage/summary/cache.ts';
import { MachineUsageService } from '../src/usage/summary/service.ts';
import { makeMachine } from './helpers.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** One request in a Claude conversation. */
const request = (
  id: string,
  model: string,
  usage: Record<string, unknown>,
  costUSD?: number,
): string =>
  JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-02T10:00:00.000Z',
    sessionId: 'sess-a',
    requestId: id,
    ...(costUSD === undefined ? {} : { costUSD }),
    message: { id, model, usage },
  });

function host(lines: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-money-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const projects = join(root, 'claude', 'projects');
  mkdirSync(join(projects, 'a'), { recursive: true });
  writeFileSync(join(projects, 'a', 's.jsonl'), lines.join('\n'));
  return makeMachine({
    projectsDir: projects,
    codexHome: join(root, 'codex'),
    codexSessionsDir: join(root, 'codex', 'sessions'),
    antigravityDataDir: join(root, 'antigravity'),
    opencodeDataDir: join(root, 'opencode'),
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
  });
}

const ROOT = 'a'.repeat(64);
const WINDOW = {
  since: '2026-12-02T00:00:00.000Z',
  until: '2026-12-03T00:00:00.000Z',
  timezone: 'UTC',
  awaitRefresh: true,
};

async function read(lines: string[]) {
  const service = new MachineUsageService();
  cleanups.push(() => service.close());
  return service.readSummary(host(lines), WINDOW);
}

test('each request is priced by its own length, not by the sum of the day', async () => {
  const haiku = 'claude-haiku-5-5';
  const answer = await read([
    // Together far over the 100,000 where this model grows dearer; each one alone is under it.
    request('a', haiku, { input_tokens: 90_000, output_tokens: 1000 }),
    request('b', haiku, { input_tokens: 90_000, output_tokens: 1000 }),
    request('c', haiku, { input_tokens: 10_000, cache_read_input_tokens: 100_000 }),
  ]);
  const cost = answer.buckets.reduce(
    (sum, bucket) => sum + (bucket.costUsd ?? Number.NaN),
    0,
  );
  // 180k at $0.10 and 2k written at $0.50; then 10k at $0.50 with 100k from the cache at $0.05.
  expect(cost).toBeCloseTo(0.018 + 0.001 + 0.005 + 0.005, 9);
  expect(answer.prices).toMatchObject({ source: 'bundled' });
});

test('a reported cost stays as it was, and a model nobody prices is unknown, never free', async () => {
  const answer = await read([
    request('a', 'claude-opus-5-5', { input_tokens: 1_000_000 }, 0.25),
    request('b', 'claude-opus-5-5', {
      input_tokens: 1000,
      cache_creation_input_tokens: 3000,
      cache_creation: {
        ephemeral_5m_input_tokens: 1000,
        ephemeral_1h_input_tokens: 2000,
      },
      output_tokens: 100,
    }),
    request('c', 'invented-model-9', { input_tokens: 1000 }),
  ]);
  const of = (id: string, basis = 'unreported') =>
    answer.buckets.find((bucket) => bucket.model === id && bucket.costBasis === basis);
  expect(of('claude-opus-5-5', 'provider-reported')).toMatchObject({
    costUsd: 0.25,
    cost: null,
    cacheSavedUsd: null,
  });
  expect(of('claude-opus-5-5')).toMatchObject({
    // $4 a million read, $5 kept for five minutes, $8 for an hour, $20 written.
    cost: { inputUsd: 0.004, cacheReadUsd: 0, cacheWriteUsd: 0.021, outputUsd: 0.002 },
    costUsd: 0.027,
    cacheSavedUsd: -0.009,
  });
  expect(of('invented-model-9')).toMatchObject({
    costUsd: null,
    cost: null,
    cacheSavedUsd: null,
  });
});

const remote = (over: Partial<RemoteResult>): RemoteResult => ({
  code: 0,
  stdout: '',
  stderr: '',
  transportFailed: false,
  delivery: 'received',
  ...over,
});

test('another machine of the fleet answers for itself, and one that cannot is named', async () => {
  const theirs = await read([request('a', 'claude-opus-5-5', { input_tokens: 1000 })]);
  const m = { ...host([]), fleet: { 'host-b': 'b', 'host-c': 'c', 'host-d': 'd' } };
  const asked: string[][] = [];
  const publisher = new ControlPublisher(m);
  const { server, controls, grantStreams } = createControlServer(
    m,
    publisher,
    undefined,
    () => m,
    undefined,
    {
      runPeer: async (_m, machine, _alias, argv) => {
        asked.push([machine, ...argv]);
        if (machine === 'host-c')
          return remote({ code: 255, transportFailed: true, failureDetail: 'no route' });
        if (machine === 'host-d')
          return remote({ code: 1, stderr: "Unknown option '--summary'" });
        // A machine still counting answers with exit 2; the answer is an answer.
        return remote({ code: 2, stdout: JSON.stringify({ ...theirs, machine }) });
      },
    },
  );
  const client = createControlClient({ socket: controlSocket(m) });
  try {
    const answer = await client['usage.summary']({ ...WINDOW, machine: 'host-b' });
    expect(answer).toMatchObject({ machine: 'host-b', buckets: [{ costUsd: 0.004 }] });
    expect(asked[0]).toEqual([
      'host-b',
      ...['stitchmux', 'usage', '--summary', '--json'],
      ...['--since', WINDOW.since, '--until', WINDOW.until],
      ...['--timezone', 'UTC', '--resolution', 'day', '--await-refresh'],
    ]);
    // Its own name is itself: nobody is asked.
    expect(
      (await client['usage.summary']({ ...WINDOW, machine: 'host-a' })).machine,
    ).toBe('host-a');
    expect(asked).toHaveLength(1);
    await expect(client['usage.summary']({ machine: 'host-c' })).rejects.toThrow(
      'no route',
    );
    await expect(client['usage.summary']({ machine: 'host-d' })).rejects.toThrow(
      /host-d.*older/,
    );
    await expect(client['usage.summary']({ machine: 'host-e' })).rejects.toThrow(
      'not a machine',
    );
  } finally {
    await client.close();
  }
  // An app is let into one machine; through it, it does not read the others.
  const { token } = await issueAppGrant(m, {
    appId: 'app-all',
    scope: 'all',
    operations: ['usage.summary'],
  });
  const app = createControlClient({ socket: controlSocket(m), grantToken: token });
  try {
    await expect(app['usage.summary']({ machine: 'host-b' })).rejects.toThrow(
      'its own machine',
    );
    expect(asked).toHaveLength(3);
  } finally {
    await app.close();
    controls.machineUsage.close();
    grantStreams.close();
    publisher.close();
    await server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
  }
});

test('the price of a plan a person set is kept, counted and forgotten', async () => {
  const m = host([]);
  mkdirSync(join(machineConfigPath(), '..'), { recursive: true });
  writeFileSync(machineConfigPath(), '{"rcPrefix":"host-a"}\n');
  cleanups.push(() => rmSync(machineConfigPath(), { force: true }));
  const kept = () => JSON.parse(readFileSync(machineConfigPath(), 'utf8'));
  await setAccountPrice(m, { account: 'chatgpt:one@example.test', monthlyUsd: 200 });
  await setAccountPrice(m, { account: 'claude:two@example.test', monthlyUsd: 0 });
  expect(kept()).toEqual({
    rcPrefix: 'host-a',
    planPrices: { 'chatgpt:one@example.test': 200, 'claude:two@example.test': 0 },
  });
  // The daemon reads it without a restart.
  expect(effectiveMachineConfig(m).planPrices?.['chatgpt:one@example.test']).toBe(200);
  await setAccountPrice(m, { account: 'chatgpt:one@example.test', monthlyUsd: null });
  expect(effectiveMachineConfig(m).planPrices).toEqual({ 'claude:two@example.test': 0 });
});

test('a long history is read page by page, each request once, and the daemon answers meanwhile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-pages-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const cache = new UsageSummaryCache(join(root, 'usage.sqlite'));
  cleanups.push(() => cache.close());
  const noon = Date.parse('2026-12-02T12:00:00.000Z');
  const total = 40_000;
  const record = (index: number, timestampMs: number | null) => ({
    dedupeKey: `r${index}`,
    provider: 'claude' as const,
    sessionId: 'sess-a',
    timestampMs,
    model: 'claude-opus-5-5',
    rateModel: null,
    speed: 'standard' as const,
    totals: {
      uncachedInputTokens: 1,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
  });
  cache.commitBatch([
    {
      provider: 'claude',
      rootFingerprint: ROOT,
      canonicalPath: '/s.jsonl',
      parserVersion: 1,
      stamp: '1',
      walStamp: '',
      malformed: 0,
      cursorJson: null,
      // Five thousand share each millisecond, so a page ends in the middle of one.
      records: Array.from({ length: total }, (_, index) =>
        record(index, index < 5_000 ? null : noon + Math.floor(index / 5_000)),
      ),
    },
  ]);
  const options = {
    rootFingerprints: [ROOT],
    sinceMs: noon,
    untilMs: noon + 60_000,
    includeUnattributed: true,
  };
  const pages = [...cache.recordPages(options)];
  expect(pages.length).toBeGreaterThan(10);
  const keys = pages.flat().map((item) => item.record.dedupeKey);
  expect(keys.length).toBe(total);
  expect(new Set(keys).size).toBe(total);

  let turns = 0;
  const ticking = setInterval(() => turns++, 0);
  try {
    const summary = await aggregateMachineUsage({
      machine: 'host-a',
      readAt: new Date(noon).toISOString(),
      timezone: 'UTC',
      resolution: 'day',
      since: new Date(noon).toISOString(),
      until: new Date(noon + 60_000).toISOString(),
      sinceMs: noon,
      untilMs: noon + 60_000,
      includeUnattributed: true,
      provisional: false,
      refreshing: false,
      retryAfterMs: null,
      scanDurationMs: 0,
      sources: [],
      prices: bundledPrices(),
      // As long as a real page takes on a slow disk.
      pages: (function* () {
        for (const page of cache.recordPages(options)) {
          Bun.sleepSync(5);
          yield page;
        }
      })(),
    });
    expect(summary.buckets[0]?.totals.uncachedInputTokens).toBe(total - 5_000);
    expect(summary.unattributed[0]?.totals.uncachedInputTokens).toBe(5_000);
    expect(turns).toBeGreaterThan(3);
  } finally {
    clearInterval(ticking);
  }
});
