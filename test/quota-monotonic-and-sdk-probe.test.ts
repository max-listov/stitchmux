import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { STATE_DIR } from '../src/config/paths.ts';
import { probeLocalAccounts } from '../src/control/host/accountProbe.ts';
import { freshestLimits } from '../src/quota/merge.ts';
import { probeClaude } from '../src/quota/probeClaude.ts';
import { probeCodex } from '../src/quota/probeCodex.ts';
import type { ProbeOutcome, ProbeTarget } from '../src/quota/probeEnv.ts';
import { refreshQuota } from '../src/quota/refresh.ts';
import { readQuotaRecord, writeQuotaRecord } from '../src/quota/store.ts';
import { profileViews } from '../src/quota/view.ts';
import type { PlanLimits, PlanWindow } from '../src/runtime/planLimitsSchema.ts';
import { writeMetricsFile } from '../src/session/metricsFile.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { inProfile, makeMachine, makeSession, UUID } from './helpers.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-quota-v2-'));
  dirs.push(dir);
  return dir;
};
const quotaFiles: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const f of quotaFiles.splice(0)) rmSync(f, { force: true });
});

const win = (
  key: string,
  percent: number,
  resetsAt: string | null,
  extra: Partial<PlanWindow> = {},
): PlanWindow => ({
  key,
  label: null,
  percent,
  windowMinutes: null,
  resetsAt,
  scope: null,
  ...extra,
});

const sample = (
  source: PlanLimits['source'],
  observedAt: string,
  windows: PlanWindow[],
  extra: Partial<PlanLimits> = {},
): PlanLimits => ({
  answer: 'known',
  plan: null,
  windows,
  observedAt,
  source,
  error: null,
  ...extra,
});

function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test('freshestLimits keeps authoritative 100% against a newer frozen statusline in the same bucket (with jitter) and is order-independent', () => {
  const probeReading = sample(
    'probe',
    '2026-12-14T05:22:37.000Z',
    [
      win('seven_day', 100, '2026-12-18T11:00:00.000Z', { windowMinutes: 10080 }),
      win('model_scoped:Fable', 44, '2026-12-18T11:00:00.000Z', {
        label: 'Fable',
        scope: 'Fable',
        windowMinutes: 10080,
      }),
    ],
    { plan: 'max' },
  );
  // 2 minutes of reset timestamp drift (minute truncation vs epoch seconds), well within 5m tolerance.
  const frozenStatusline = sample('statusline', '2026-12-14T05:51:29.000Z', [
    win('seven_day', 34, '2026-12-18T11:02:00.000Z'),
  ]);
  const ab = freshestLimits(probeReading, frozenStatusline);
  const ba = freshestLimits(frozenStatusline, probeReading);
  expect(ab).toEqual(ba);
  expect(ab?.source).toBe('probe');
  expect(ab?.observedAt).toBe('2026-12-14T05:22:37.000Z');
  expect(ab?.plan).toBe('max');
  expect(ab?.windows.find((w) => w.key === 'seven_day')?.percent).toBe(100);
  expect(ab?.windows.find((w) => w.key === 'model_scoped:Fable')?.percent).toBe(44);
});

test('freshestLimits accepts a lower statusline percent after a real cycle reset and accelerates upward while preserving metadata', () => {
  const probeReading = sample(
    'probe',
    '2026-12-14T05:22:00.000Z',
    [
      win('five_hour', 50, '2026-12-14T10:00:00.000Z', {
        windowMinutes: 300,
        label: 'Session',
      }),
      win('seven_day', 80, '2026-12-18T11:00:00.000Z', { windowMinutes: 10080 }),
    ],
    { plan: 'max' },
  );
  // Upward acceleration in same bucket preserves windowMinutes/label/plan.
  const upward = sample('statusline', '2026-12-14T05:30:00.000Z', [
    win('five_hour', 78, '2026-12-14T10:01:00.000Z'),
    win('seven_day', 80, '2026-12-18T11:00:00.000Z'),
  ]);
  const boosted = freshestLimits(probeReading, upward);
  expect(boosted?.source).toBe('statusline');
  expect(boosted?.observedAt).toBe('2026-12-14T05:30:00.000Z');
  expect(boosted?.plan).toBe('max');
  expect(boosted?.windows.find((w) => w.key === 'five_hour')).toMatchObject({
    percent: 78,
    windowMinutes: 300,
    label: 'Session',
  });

  // Next cycle reset (resetsAt moves forward by 5 hours): lower 5% IS accepted.
  const postReset = sample('statusline', '2026-12-14T10:05:00.000Z', [
    win('five_hour', 5, '2026-12-14T15:00:00.000Z'),
    win('seven_day', 82, '2026-12-18T11:00:00.000Z'),
  ]);
  const resetMerged = freshestLimits(probeReading, postReset);
  expect(resetMerged?.source).toBe('statusline');
  expect(resetMerged?.windows.find((w) => w.key === 'five_hour')?.percent).toBe(5);
  expect(resetMerged?.windows.find((w) => w.key === 'seven_day')?.percent).toBe(82);
});

test('freshestLimits pins monotonic 100% bucket across >30m gaps while still dropping unconfirmed stale probe-only windows', () => {
  const probeAt10 = sample(
    'probe',
    '2026-12-14T10:00:00.000Z',
    [
      win('five_hour', 10, '2026-12-14T15:00:00.000Z'),
      win('seven_day', 100, '2026-12-18T11:00:00.000Z'),
      win('model_scoped:Fable', 44, '2026-12-18T11:00:00.000Z'),
    ],
    { plan: 'max' },
  );
  // 45 minutes later (> 30m staleness): five_hour legitimately moves up, seven_day replays frozen 34%.
  const slAt1045 = sample('statusline', '2026-12-14T10:45:00.000Z', [
    win('five_hour', 25, '2026-12-14T15:00:00.000Z'),
    win('seven_day', 34, '2026-12-18T11:00:00.000Z'),
  ]);
  const merged = freshestLimits(probeAt10, slAt1045);
  expect(merged?.source).toBe('statusline');
  expect(merged?.observedAt).toBe('2026-12-14T10:45:00.000Z');
  expect(merged?.windows.find((w) => w.key === 'five_hour')?.percent).toBe(25);
  // Confirmed active bucket stays pinned at 100%, never dropped or downgraded to 34%.
  expect(merged?.windows.find((w) => w.key === 'seven_day')?.percent).toBe(100);
  // Probe-only window not reported by statusline and older than 30m is dropped.
  expect(merged?.windows.find((w) => w.key === 'model_scoped:Fable')).toBeUndefined();
});

test('freshestLimits enforces monotonic buckets for statusline-only, Codex native/probe, and Antigravity null-reset cycles', () => {
  // Statusline-only (no probe): newer frozen 34% must not overwrite 84% from a sibling session.
  const slHigh = sample('statusline', '2026-12-14T12:00:00.000Z', [
    win('seven_day', 84, '2026-12-18T11:00:00.000Z'),
  ]);
  const slLowNewer = sample('statusline', '2026-12-14T12:05:00.000Z', [
    win('seven_day', 34, '2026-12-18T11:00:00.000Z'),
  ]);
  const slOnly = freshestLimits(slHigh, slLowNewer);
  expect(slOnly).toEqual(freshestLimits(slLowNewer, slHigh));
  expect(slOnly?.windows[0]?.percent).toBe(84);
  expect(slOnly?.observedAt).toBe('2026-12-14T12:00:00.000Z');

  // Codex: older probe 80% vs newer native 75% in same bucket (1m jitter) keeps 80% and preserves duration.
  const codexProbe = sample(
    'probe',
    '2026-12-14T10:00:00.000Z',
    [
      win('primary', 80, '2026-12-21T10:00:00.000Z', {
        windowMinutes: 10080,
        label: 'Weekly',
      }),
    ],
    { plan: 'pro' },
  );
  const codexNativeLag = sample('native', '2026-12-14T10:40:00.000Z', [
    win('primary', 75, '2026-12-21T10:01:00.000Z'),
  ]);
  const codexMerged = freshestLimits(codexProbe, codexNativeLag);
  expect(codexMerged).toEqual(freshestLimits(codexNativeLag, codexProbe));
  expect(codexMerged?.source).toBe('native');
  expect(codexMerged?.plan).toBe('pro');
  expect(codexMerged?.windows[0]).toMatchObject({
    percent: 80,
    windowMinutes: 10080,
    label: 'Weekly',
  });

  // Antigravity: expired active window cleanly resets to authoritative 0% (resetsAt: null).
  const agExpired = sample('probe', '2026-12-14T08:00:00.000Z', [
    win('g4', 80, '2026-12-14T10:00:00.000Z'),
  ]);
  const agResetNull = sample('probe', '2026-12-14T10:30:00.000Z', [win('g4', 0, null)]);
  expect(freshestLimits(agExpired, agResetNull)?.windows[0]).toMatchObject({
    percent: 0,
    resetsAt: null,
  });

  // Negative control: active unexpired 20% is not erased by a 0% (resetsAt: null) reading.
  const agActive = sample('probe', '2026-12-14T10:20:00.000Z', [
    win('g4', 20, '2026-12-14T15:00:00.000Z'),
  ]);
  expect(freshestLimits(agActive, agResetNull)?.windows[0]).toMatchObject({
    percent: 20,
    resetsAt: '2026-12-14T15:00:00.000Z',
  });
});

test('profileViews merges all session statuslines and suppresses statusline when the probe recorded an error', async () => {
  const root = tmp();
  const profile = join(root, '.claude-multi');
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    join(profile, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'agent-m@example.test' } }),
  );
  const sHigh = makeSession({
    name: 'agent-high',
    uuid: UUID,
    profile: inProfile(profile),
  });
  const sLowNewer = makeSession({
    name: 'agent-low',
    uuid: '22222222-2222-4222-8222-222222222222',
    profile: inProfile(profile),
  });
  const m = makeMachine({ stateDir: tmp() });
  const key = `claude:${profile}`;
  const resetEpoch = Math.floor(Date.parse('2026-12-20T12:00:00.000Z') / 1000);
  const resetIso = new Date(resetEpoch * 1000).toISOString();
  const now = Date.parse('2026-12-14T12:00:00.000Z');

  await writeQuotaRecord({
    key,
    provider: 'claude',
    label: 'agent-m@example.test',
    plan: 'max',
    accountProvider: 'claude',
    limits: sample('probe', new Date(now - 10 * 60_000).toISOString(), [
      win('seven_day', 50, resetIso),
    ]),
    error: null,
    attemptedAt: new Date(now - 10 * 60_000).toISOString(),
    failures: 0,
  });
  quotaFiles.push(join(STATE_DIR, 'quota', `${key.replace(/[^\w.-]/g, '_')}.json`));

  await writeMetricsFile(sHigh.name, {
    ts: now - 2 * 60_000,
    usedTokens: 300_000,
    contextSizeTokens: 1_000_000,
    model: 'Opus',
    costUsd: 2.0,
    renders: 1,
    rendersSince: now - 2 * 60_000,
    rateLimits: {
      at: now - 2 * 60_000,
      fiveHour: null,
      sevenDay: { pct: 84, resetsAt: resetEpoch },
    },
  });
  await writeMetricsFile(sLowNewer.name, {
    ts: now - 60_000,
    usedTokens: 200_000,
    contextSizeTokens: 1_000_000,
    model: 'Opus',
    costUsd: 1.0,
    renders: 1,
    rendersSince: now - 60_000,
    rateLimits: {
      at: now - 60_000,
      fiveHour: null,
      sevenDay: { pct: 34, resetsAt: resetEpoch },
    },
  });

  // Positive control: older session's 84% is NOT hidden by newer session's 34%.
  const healthy = profileViews(m, [sLowNewer, sHigh]).find((v) => v.key === key);
  expect(healthy?.limits?.source).toBe('statusline');
  expect(healthy?.limits?.windows.find((w) => w.key === 'seven_day')?.percent).toBe(84);

  // Negative control: once the probe fails (e.g. signed out), statusline must NOT mask record.limits —
  // even when record.limits has a LOWER percent (50%) than statusline (84%), or null limits.
  await writeQuotaRecord({
    key,
    provider: 'claude',
    label: 'agent-m@example.test',
    plan: 'max',
    accountProvider: 'claude',
    limits: sample('probe', new Date(now - 20 * 60_000).toISOString(), [
      win('seven_day', 50, resetIso),
    ]),
    error: 'the profile is not signed in',
    attemptedAt: new Date(now - 60_000).toISOString(),
    failures: 3,
  });
  const errored = profileViews(m, [sLowNewer, sHigh]).find((v) => v.key === key);
  expect(errored?.error).toBe('the profile is not signed in');
  expect(errored?.limits?.source).toBe('probe');
  expect(errored?.limits?.windows.find((w) => w.key === 'seven_day')?.percent).toBe(50);

  await writeQuotaRecord({
    key,
    provider: 'claude',
    label: 'agent-m@example.test',
    plan: 'max',
    accountProvider: 'claude',
    limits: null,
    error: 'the profile is not signed in',
    attemptedAt: new Date(now - 60_000).toISOString(),
    failures: 4,
  });
  const erroredNoLimits = profileViews(m, [sLowNewer, sHigh]).find((v) => v.key === key);
  expect(erroredNoLimits?.limits).toBeNull();
});

test('freshestLimits handles ties commutatively, prunes stale/expired statusline carryover, enforces 5m bucket boundary, and preserves sl.plan', () => {
  // 1. SOURCE_RANK on exact timestamp tie: native < probe < statusline.
  const t0 = '2026-12-14T10:00:00.000Z';
  const rFuture = '2026-12-18T11:00:00.000Z';
  const sNative = sample('native', t0, [win('seven_day', 50, rFuture)]);
  const sProbe = sample('probe', t0, [win('seven_day', 50, rFuture)]);
  const sLine = sample('statusline', t0, [win('seven_day', 50, rFuture)]);
  expect(freshestLimits(sLine, sProbe, sNative)?.source).toBe('native');
  expect(freshestLimits(sLine, sProbe)?.source).toBe('probe');

  // 2. Commutativity on ties: no-plan-limit beats unpublished regardless of argument order.
  const noLimit = sample('probe', t0, [], { answer: 'no-plan-limit' });
  const unpub = sample('probe', t0, [], { answer: 'unpublished' });
  expect(freshestLimits(noLimit, unpub)).toEqual(freshestLimits(unpub, noLimit));
  expect(freshestLimits(unpub, noLimit)?.answer).toBe('no-plan-limit');

  // 3. Commutativity on equal-timestamp authoritative ties with resetsAt: null keeps max(percent).
  const aNull = sample('probe', t0, [
    win('five_hour', 80, null),
    win('seven_day', 40, null),
  ]);
  const bNull = sample('probe', t0, [
    win('five_hour', 40, null),
    win('seven_day', 80, null),
  ]);
  const mergedAB = freshestLimits(aNull, bNull);
  const mergedBA = freshestLimits(bNull, aNull);
  expect(mergedAB).toEqual(mergedBA);
  expect(mergedAB?.windows.find((w) => w.key === 'five_hour')?.percent).toBe(80);
  expect(mergedAB?.windows.find((w) => w.key === 'seven_day')?.percent).toBe(80);

  // 4. 5m bucket boundary: 4m jitter stays in same bucket (no downgrade), 6m advance starts next cycle.
  const base100 = sample('probe', t0, [
    win('five_hour', 100, '2026-12-14T15:00:00.000Z'),
  ]);
  const sl4m = sample('statusline', '2026-12-14T10:05:00.000Z', [
    win('five_hour', 30, '2026-12-14T15:04:00.000Z'),
  ]);
  const sl6m = sample('statusline', '2026-12-14T10:05:00.000Z', [
    win('five_hour', 30, '2026-12-14T15:06:00.000Z'),
  ]);
  expect(freshestLimits(base100, sl4m)?.windows[0]?.percent).toBe(100);
  expect(freshestLimits(base100, sl6m)?.windows[0]?.percent).toBe(30);

  // 5. Blocking #2: pre-reset statusline (resetsAt: null) before cur.resetsAt MUST NOT overwrite expired probe.
  const expiredProbe = sample('probe', '2026-12-14T10:35:00.000Z', [
    win('five_hour', 95, '2026-12-14T10:30:00.000Z'),
  ]);
  const preResetSl = sample('statusline', '2026-12-14T06:00:00.000Z', [
    win('five_hour', 10, null),
  ]);
  expect(freshestLimits(expiredProbe, preResetSl)?.windows[0]).toMatchObject({
    percent: 95,
    resetsAt: '2026-12-14T10:30:00.000Z',
  });

  // 6. Blocking #3: expired earlier-statusline window is pruned when a newer statusline advances finalAt.
  const probeEarly = sample('probe', '2026-12-14T10:00:00.000Z', [
    win('five_hour', 40, '2026-12-14T10:30:00.000Z'),
    win('seven_day', 60, rFuture),
  ]);
  const sl1 = sample('statusline', '2026-12-14T10:15:00.000Z', [
    win('five_hour', 80, '2026-12-14T10:30:00.000Z'),
  ]);
  const sl2 = sample('statusline', '2026-12-14T10:50:00.000Z', [
    win('seven_day', 75, rFuture),
  ]);
  const pruned = freshestLimits(probeEarly, sl1, sl2);
  expect(pruned?.observedAt).toBe('2026-12-14T10:50:00.000Z');
  expect(pruned?.windows.map((w) => w.key)).toEqual(['seven_day']);
  expect(freshestLimits(sl1, sl2)?.windows.map((w) => w.key)).toEqual(['seven_day']);

  // 7. Blocking #5: sl.plan is preserved in two-stage fleet merge when auth.plan is null.
  const authNoPlan = sample('probe', '2026-12-14T10:00:00.000Z', [
    win('seven_day', 80, rFuture),
  ]);
  const slWithPlan = sample(
    'statusline',
    '2026-12-14T10:05:00.000Z',
    [win('seven_day', 80, rFuture)],
    { plan: 'max' },
  );
  expect(freshestLimits(authNoPlan, slWithPlan)?.plan).toBe('max');

  // 8. Blocking #6: sameWindowBucket checks !planWindowExpired(cur, at), and post-reset null beats expired cur.
  const curActive = sample('probe', '2026-12-14T10:00:00.000Z', [
    win('five_hour', 90, '2026-12-14T10:00:30.000Z'),
  ]);
  const candDrift = sample('probe', '2026-12-14T09:59:00.000Z', [
    win('five_hour', 100, '2026-12-14T09:59:30.000Z'),
  ]);
  expect(freshestLimits(curActive, candDrift)?.windows[0]?.percent).toBe(100);

  const staleCacheExpired = sample('probe', '2026-12-14T10:30:00.000Z', [
    win('g4', 80, '2026-12-14T10:00:00.000Z'),
  ]);
  const postResetNullOther = sample('probe', '2026-12-14T10:25:00.000Z', [
    win('g4', 0, null),
  ]);
  expect(freshestLimits(staleCacheExpired, postResetNullOther)?.windows[0]).toMatchObject(
    {
      percent: 0,
      resetsAt: null,
    },
  );
});

test('refreshQuota and account.probe (force: false) probe on record age even when statusline is fresh', async () => {
  const root = tmp();
  const profile = join(root, '.claude-due');
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    join(profile, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'agent-due@example.test' } }),
  );
  const fakeBin = script(join(root, 'claude'), 'exit 0');
  const session = makeSession({
    name: 'agent-due',
    uuid: UUID,
    profile: inProfile(profile),
  });
  const m = makeMachine({
    stateDir: tmp(),
    claudeBin: fakeBin,
    claudeProfiles: { due: profile },
    quota: { probe: 'auto', refreshMinutes: 15 },
  });
  writeSessionsUnlocked(m, [session]);
  const key = `claude:${profile}`;
  quotaFiles.push(join(STATE_DIR, 'quota', `${key.replace(/[^\w.-]/g, '_')}.json`));

  const now = Date.now();
  const resetIso = new Date(now + 4 * 3600_000).toISOString();
  const staleProbeIso = new Date(now - 20 * 60_000).toISOString();

  // Seed a 20-minute-old probe record (> 15m refreshMinutes) and a 1-minute-old statusline.
  await writeQuotaRecord({
    key,
    provider: 'claude',
    label: 'agent-due@example.test',
    plan: 'max',
    accountProvider: 'claude',
    limits: sample('probe', staleProbeIso, [win('five_hour', 20, resetIso)], {
      plan: 'max',
    }),
    error: null,
    attemptedAt: staleProbeIso,
    failures: 0,
  });
  await writeMetricsFile(session.name, {
    ts: now - 60_000,
    usedTokens: 300_000,
    contextSizeTokens: 1_000_000,
    model: 'Opus',
    costUsd: 2.0,
    renders: 1,
    rendersSince: now - 60_000,
    rateLimits: {
      at: now - 60_000,
      fiveHour: { pct: 55, resetsAt: Math.floor(Date.parse(resetIso) / 1000) },
      sevenDay: null,
    },
  });

  // 1. refreshQuota must NOT skip as 'fresh' just because statusline is 1m old.
  let refreshCalls = 0;
  const refreshed = await refreshQuota(m, [session], {
    now,
    scan: false,
    ask: async (): Promise<ProbeOutcome> => {
      refreshCalls += 1;
      return {
        ok: true,
        label: 'agent-due@example.test',
        plan: 'max',
        provider: 'claude',
        limits: sample(
          'probe',
          new Date(now).toISOString(),
          [win('five_hour', 56, resetIso)],
          {
            plan: 'max',
          },
        ),
      };
    },
  });
  expect(refreshCalls).toBe(1);
  expect(refreshed.find((r) => r.key === key)).toMatchObject({
    action: 'probed',
    ok: true,
  });

  // Negative control: now that the probe record itself is fresh, refreshQuota skips as 'fresh'.
  const second = await refreshQuota(m, [session], {
    now: now + 60_000,
    scan: false,
    ask: async () => {
      refreshCalls += 1;
      throw new Error('must not be called when probe record is fresh');
    },
  });
  expect(second.find((r) => r.key === key)).toMatchObject({
    action: 'skipped',
    why: 'fresh',
  });
  expect(refreshCalls).toBe(1);

  // 2. Same check for control `account.probe` (`probeLocalAccounts` with `force: false`).
  await writeQuotaRecord({
    key,
    provider: 'claude',
    label: 'agent-due@example.test',
    plan: 'max',
    accountProvider: 'claude',
    limits: sample('probe', staleProbeIso, [win('five_hour', 20, resetIso)], {
      plan: 'max',
    }),
    error: null,
    attemptedAt: staleProbeIso,
    failures: 0,
  });
  let controlCalls = 0;
  const controlRes = await probeLocalAccounts(
    m,
    null,
    { provider: 'claude', profile: 'due', force: false },
    {
      ask: async (): Promise<ProbeOutcome> => {
        controlCalls += 1;
        return {
          ok: true,
          label: 'agent-due@example.test',
          plan: 'max',
          provider: 'claude',
          limits: sample(
            'probe',
            new Date().toISOString(),
            [win('five_hour', 60, resetIso)],
            {
              plan: 'max',
            },
          ),
        };
      },
    },
  );
  expect(controlCalls).toBe(1);
  expect(controlRes.outcomes.find((o) => o.key === key)).toMatchObject({
    action: 'probed',
    ok: true,
  });
  expect(readQuotaRecord(key)?.limits?.windows[0]?.percent).toBe(60);

  // Negative control on probeLocalAccounts (force: false): fresh probe record skips cleanly.
  const controlFresh = await probeLocalAccounts(
    m,
    null,
    { provider: 'claude', profile: 'due', force: false },
    {
      ask: async () => {
        controlCalls += 1;
        throw new Error('must not be called when probe record is fresh');
      },
    },
  );
  expect(controlFresh.outcomes.find((o) => o.key === key)).toMatchObject({
    action: 'skipped',
    why: 'fresh',
  });
  expect(controlCalls).toBe(1);
});

test('probeClaude uses the Claude Agent SDK probeCapabilities path with default Keychain isolation and excludes extra_usage', async () => {
  const root = tmp();
  const cliUsedMarker = join(root, 'cli-usage-called');
  const authEnvLog = join(root, 'auth-env.log');
  const claudeBin = script(
    join(root, 'claude'),
    `case "$1" in
  auth)
    printf 'AUTH_CONFIG_DIR=%s\\n' "\${CLAUDE_CONFIG_DIR:-__UNSET__}" >> '${authEnvLog}'
    echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"agent-sdk@example.test","subscriptionType":"max"}'
    ;;
  -p) touch '${cliUsedMarker}'; echo 'Current session: 1% used' ;;
esac`,
  );
  const sdkDir = join(root, 'sdk');
  mkdirSync(sdkDir, { recursive: true });
  const observedFile = join(root, 'sdk-observed.json');
  writeFileSync(
    join(sdkDir, 'sdk.mjs'),
    `import { writeFileSync } from 'node:fs';
export function query({ options }) {
  writeFileSync(${JSON.stringify(observedFile)}, JSON.stringify({
    cwd: options.cwd,
    settingSources: options.settingSources,
    hasClaudeConfigDir: Object.prototype.hasOwnProperty.call(options.env ?? {}, 'CLAUDE_CONFIG_DIR'),
    claudeConfigDir: options.env?.CLAUDE_CONFIG_DIR ?? null,
    declared: options.env?.DECLARED_TEST_VAR ?? null,
    bin: options.pathToClaudeCodeExecutable ?? null,
  }));
  return {
    async *[Symbol.asyncIterator]() {},
    interrupt: async () => {},
    close: () => {},
    initializationResult: async () => ({ commands: [], models: [], account: { email: 'agent-sdk@example.test' } }),
    supportedModels: async () => [],
    supportedCommands: async () => [],
    accountInfo: async () => ({ email: 'agent-sdk@example.test' }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
      subscription_type: 'Claude Ultra',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 18, resets_at: '2026-12-14T15:00:00.000Z' },
        seven_day: { utilization: 92, resets_at: '2026-12-18T11:00:00.000Z' },
        model_scoped: [{ display_name: 'Fable', utilization: 44, resets_at: '2026-12-18T11:00:00.000Z' }],
        extra_usage: { is_enabled: true, utilization: 12 },
      },
    }),
  };
}
`,
  );
  // Even if an envFile tries to set CLAUDE_CONFIG_DIR or lowercase proxy vars on a default profile,
  // probeEnv strips CLAUDE_CONFIG_DIR (for both auth status and SDK) and executorProfileEnv drops lowercase keys.
  const envFile = join(root, 'default.env');
  writeFileSync(
    envFile,
    'CLAUDE_CONFIG_DIR=/should/not/leak\nhttp_proxy=http://127.0.0.1:8080\nlowercase_test_key=1\nDECLARED_TEST_VAR=yes\n',
  );
  const m = makeMachine({
    claudeBin,
    stateDir: tmp(),
    claudeNativeRuntime: true,
    claudeNativeSdk: sdkDir,
  });

  // 1. Default profile: CLAUDE_CONFIG_DIR omitted in BOTH auth status and SDK env.
  const defOutcome = await probeClaude(m, {
    provider: 'claude',
    key: 'claude:default',
    home: null,
    envFile,
  });
  if (!defOutcome.ok) throw new Error(defOutcome.error);
  expect(existsSync(cliUsedMarker)).toBe(false);
  expect(readFileSync(authEnvLog, 'utf8')).toContain('AUTH_CONFIG_DIR=__UNSET__');
  expect(defOutcome).toMatchObject({
    label: 'agent-sdk@example.test',
    plan: 'max',
    provider: 'claude',
  });
  expect(defOutcome.limits.plan).toBe('max');
  expect(defOutcome.limits.source).toBe('probe');
  expect(defOutcome.limits.windows.map((w) => [w.key, w.percent])).toEqual([
    ['five_hour', 18],
    ['seven_day', 92],
    ['model_scoped:Fable', 44],
  ]);
  const defObserved = JSON.parse(readFileSync(observedFile, 'utf8'));
  expect(defObserved.hasClaudeConfigDir).toBe(false);
  expect(defObserved.settingSources).toEqual([]);
  expect(defObserved.declared).toBe('yes');
  expect(defObserved.cwd).toContain('probe-cwd');

  // 2. Named profile: CLAUDE_CONFIG_DIR explicitly set to target.home in both auth status and SDK env.
  const namedHome = join(root, '.claude-work');
  mkdirSync(namedHome, { recursive: true });
  const namedOutcome = await probeClaude(m, {
    provider: 'claude',
    key: `claude:${namedHome}`,
    home: namedHome,
    envFile: null,
  });
  if (!namedOutcome.ok) throw new Error(namedOutcome.error);
  expect(readFileSync(authEnvLog, 'utf8')).toContain(`AUTH_CONFIG_DIR=${namedHome}`);
  const namedObserved = JSON.parse(readFileSync(observedFile, 'utf8'));
  expect(namedObserved.hasClaudeConfigDir).toBe(true);
  expect(namedObserved.claudeConfigDir).toBe(namedHome);
});

test('probeClaude fails closed on SDK non-known usage, falls back only on unsupported SDK/RPC, and never falls back on timeout or abort', async () => {
  const root = tmp();
  const target: ProbeTarget = {
    provider: 'claude',
    key: 'claude:default',
    home: null,
    envFile: null,
  };
  const makeClaudeBin = (marker: string) =>
    script(
      join(root, `claude-${crypto.randomUUID()}`),
      `case "$1" in
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"agent-fb@example.test","subscriptionType":"max"}' ;;
  -p) touch '${marker}'; echo 'Current session: 22% used' ;;
esac`,
    );
  const makeSdk = (code: string): string => {
    const dir = join(root, `sdk-${crypto.randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'sdk.mjs'), code);
    return dir;
  };

  // Case 1: Confirmed claude.ai + rate_limits_available: false → fails closed (does NOT wipe with no-plan-limit).
  const marker1 = join(root, 'm1');
  const sdkUnavailable = makeSdk(`export function query() {
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt: async () => {},
      close: () => {},
      initializationResult: async () => ({ commands: [], models: [] }),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      accountInfo: async () => ({}),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
        rate_limits_available: false,
      }),
    };
  }`);
  const res1 = await probeClaude(
    makeMachine({
      claudeBin: makeClaudeBin(marker1),
      stateDir: tmp(),
      claudeNativeRuntime: true,
      claudeNativeSdk: sdkUnavailable,
    }),
    target,
  );
  expect(res1.ok).toBe(false);
  expect(existsSync(marker1)).toBe(false);

  // Case 2: SDK without usage_EXPERIMENTAL_... → falls back cleanly to CLI /usage.
  const marker2 = join(root, 'm2');
  const sdkNoUsage = makeSdk(`export function query() {
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt: async () => {},
      close: () => {},
      initializationResult: async () => ({ commands: [], models: [] }),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      accountInfo: async () => ({}),
    };
  }`);
  const res2 = await probeClaude(
    makeMachine({
      claudeBin: makeClaudeBin(marker2),
      stateDir: tmp(),
      claudeNativeRuntime: true,
      claudeNativeSdk: sdkNoUsage,
    }),
    target,
  );
  if (!res2.ok) throw new Error(res2.error);
  expect(existsSync(marker2)).toBe(true);
  expect(res2.limits.windows[0]?.percent).toBe(22);

  // Case 3: Older CLI rejects get_usage control subtype → falls back cleanly to CLI /usage.
  const marker3 = join(root, 'm3');
  const sdkOldCli = makeSdk(`export function query() {
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt: async () => {},
      close: () => {},
      initializationResult: async () => ({ commands: [], models: [] }),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      accountInfo: async () => ({}),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        throw new Error('Unknown control request subtype: get_usage');
      },
    };
  }`);
  const res3 = await probeClaude(
    makeMachine({
      claudeBin: makeClaudeBin(marker3),
      stateDir: tmp(),
      claudeNativeRuntime: true,
      claudeNativeSdk: sdkOldCli,
    }),
    target,
  );
  if (!res3.ok) throw new Error(res3.error);
  expect(existsSync(marker3)).toBe(true);
  expect(res3.limits.windows[0]?.percent).toBe(22);

  // Case 4: SDK timeout error → NEVER falls back to CLI /usage.
  const marker4 = join(root, 'm4');
  const sdkTimeout = makeSdk(`export function query() {
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt: async () => {},
      close: () => {},
      initializationResult: async () => { throw new Error('Claude SDK capability probe timed out after 45000 ms'); },
    };
  }`);
  const res4 = await probeClaude(
    makeMachine({
      claudeBin: makeClaudeBin(marker4),
      stateDir: tmp(),
      claudeNativeRuntime: true,
      claudeNativeSdk: sdkTimeout,
    }),
    target,
  );
  expect(res4.ok).toBe(false);
  expect(res4.ok ? '' : res4.error).toContain('timed out');
  expect(existsSync(marker4)).toBe(false);

  // Case 5: Caller AbortSignal aborts → stops promptly and NEVER falls back to CLI /usage.
  const marker5 = join(root, 'marker-5');
  const sdkHang = makeSdk(`export function query() {
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt: async () => {},
      close: () => {},
      initializationResult: () => new Promise(() => {}),
    };
  }`);
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(new Error('cancelled')), 100);
  await expect(
    probeClaude(
      makeMachine({
        claudeBin: makeClaudeBin(marker5),
        stateDir: tmp(),
        claudeNativeRuntime: true,
        claudeNativeSdk: sdkHang,
      }),
      target,
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(3000);
  expect(existsSync(marker5)).toBe(false);
});

test('probeCodex runs in probe-cwd and skips account/rateLimits/read for signed-out and apiKey accounts', async () => {
  const root = tmp();
  const runCase = async (mode: 'signed-out' | 'api-key') => {
    const logFile = join(root, `codex-${mode}.json`);
    const server = join(root, `codex-${mode}`);
    writeFileSync(
      server,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
const seen = { cwd: process.cwd(), methods: [] };
const decoder = new TextDecoder();
let buffer = '';
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  for (let nl = buffer.indexOf('\\n'); nl >= 0; nl = buffer.indexOf('\\n')) {
    const msg = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (msg.method) seen.methods.push(msg.method);
    writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(seen));
    if (msg.id === undefined) continue;
    const result =
      msg.method === 'account/read'
        ? ${mode === 'signed-out' ? '{ account: null }' : "{ account: { type: 'apiKey', email: 'agent-key@example.test' } }"}
        : {};
    process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n');
  }
}
`,
    );
    chmodSync(server, 0o755);
    const outcome = await probeCodex(makeMachine({ codexBin: server, stateDir: tmp() }), {
      provider: 'codex',
      key: 'codex:default',
      home: null,
      envFile: null,
    });
    const seen = z
      .looseObject({ cwd: z.string(), methods: z.array(z.string()) })
      .parse(JSON.parse(readFileSync(logFile, 'utf8')));
    return { outcome, seen };
  };

  const signedOut = await runCase('signed-out');
  expect(signedOut.outcome).toEqual({
    ok: false,
    error: 'the Codex home is not signed in',
  });
  expect(signedOut.seen.cwd).toContain('probe-cwd');
  expect(signedOut.seen.methods).not.toContain('account/rateLimits/read');

  const apiKey = await runCase('api-key');
  if (!apiKey.outcome.ok) throw new Error(apiKey.outcome.error);
  expect(apiKey.outcome.limits.answer).toBe('no-plan-limit');
  expect(apiKey.seen.cwd).toContain('probe-cwd');
  expect(apiKey.seen.methods).not.toContain('account/rateLimits/read');

  // Timeout + grandchild holding stdout pipe: must report 'codex probe timed out' and release promptly.
  const hungServer = script(join(root, 'codex-hang'), 'sleep 30 & sleep 30');
  const tStart = Date.now();
  const timedOut = await probeCodex(
    makeMachine({ codexBin: hungServer, stateDir: tmp() }),
    { provider: 'codex', key: 'codex:default', home: null, envFile: null },
    undefined,
    { timeoutMs: 150 },
  );
  expect(timedOut).toEqual({ ok: false, error: 'codex probe timed out' });
  expect(Date.now() - tStart).toBeLessThan(3500);

  // AbortSignal: rejects promptly instead of reporting 'the server closed before answering'.
  const controller = new AbortController();
  const aStart = Date.now();
  setTimeout(() => controller.abort(new Error('shutdown')), 100);
  await expect(
    probeCodex(
      makeMachine({ codexBin: hungServer, stateDir: tmp() }),
      { provider: 'codex', key: 'codex:default', home: null, envFile: null },
      controller.signal,
      { timeoutMs: 10_000 },
    ),
  ).rejects.toThrow();
  expect(Date.now() - aStart).toBeLessThan(3500);
});
