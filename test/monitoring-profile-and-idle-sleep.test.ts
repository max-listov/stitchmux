import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitoringStatusPath } from '../src/config/paths.ts';
import { UNSEEN } from '../src/events/observe.ts';
import { projectMonitoringRow } from '../src/monitoring/project.ts';
import { MonitoringPublisher } from '../src/monitoring/publish.ts';
import { readMonitoringStatus } from '../src/monitoring/read.ts';
import { MonitoringRowReadSchema, MonitoringRowSchema } from '../src/monitoring/schema.ts';
import { makeMachine, makeSession } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function machine(over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-monitoring-profile-'));
  dirs.push(dir);
  return makeMachine({ rcPrefix: 'host-a', stateDir: dir, ...over });
}

const DIGEST = 'a'.repeat(64);

test('each row names its profile by name and source, never by directory or account', () => {
  const m = machine();
  const now = Date.now();
  const row = (profile: unknown) =>
    MonitoringRowSchema.parse(
      projectMonitoringRow(
        m,
        makeSession({ name: 'agent-a', ...(profile === undefined ? {} : { profile }) }),
        undefined,
        null,
        UNSEEN,
        now,
        0,
      ),
    );

  expect(row(undefined).profile).toEqual({ name: 'default', source: 'default' });
  const machineProfile = row({
    source: 'machine',
    name: 'team',
    configDir: '/Users/u/.claude-team',
    accountDigest: DIGEST,
  });
  expect(machineProfile.profile).toEqual({ name: 'team', source: 'machine' });
  const multi = row({
    source: 'claude-multiprofile',
    name: '2',
    configDir: '/Users/u/.claude-2',
    registryPath: '/Users/u/.config/claude-multiprofile/profiles.json',
  });
  expect(multi.profile).toEqual({ name: '2', source: 'claude-multiprofile' });
  for (const r of [machineProfile, multi]) {
    expect(JSON.stringify(r.profile)).not.toContain('/Users/u');
    expect(JSON.stringify(r)).not.toContain(DIGEST);
  }
});

test('a session whose env file declares CLAUDE_CONFIG_DIR names that profile, not the default', () => {
  const m = machine();
  const envFile = join(m.stateDir, 'claude-2.env');
  writeFileSync(envFile, `CLAUDE_CONFIG_DIR=${join(m.stateDir, '.claude-second')}\n`);
  const row = (over: Record<string, unknown>) =>
    MonitoringRowSchema.parse(
      projectMonitoringRow(
        m,
        makeSession({ name: 'agent-a', ...over }),
        undefined,
        null,
        UNSEEN,
        Date.now(),
        0,
      ),
    );
  const declared = row({ envFile });
  expect(declared.profile).toEqual({ name: 'claude-second', source: 'env-file' });
  expect(JSON.stringify(declared.profile)).not.toContain(m.stateDir);
  // An env file that declares no profile directory leaves the session on the default login.
  const plain = join(m.stateDir, 'plain.env');
  writeFileSync(plain, 'PROJECT_LABEL=kept\n');
  expect(row({ envFile: plain }).profile).toEqual({ name: 'default', source: 'default' });
  // Only Claude reads CLAUDE_CONFIG_DIR.
  expect(row({ envFile, agent: 'codex' }).profile).toEqual({ name: 'default', source: 'default' });
});

test('a row from a producer before profiles reads, and an unknown source reads as unknown', () => {
  const m = machine();
  const row = MonitoringRowSchema.parse(
    projectMonitoringRow(
      m,
      makeSession({ name: 'agent-a' }),
      undefined,
      null,
      UNSEEN,
      Date.now(),
      0,
    ),
  );
  const { profile: _profile, ...older } = row;
  expect(MonitoringRowReadSchema.parse(older).profile).toBeUndefined();
  expect(
    MonitoringRowReadSchema.parse({ ...row, profile: { name: 'x', source: 'cloud' } }).profile,
  ).toEqual({ name: 'x', source: 'unknown' });
});

test('the snapshot carries the idle-sleep rule the daemon applies: defaults, or as configured', async () => {
  const defaults = machine();
  const p = new MonitoringPublisher();
  p.begin(defaults);
  await p.publish(defaults);
  expect(readMonitoringStatus(defaults).snapshot?.idleSleep).toEqual({
    enabled: false,
    idleAfterMinutes: 60,
    minAwakePerProfile: 1,
    checkIntervalSeconds: 60,
  });

  const set = machine({
    idleSleep: {
      enabled: true,
      idleAfterMinutes: 15,
      minAwakePerProfile: 0,
      checkIntervalSeconds: 30,
    },
  });
  const q = new MonitoringPublisher();
  q.begin(set);
  await q.publish(set);
  expect(readMonitoringStatus(set).snapshot?.idleSleep).toEqual({
    enabled: true,
    idleAfterMinutes: 15,
    minAwakePerProfile: 0,
    checkIntervalSeconds: 30,
  });
});

test('a snapshot from a producer before the idle-sleep rule still reads', async () => {
  const m = machine();
  const p = new MonitoringPublisher();
  p.begin(m);
  const published = await p.publish(m);
  const { idleSleep: _rule, ...older } = published;
  writeFileSync(monitoringStatusPath(m), JSON.stringify(older), { mode: 0o600 });
  const read = readMonitoringStatus(m);
  expect(read.status).toBe('live');
  expect(read.snapshot?.idleSleep).toBeUndefined();
});
