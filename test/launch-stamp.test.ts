import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeStamp,
  currentRuntimeBundleInfo,
  launchStaleReasons,
  staleReasons,
} from '../src/agent/launch/launchStamp.ts';
import { LaunchStampSchema } from '../src/agent/launch/launchStampSchema.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import { restartAnswer } from '../src/inventory/restart.ts';
import { SessionSchema } from '../src/session/schema.ts';
import { writeLaunchStamp } from '../src/session/status.ts';
import { promptInvocation } from '../src/util/env.ts';
import { record } from './helpers/present.ts';

const machine = (over: Record<string, unknown> = {}) =>
  MachineConfigSchema.parse({
    claudeBin: '/bin/claude',
    tmuxBin: '/bin/tmux',
    projectsDir: '/p',
    rcPrefix: 'host-a',
    stateDir: '/tmp',
    bootLabel: 'b',
    ...over,
  });

const session = (over: Record<string, unknown> = {}) =>
  SessionSchema.parse({
    name: 'agent-a',
    dir: '/tmp',
    uuid: '11111111-1111-4111-8111-111111111111',
    agent: 'claude',
    ...over,
  });

const stamp = (s = session(), m = machine()) => ({
  ...computeStamp(s, m, 'stitchmux'),
  ts: 0,
});

test('a fresh session is not stale', () => {
  expect(staleReasons(stamp(), computeStamp(session(), machine(), 'stitchmux'))).toEqual(
    [],
  );
});

test('a row whose runtime this reader cannot resolve is UNKNOWN, not a failed listing', () => {
  const s = session({ agent: 'opencode', runtime: 'native' });
  const launched = machine({ opencodeBin: '/opt/opencode' });
  const reader = machine();
  // The recipe really cannot be built for this reader — otherwise this test would prove nothing.
  expect(() => computeStamp(s, reader, 'stitchmux')).toThrow(
    'Native executable is unavailable',
  );
  // Unmeasured, with its cause — neither "nothing to pick up" nor a restart reason.
  expect(launchStaleReasons(stamp(s, launched), s, reader, 'stitchmux')).toEqual({
    reasons: [],
    unknown: 'launch recipe cannot be built: Native executable is unavailable',
  });
  expect(launchStaleReasons(stamp(s, launched), s, launched, 'stitchmux')).toEqual({
    reasons: [],
    unknown: null,
  });
});

test('no stamp means UNKNOWN, never stale', () => {
  // Sessions launched before stamping existed must not light up: the first upgrade of stitchmux itself
  // would otherwise paint the whole fleet red for no reason.
  expect(staleReasons(null, computeStamp(session(), machine(), 'stitchmux'))).toEqual([]);
});

test('a forked conversation is NOT a config change', () => {
  // Claude re-pins the uuid whenever a conversation forks. It appears in the launch argv, so without
  // normalising it every fork would announce a restart that changes nothing.
  const before = stamp(session({ uuid: '11111111-1111-4111-8111-111111111111' }));
  const after = computeStamp(
    session({ uuid: '22222222-2222-4222-8222-222222222222' }),
    machine(),
    'stitchmux',
  );
  expect(staleReasons(before, after)).toEqual([]);
});

test('turning chat on is named as such — the case a version check would miss entirely', () => {
  const before = stamp(session({ chatEnabled: false }));
  const after = computeStamp(session({ chatEnabled: true }), machine(), 'stitchmux');
  expect(staleReasons(before, after)).toEqual(['chat']);
});

test('permission mode and prompt modules are named separately', () => {
  const base = stamp();
  expect(
    staleReasons(
      base,
      computeStamp(session({ permissionMode: 'plan' }), machine(), 'stitchmux'),
    ),
  ).toContain('mode');
  expect(
    staleReasons(
      base,
      computeStamp(session({ promptModules: ['router'] }), machine(), 'stitchmux'),
    ),
  ).toContain('modules');
});

test('module order is not a change — including for a stamp written before sorting existed', () => {
  const now = computeStamp(session(), machine(), 'stitchmux');
  const unsorted = { ...stamp(), promptModules: ['router', 'alpha'], hash: now.hash };
  const sorted = { ...now, promptModules: ['alpha', 'router'] };
  expect(staleReasons(unsorted, sorted)).not.toContain('modules');
});

test('a release that changed nothing about this session asks for nothing', () => {
  // Measured, not imagined: a release touching only daemon-side files flagged 22 of 23 live sessions
  // with `code`, and re-launching any of them would have produced a byte-identical recipe. Every
  // in-session effect of an upgrade is already covered — the prompt, `--settings` (inline JSON in
  // argv, not a path), the mode and the flags are all inside the hash, and hooks resolve the binary
  // when they run. So a differing version alone must ask for nothing.
  const older = { ...stamp(), version: '0.0.1' };
  expect(staleReasons(older, computeStamp(session(), machine(), 'stitchmux'))).toEqual(
    [],
  );
});

test('an older binary does NOT mask a real change', () => {
  // The other direction: dropping the version check must not swallow a reason. A session launched on
  // an older stitchmux whose recipe also changed still reports the actual cause.
  const older = { ...stamp(), version: '0.0.1', chatEnabled: false };
  expect(
    staleReasons(
      older,
      computeStamp(session({ chatEnabled: true }), machine(), 'stitchmux'),
    ),
  ).toEqual(['chat']);
  const reworded = { ...stamp(), version: '0.0.1' };
  expect(
    staleReasons(
      reworded,
      computeStamp(session(), machine({ extraFlags: ['--verbose'] }), 'stitchmux'),
    ),
  ).toEqual(['config']);
});

test("anything else the launch recipe covers surfaces as 'config'", () => {
  // e.g. a reworded prompt or changed extraFlags — reported only when nothing more specific explains
  // it, so the message stays as precise as the evidence allows.
  const before = stamp();
  const after = computeStamp(
    session(),
    machine({ extraFlags: ['--verbose'] }),
    'stitchmux',
  );
  expect(staleReasons(before, after)).toEqual(['config']);
});

test('what the launch injects through the ENVIRONMENT is part of the recipe', () => {
  // The gap this closes, measured live: sender authentication is handed to a session at launch via
  // the environment — deliberately not argv, because a secret must not be an argument. So the hash
  // could not see it, and every session started before that capability existed kept RECEIVING while
  // silently unable to SEND. The column said a restart would change nothing.
  const before = { ...stamp(), envKeys: ['STITCHMUX_SESSION'] };
  expect(staleReasons(before, computeStamp(session(), machine(), 'stitchmux'))).toEqual([
    'env',
  ]);
});

test('env keys are compared as a SET — order is not a change', () => {
  const now = computeStamp(session(), machine(), 'stitchmux');
  const shuffled = { ...stamp(), envKeys: [...(now.envKeys ?? [])].reverse() };
  expect(staleReasons(shuffled, now)).toEqual([]);
});

test('a stamp written before env was recorded is UNKNOWN, never stale', () => {
  // Same doctrine as a missing stamp: a field that did not exist says nothing about that launch.
  // Reporting it as stale would have flagged the whole fleet the moment this field shipped.
  const older = { ...stamp(), envKeys: null };
  expect(staleReasons(older, computeStamp(session(), machine(), 'stitchmux'))).toEqual(
    [],
  );
});

test('values never enter the stamp — only names', () => {
  // The capability rotates on every launch and is a secret. Hashing its VALUE would make every
  // session permanently stale AND put a copy of the secret on disk.
  const now = computeStamp(session(), machine(), 'stitchmux');
  expect(now.envKeys).toEqual([...(now.envKeys ?? [])].sort());
  for (const k of now.envKeys ?? []) expect(k).toMatch(/^[A-Z0-9_]+$/);
});

test('resident native owners report runtime-bundle when the installed bundle changes, while TUI sessions stay unaffected', () => {
  const m = machine({ antigravityBin: '/bin/sh' });
  const agy = session({ agent: 'antigravity', runtime: 'native' });
  const claudeNative = session({ agent: 'claude', runtime: 'native' });
  const claudeTui = session({ agent: 'claude', runtime: 'tui' });

  const bundleA = { digest: 'aaaaaaaaaaaaaaaa', mtimeMs: 1_000_000 };
  const bundleB = { digest: 'bbbbbbbbbbbbbbbb', mtimeMs: 2_000_000 };

  // Positive control: Antigravity & Claude native started on bundleA become stale on bundleB.
  const agyStampA = { ...computeStamp(agy, m, 'stitchmux', bundleA), ts: 1_000_500 };
  expect(agyStampA.runtimeBundle).toBe('aaaaaaaaaaaaaaaa');
  expect(launchStaleReasons(agyStampA, agy, m, 'stitchmux', bundleA)).toEqual({
    reasons: [],
    unknown: null,
  });
  expect(launchStaleReasons(agyStampA, agy, m, 'stitchmux', bundleB)).toEqual({
    reasons: ['runtime-bundle'],
    unknown: null,
  });

  // After restart on bundleB, runtime-bundle clears cleanly.
  const agyStampB = { ...computeStamp(agy, m, 'stitchmux', bundleB), ts: 2_000_500 };
  expect(launchStaleReasons(agyStampB, agy, m, 'stitchmux', bundleB)).toEqual({
    reasons: [],
    unknown: null,
  });

  const claudeNativeStampA = {
    ...computeStamp(claudeNative, m, 'stitchmux', bundleA),
    ts: 1_000_500,
  };
  expect(
    launchStaleReasons(claudeNativeStampA, claudeNative, m, 'stitchmux', bundleB),
  ).toEqual({
    reasons: ['runtime-bundle'],
    unknown: null,
  });

  // Positive control (legacy native stamp written before runtimeBundle existed):
  // parsed with default null and flagged when stamp.ts predates the installed bundle mtime.
  const legacyRaw = { ...agyStampA };
  delete record(legacyRaw).runtimeBundle;
  const legacyParsed = LaunchStampSchema.parse(legacyRaw);
  expect(legacyParsed.runtimeBundle).toBeUndefined();
  expect(launchStaleReasons(legacyParsed, agy, m, 'stitchmux', bundleB)).toEqual({
    reasons: ['runtime-bundle'],
    unknown: null,
  });
  // Negative control for legacy stamp: newer than bundle mtime and same version stays clean.
  expect(
    launchStaleReasons(
      { ...legacyParsed, ts: bundleB.mtimeMs + 1_000 },
      agy,
      m,
      'stitchmux',
      bundleB,
    ),
  ).toEqual({
    reasons: [],
    unknown: null,
  });

  // Negative control: interactive TUI session never records runtimeBundle and never flags on bundle swap.
  const tuiStampA = {
    ...computeStamp(claudeTui, m, 'stitchmux', bundleA),
    ts: 1_000_500,
  };
  expect(tuiStampA.runtimeBundle).toBeNull();
  expect(launchStaleReasons(tuiStampA, claudeTui, m, 'stitchmux', bundleB)).toEqual({
    reasons: [],
    unknown: null,
  });

  // Disk digest helper: hashes bundle file, refreshes on replacement, returns null when absent.
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-bundle-stamp-'));
  try {
    const bundleFile = join(dir, 'stitchmux.js');
    writeFileSync(bundleFile, 'console.log("v1");\n');
    const info1 = currentRuntimeBundleInfo(bundleFile);
    expect(info1?.digest).toMatch(/^[0-9a-f]{16}$/);
    writeFileSync(bundleFile, 'console.log("v2-updated");\n');
    utimesSync(bundleFile, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
    const info2 = currentRuntimeBundleInfo(bundleFile);
    expect(info2?.digest).toMatch(/^[0-9a-f]{16}$/);
    expect(info2?.digest).not.toBe(info1?.digest);
    expect(currentRuntimeBundleInfo(null)).toBeNull();
    expect(currentRuntimeBundleInfo(join(dir, 'missing.js'))).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a screen may show an old answer about a restart, but never one about another launch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-restart-'));
  const m = machine({ stateDir: dir });
  const s = session({ name: 'restart-age', dir });
  writeLaunchStamp(s.name, computeStamp(s, m, promptInvocation()));
  expect(restartAnswer(m, s, 60_000).reasons).toEqual([]);
  const edited = { ...s, flags: ['--verbose'] };
  expect(restartAnswer(m, edited, 60_000).reasons).toEqual([]);
  // Asked for now, it is measured now.
  expect(restartAnswer(m, edited, 0).reasons).not.toEqual([]);
  await Bun.sleep(2);
  writeLaunchStamp(s.name, computeStamp(edited, m, promptInvocation()));
  expect(restartAnswer(m, edited, 60_000).reasons).toEqual([]);
});
