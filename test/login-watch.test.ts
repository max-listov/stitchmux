import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountLines } from '../src/commands/accounts.ts';
import { cmdProfiles } from '../src/commands/profiles.ts';
import { fleetAccounts } from '../src/fleet/accounts.ts';
import { refreshPeers } from '../src/fleet/peerAccounts.ts';
import { loginTouchedAt } from '../src/quota/loginFiles.ts';
import { type SessionRun, watchLogins } from '../src/quota/loginWatch.ts';
import { probeClaude } from '../src/quota/probeClaude.ts';
import type { ProbeOutcome, ProbeTarget } from '../src/quota/probeEnv.ts';
import {
  nextQuotaRecord,
  quotaProbeSkipReason,
  refreshQuota,
} from '../src/quota/refresh.ts';
import { readQuotaRecord, writeQuotaRecord } from '../src/quota/store.ts';
import type { ProfileView } from '../src/quota/view.ts';
import type { Session } from '../src/types.ts';
import { inProfile, makeMachine, makeSession, UUID } from './helpers.ts';

// A profile whose login ended stopped six sessions for four days and nobody was told; a profile
// signed in again went on being reported "not signed in" for up to an hour, and its sessions stayed
// dead until someone restarted them by hand. These tests hold the four answers to that.

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-login-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const TARGET: ProbeTarget = {
  provider: 'claude',
  key: 'claude:default',
  home: null,
  envFile: null,
};

const known = (observedAt: string) => ({
  answer: 'known' as const,
  plan: 'max',
  windows: [],
  observedAt,
  source: 'probe' as const,
  error: null,
});

/** A profile directory with a login file, one session under it, and a machine of its own. */
function profileFixture(name: string, sessionNames: string[] = [`agent-${name}`]) {
  const profile = join(tmp(), `.claude-${name}`);
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    join(profile, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: `${name}@example.test` } }),
  );
  const sessions = sessionNames.map((n) =>
    makeSession({ name: n, uuid: UUID, profile: inProfile(profile) }),
  );
  const m = makeMachine({ stateDir: tmp(), rcPrefix: 'host-a' });
  return { m, profile, sessions, key: `claude:${profile}` };
}

test('the Claude probe says signed out as such, carries when the login ends, and treats an ended login as signed out', async () => {
  const bin = tmp();
  const m = (claudeBin: string) => makeMachine({ claudeBin, stateDir: tmp() });
  const out = script(join(bin, 'out'), `echo '{"loggedIn":false}'`);
  expect(await probeClaude(m(out), TARGET)).toEqual({
    ok: false,
    error: 'the profile is not signed in',
    signedOut: true,
  });
  const ends = '2099-01-12T21:07:07.443Z';
  const signedIn = script(
    join(bin, 'in'),
    `echo '{"loggedIn":true,"authMethod":"api-key","apiProvider":"bedrock","email":"x@example.test","loginExpiresAt":"${ends}"}'`,
  );
  const ok = await probeClaude(m(signedIn), TARGET);
  expect(ok).toMatchObject({ ok: true, loginExpiresAt: ends });
  const ended = script(
    join(bin, 'ended'),
    `echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"x@example.test","loginExpiresAt":"2001-01-01T00:00:00Z"}'`,
  );
  expect(await probeClaude(m(ended), TARGET)).toEqual({
    ok: false,
    error: "the profile's login has expired",
    signedOut: true,
  });
});

test('a signed-out episode starts at its first answer, survives a timeout, and ends at a good answer', () => {
  const target = { ...TARGET, sessions: [] };
  const out: ProbeOutcome = {
    ok: false,
    error: 'the profile is not signed in',
    signedOut: true,
  };
  const first = nextQuotaRecord(target, null, out, Date.parse('2026-12-12T09:00:00Z'));
  expect(first.signedOutAt).toBe('2026-12-12T09:00:00.000Z');
  const second = nextQuotaRecord(target, first, out, Date.parse('2026-12-12T10:00:00Z'));
  expect(second.signedOutAt).toBe('2026-12-12T09:00:00.000Z');
  const timeout = nextQuotaRecord(
    target,
    second,
    { ok: false, error: 'claude auth status timed out' },
    Date.parse('2026-12-12T11:00:00Z'),
  );
  expect(timeout.signedOutAt).toBe('2026-12-12T09:00:00.000Z');
  const back = nextQuotaRecord(
    target,
    timeout,
    {
      ok: true,
      label: 'x@example.test',
      plan: 'max',
      provider: 'claude',
      limits: known('2026-12-16T12:30:00.000Z'),
      loginExpiresAt: '2027-01-12T21:07:07.443Z',
    },
    Date.parse('2026-12-16T12:30:00Z'),
  );
  expect(back).toMatchObject({
    signedOutAt: null,
    error: null,
    failures: 0,
    loginExpiresAt: '2027-01-12T21:07:07.443Z',
  });
});

test('a failed profile signed in after its last attempt is asked at once, not after its back-off', () => {
  const attemptedAt = '2026-12-16T12:13:00.000Z';
  const record = {
    key: 'claude:/p',
    provider: 'claude' as const,
    label: 'x@example.test',
    plan: 'max',
    accountProvider: 'claude',
    limits: null,
    error: 'the profile is not signed in',
    attemptedAt,
    failures: 112,
    loginExpiresAt: null,
    signedOutAt: '2026-12-12T09:00:00.000Z',
  };
  const now = Date.parse('2026-12-16T12:30:00Z');
  const base = {
    force: false,
    probeMode: 'auto' as const,
    identityChanged: false,
    record,
    now,
    refreshMs: 15 * 60_000,
  };
  // Negative control: the login files were not touched since the failure — the back-off holds.
  expect(
    quotaProbeSkipReason({ ...base, loginTouchedAt: Date.parse('2026-12-12T08:00:00Z') }),
  ).toBe('backing-off');
  expect(quotaProbeSkipReason({ ...base, loginTouchedAt: null })).toBe('backing-off');
  // The sign-in at 12:26 rewrote the credentials after the 12:13 attempt: ask now.
  expect(
    quotaProbeSkipReason({ ...base, loginTouchedAt: Date.parse('2026-12-16T12:26:00Z') }),
  ).toBeNull();
});

test('a refresh re-reads a signed-out profile the moment its credentials are written', async () => {
  const { m, profile, sessions, key } = profileFixture('relogin');
  let signedIn = false;
  const ask = async (): Promise<ProbeOutcome> =>
    signedIn
      ? {
          ok: true,
          label: 'relogin@example.test',
          plan: 'max',
          provider: 'claude',
          limits: known(new Date().toISOString()),
          loginExpiresAt: '2099-01-01T00:00:00.000Z',
        }
      : { ok: false, error: 'the profile is not signed in', signedOut: true };
  await refreshQuota(m, sessions, { ask, force: true, scan: false });
  expect(readQuotaRecord(key)?.signedOutAt).not.toBeNull();
  // Old credentials from before the attempt: backing off, the stale failure stands.
  const credentials = join(profile, '.credentials.json');
  writeFileSync(credentials, '{}');
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(credentials, old, old);
  utimesSync(join(profile, '.claude.json'), old, old);
  signedIn = true;
  const held = await refreshQuota(m, sessions, { ask, scan: false });
  expect(held.find((r) => r.key === key)).toMatchObject({
    action: 'skipped',
    why: 'backing-off',
  });
  // The sign-in writes the credentials: the next pass asks and the failure is gone.
  const later = new Date(Date.now() + 1000);
  utimesSync(credentials, later, later);
  expect(loginTouchedAt(m, { provider: 'claude', home: profile, envFile: null })).toBe(
    later.getTime(),
  );
  const asked = await refreshQuota(m, sessions, { ask, scan: false });
  expect(asked.find((r) => r.key === key)).toMatchObject({ action: 'probed', ok: true });
  expect(readQuotaRecord(key)).toMatchObject({
    error: null,
    signedOutAt: null,
    loginExpiresAt: '2099-01-01T00:00:00.000Z',
  });
});

async function writeRecord(key: string, over: Record<string, unknown>): Promise<void> {
  await writeQuotaRecord({
    key,
    provider: 'claude',
    label: 'owner-a@example.test',
    plan: 'max',
    accountProvider: 'claude',
    limits: null,
    error: null,
    attemptedAt: new Date().toISOString(),
    failures: 0,
    ...over,
  });
}

test('the owner hears once that a profile is signed out, and its sessions are restarted when it is back', async () => {
  const { m, sessions, key } = profileFixture('watch', [
    'agent-idle',
    'agent-busy',
    'agent-asleep',
  ]);
  const letters: string[] = [];
  const restarted: string[] = [];
  const runs = new Map<string, SessionRun>([
    ['agent-idle', { running: true, state: 'idle', sleeping: false }],
    ['agent-busy', { running: true, state: 'working', sleeping: false }],
    ['agent-asleep', { running: false, state: 'stopped', sleeping: true }],
  ]);
  const deps = {
    tell: (body: string) => letters.push(body),
    runs: async () => runs,
    restart: async (s: Session) => {
      restarted.push(s.name);
    },
  };
  // Signed in and nothing ending: no letter.
  await writeRecord(key, { loginExpiresAt: '2099-01-01T00:00:00.000Z' });
  await watchLogins(m, sessions, deps);
  expect(letters).toEqual([]);

  await writeRecord(key, {
    error: 'the profile is not signed in',
    failures: 1,
    signedOutAt: '2026-12-12T09:00:00.000Z',
  });
  await watchLogins(m, sessions, deps);
  await watchLogins(m, sessions, deps);
  expect(letters).toHaveLength(1);
  expect(letters[0]).toContain('host-a: Claude profile');
  expect(letters[0]).toContain('is signed out');
  expect(letters[0]).toContain('agent-idle, agent-busy, agent-asleep');
  expect(letters[0]).toContain('claude auth login');
  expect(restarted).toEqual([]);

  await writeRecord(key, { loginExpiresAt: '2099-01-01T00:00:00.000Z' });
  await watchLogins(m, sessions, deps);
  expect(restarted).toEqual(['agent-idle']);
  expect(letters).toHaveLength(2);
  expect(letters[1]).toContain('is signed in again');
  expect(letters[1]).toContain('restarted: agent-idle');
  expect(letters[1]).toContain('still working: agent-busy');
  // Told and restarted once: another pass does nothing.
  await watchLogins(m, sessions, deps);
  expect(letters).toHaveLength(2);
  expect(restarted).toEqual(['agent-idle']);
});

test('a login that ends within three days is said once; one further away, or on an unused profile, is not', async () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  const used = profileFixture('ending');
  const letters: string[] = [];
  const deps = { now, tell: (body: string) => letters.push(body) };
  await writeRecord(used.key, { loginExpiresAt: '2026-12-20T17:07:00.000Z' });
  await watchLogins(used.m, used.sessions, deps);
  expect(letters).toEqual([]);
  await writeRecord(used.key, { loginExpiresAt: '2026-12-18T20:42:00.000Z' });
  await watchLogins(used.m, used.sessions, deps);
  await watchLogins(used.m, used.sessions, deps);
  expect(letters).toHaveLength(1);
  expect(letters[0]).toContain('the login ends in 2d8h');
  expect(letters[0]).toContain('agent-ending');
  // A profile nobody runs a session under stops nothing: not watched.
  const unused = profileFixture('unused', []);
  await writeRecord(unused.key, {
    error: 'the profile is not signed in',
    failures: 3,
    signedOutAt: '2026-12-12T09:00:00.000Z',
  });
  await watchLogins(unused.m, unused.sessions, deps);
  expect(letters).toHaveLength(1);
});

const view = (over: Partial<ProfileView>): ProfileView => ({
  key: 'claude:default',
  provider: 'claude',
  account: {
    label: 'shared@example.test',
    organization: null,
    subscription: null,
    provider: 'claude',
  },
  limits: known(new Date().toISOString()),
  error: null,
  attemptedAt: new Date().toISOString(),
  home: null,
  name: 'default',
  label: 'shared',
  subscribedAt: null,
  paidUntil: null,
  sessions: ['agent-a'],
  identityChanged: false,
  loginExpiresAt: null,
  signedOutAt: null,
  ...over,
});

test('a failing sign-in where nothing runs does not mark the account, and each login end is listed', () => {
  const now = Date.now();
  const lines = accountLines(
    fleetAccounts([], now, [
      {
        machine: 'host-a',
        view: view({ loginExpiresAt: new Date(now + 2 * 86_400_000).toISOString() }),
      },
      {
        machine: 'host-c',
        view: view({
          sessions: [],
          error: 'the profile is not signed in',
          signedOutAt: new Date(now).toISOString(),
        }),
      },
    ]),
    now,
  );
  expect(lines.some((l) => l.includes('probe failed'))).toBe(false);
  expect(lines).toContain(
    '    not in use: host-c default — the profile is not signed in (no sessions there)',
  );
  expect(lines.find((l) => l.startsWith('    login ends'))).toMatch(
    /^ {4}login ends ⚠ host-a default in 1d23h|^ {4}login ends ⚠ host-a default in 2d/,
  );

  // Positive control: the same failure where a session runs is the account's problem.
  const used = accountLines(
    fleetAccounts([], now, [
      {
        machine: 'host-b',
        view: view({
          home: '/home/user/.claude-2',
          name: '2',
          error: 'the profile is not signed in',
          signedOutAt: new Date(now - 3_600_000).toISOString(),
        }),
      },
    ]),
    now,
  );
  expect(used.find((l) => l.includes('signed out:'))).toContain(
    'signed out: host-b 2 since 1h ago — 1 session(s) there cannot work',
  );
});

test('a fleet refresh asks every other machine to re-read its own profiles, and names the one it could not', async () => {
  const m = makeMachine({
    stateDir: tmp(),
    rcPrefix: 'host-a',
    fleet: { 'host-b': 'ssh-b', 'host-c': 'ssh-c' },
  });
  const asked: string[][] = [];
  const answers = await refreshPeers(m, async (_m, machine, _alias, argv) => {
    asked.push([machine, ...argv]);
    return machine === 'host-b'
      ? {
          code: 0,
          stdout: '{}',
          stderr: '',
          transportFailed: false,
          delivery: 'received',
        }
      : {
          code: 1,
          stdout: '',
          stderr: '',
          transportFailed: true,
          delivery: 'not-sent',
          failureDetail: 'unreachable',
        };
  });
  expect(asked.map((a) => a[0]).sort()).toEqual(['host-b', 'host-c']);
  expect(asked[0]?.slice(1)).toEqual([
    'stitchmux',
    'accounts',
    '--refresh',
    '--local',
    '--json',
  ]);
  expect(answers).toContainEqual({ machine: 'host-b', ok: true, error: null });
  expect(answers).toContainEqual({ machine: 'host-c', ok: false, error: 'unreachable' });
});

test('profiles login signs a Claude profile in with the vendor program, as that profile', async () => {
  const dir = tmp();
  const profile = join(dir, '.claude-work');
  mkdirSync(profile, { recursive: true });
  const seen = join(dir, 'seen');
  const claude = script(
    join(dir, 'claude'),
    `case "$1 $2" in
  "auth login") echo "$CLAUDE_CONFIG_DIR" > ${seen}; touch "$CLAUDE_CONFIG_DIR/.signed" ;;
  "auth status") if [ -f "$CLAUDE_CONFIG_DIR/.signed" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","email":"work@example.test","loginExpiresAt":"2099-01-01T00:00:00Z"}'; else echo '{"loggedIn":false}'; exit 1; fi ;;
esac`,
  );
  const config = join(dir, 'machine.json');
  writeFileSync(
    config,
    JSON.stringify({
      rcPrefix: 'host-a',
      claudeBin: claude,
      claudeProfiles: { work: profile },
    }),
  );
  const previous = process.env.STITCHMUX_CONFIG;
  process.env.STITCHMUX_CONFIG = config;
  try {
    // Before: signed out — doctor says so.
    expect(await cmdProfiles(['doctor', '--profile', 'work'])).toBe(1);
    expect(await cmdProfiles(['login', '--profile', 'work'])).toBe(0);
    expect(await Bun.file(seen).text()).toContain('.claude-work');
    expect(await cmdProfiles(['doctor', '--profile', 'work'])).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = previous;
  }
});
