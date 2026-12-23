import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeLogin } from '../src/agent/claude/account.ts';
import { claudeLaunchEnv } from '../src/agent/claude/launch.ts';
import {
  selectClaudeProfile,
  verifySessionProfile,
} from '../src/agent/claude/namedProfiles.ts';
import { codexPaidUntil } from '../src/agent/codex/subscription.ts';
import { ClaudeProfilesSchema } from '../src/config/claudeProfileSchema.ts';
import { machineConfigPath } from '../src/config/location.ts';
import { sessionsPath } from '../src/config/paths.ts';
import { profileAllowedForGrant } from '../src/control/grants/policy.ts';
import type { AppGrantRecord } from '../src/control/grants/schema.ts';
import { listProfiles } from '../src/control/host/profileMigration.ts';
import { listHostProfiles, updateHostProfile } from '../src/control/host/profiles.ts';
import { monitoringProfile } from '../src/monitoring/profile.ts';
import { sessionProfileName } from '../src/session/profileName.ts';
import { loadSessions } from '../src/session/registry.ts';
import { HOME } from '../src/util/home.ts';
import { standIn } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function room() {
  const dir = realpathSync(mkdtempSync(join(HOME, 'profiles-')));
  cleanup.push(dir, machineConfigPath());
  mkdirSync(dirname(machineConfigPath()), { recursive: true });
  const profile = (name: string, email?: string, extra: object = {}): string => {
    const home = join(dir, name);
    mkdirSync(home);
    if (email !== undefined)
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          oauthAccount: { accountUuid: `id-${name}`, emailAddress: email, ...extra },
        }),
      );
    return home;
  };
  return { dir, profile };
}

const configure = (value: object) =>
  writeFileSync(machineConfigPath(), JSON.stringify(value));
const configured = () => JSON.parse(readFileSync(machineConfigPath(), 'utf8'));
const grant = (profiles: string[]) => standIn<AppGrantRecord>({ profiles });

test('one list names the profiles, and at most one of them is the login Claude uses by itself', () => {
  const ok = (value: unknown) => ClaudeProfilesSchema.safeParse(value).success;
  expect(
    ok({ '1': { directory: null }, '2': '/a', '3': { directory: '/b', label: 'Work' } }),
  ).toBe(true);
  expect(ok({ '1': { directory: null }, '2': { directory: null } })).toBe(false);
  expect(ok({ default: '/a' })).toBe(false);
  expect(ok({ default: { directory: null, label: 'Mine' } })).toBe(true);
});

test('a session is called what the machine calls its directory now, not when it was made', () => {
  const { dir, profile } = room();
  const second = profile('.claude-second');
  const session = makeSession({
    name: 'agent-a',
    profile: selectClaudeProfile(
      makeMachine({ stateDir: dir, claudeProfiles: { old: second } }),
      'claude',
      'old',
    ),
  });
  const stock = makeSession({ name: 'agent-b' });
  const m = makeMachine({
    stateDir: dir,
    claudeProfiles: { '1': { directory: null }, '2': second },
  });
  expect(sessionProfileName(m, session)).toBe('2');
  expect(sessionProfileName(m, stock)).toBe('1');
  expect(monitoringProfile(m, session)).toEqual({ name: '2', source: 'machine' });
  expect(monitoringProfile(m, stock)).toEqual({ name: '1', source: 'default' });
  expect(() => verifySessionProfile(m, session)).not.toThrow();
  // Both words choose the login Claude uses by itself, and the session keeps it the same way.
  expect(selectClaudeProfile(m, 'claude', '1')).toEqual(
    selectClaudeProfile(m, 'claude', 'default'),
  );
  // Off the list, the directory is no longer a profile of this machine.
  expect(() =>
    verifySessionProfile(makeMachine({ stateDir: dir, claudeProfiles: {} }), session),
  ).toThrow('No Claude profile of this machine');
});

test('a permission for the default profile holds after that profile was given a name', () => {
  const m = makeMachine({ claudeProfiles: { '1': { directory: null }, '2': '/a' } });
  const allowed = (
    profiles: string[],
    name: string | null | undefined,
    agent = 'claude',
  ) => profileAllowedForGrant(m, grant(profiles), agent, name);
  for (const name of ['1', 'default', undefined]) {
    expect(allowed([], name)).toBe(true);
    expect(allowed(['claude:default'], name)).toBe(true);
    expect(allowed(['claude:1'], name)).toBe(true);
    expect(allowed(['claude:2'], name)).toBe(false);
  }
  expect(allowed([], '2')).toBe(false);
  expect(allowed(['claude:default'], '2')).toBe(false);
  expect(allowed(['claude:2'], '2')).toBe(true);
  expect(allowed(['*'], null)).toBe(true);
  expect(allowed(['claude:default'], null)).toBe(false);
  // The name is Claude's: a profile of another agent called the same is not that login.
  expect(allowed([], '1', 'antigravity')).toBe(false);
  expect(allowed(['antigravity:default'], '1', 'antigravity')).toBe(false);
});

test('a profile is shown by its account until a person gives it a label', async () => {
  const { dir, profile } = room();
  const second = profile('.claude-second', 'studio@example.test');
  configure({ claudeProfiles: { '2': second }, ensureInterval: 30 });
  const m = makeMachine({ stateDir: dir, claudeProfiles: { '2': second } });
  const listed = () =>
    listHostProfiles({ ...m, claudeProfiles: configured().claudeProfiles }, null, {
      agent: 'claude',
    }).profiles.map(({ name, label, ownLabel }) => ({ name, label, ownLabel }));
  expect(listed()[1]).toEqual({ name: '2', label: 'studio', ownLabel: false });

  await updateHostProfile(m, { profile: 'default', name: '1' });
  const named = await updateHostProfile(m, { profile: '2', label: 'Work' });
  expect(named.profile).toMatchObject({ name: '2', label: 'Work', ownLabel: true });
  expect(configured()).toEqual({
    claudeProfiles: {
      '1': { directory: null },
      '2': { directory: second, label: 'Work' },
    },
    ensureInterval: 30,
  });
  await updateHostProfile(m, { profile: '2', name: 'team', label: null });
  expect(listed()).toEqual([
    { name: '1', label: null, ownLabel: false },
    { name: 'team', label: 'studio', ownLabel: false },
  ]);
  await expect(updateHostProfile(m, { profile: 'team', name: '1' })).rejects.toThrow(
    'already exists',
  );
  await expect(
    updateHostProfile(m, { profile: 'team', name: 'default' }),
  ).rejects.toThrow('belongs to the login');
  await expect(updateHostProfile(m, { profile: 'none', name: 'x' })).rejects.toThrow(
    'Unknown',
  );
  // `default` still finds it by that word, and takes its own name back.
  await updateHostProfile(m, { profile: 'default', name: 'default' });
  expect(configured().claudeProfiles).toEqual({ team: second });
});

test('an env file does not choose a profile, and says what does', () => {
  const { dir, profile } = room();
  const second = profile('.claude-second');
  const file = join(dir, 'second.env');
  writeFileSync(file, `CLAUDE_CONFIG_DIR=${second}\n`);
  const m = makeMachine({ stateDir: dir, claudeProfiles: { '2': second } });
  const session = makeSession({ name: 'agent-a', dir, envFile: file });
  expect(() => claudeLaunchEnv(m, session)).toThrow('--profile');
  const bound = { ...session, profile: selectClaudeProfile(m, 'claude', '2') };
  expect(claudeLaunchEnv(m, bound).CLAUDE_CONFIG_DIR).toBe(second);
});

test('a machine from before the list is brought to it once, with every session in its place', async () => {
  const { dir, profile } = room();
  const [second, third, fourth] = [
    profile('.claude-second', 'second@example.test'),
    profile('.claude-third', 'third@example.test'),
    profile('.claude-fourth', 'fourth@example.test'),
  ];
  const link = join(dir, 'link');
  symlinkSync(second, link);
  const registry = join(
    process.env.XDG_CONFIG_HOME ?? join(HOME, '.config'),
    'claude-multiprofile',
    'profiles.json',
  );
  mkdirSync(dirname(registry), { recursive: true });
  cleanup.push(dirname(registry));
  writeFileSync(
    registry,
    JSON.stringify({
      version: 1,
      profiles: [
        { name: '2', code: { configDir: second } },
        { name: '3', code: { configDir: third } },
        { name: 'desktop-only', code: null },
      ],
    }),
  );
  const env = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const rows = [
    makeSession({ name: 'stock' }),
    makeSession({
      name: 'by-file',
      envFile: env(
        '2.env',
        `CLAUDE_CONFIG_DIR=${link}/\nCLAUDE_PROFILE_LABEL=2\nANTHROPIC_API_KEY=\n`,
      ),
    }),
    makeSession({
      name: 'with-more',
      envFile: env('more.env', `CLAUDE_CONFIG_DIR=${fourth}\nPROJECT=kept\n`),
    }),
    makeSession({
      name: 'gateway',
      envFile: env(
        'gateway.env',
        `CLAUDE_CONFIG_DIR=${second}\nANTHROPIC_AUTH_TOKEN=placeholder\n`,
      ),
    }),
    makeSession({ name: 'plain', envFile: env('plain.env', 'PROJECT=kept\n') }),
    makeSession({
      name: 'gone',
      envFile: env('gone.env', `CLAUDE_CONFIG_DIR=${dir}/absent\n`),
    }),
    {
      ...makeSession({ name: 'by-registry' }),
      profile: {
        source: 'claude-multiprofile',
        name: '3',
        configDir: third,
        registryPath: registry,
      },
    },
  ].map((row, at) => ({ ...row, uuid: `00000000-0000-4000-8000-00000000000${at}` }));
  configure({ stateDir: dir });
  const before = makeMachine({ stateDir: dir });
  writeFileSync(
    sessionsPath(before),
    `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
  );

  const m = { ...before, claudeProfiles: (await listProfiles(before)).claudeProfiles };
  expect(m.claudeProfiles).toEqual({
    '2': second,
    '3': third,
    'claude-fourth': fourth,
  });
  const after = new Map(loadSessions(m).map((session) => [session.name, session]));
  const names = Object.fromEntries(
    [...after.values()].map((session) => [session.name, sessionProfileName(m, session)]),
  );
  expect(names).toEqual({
    stock: 'default',
    'by-file': '2',
    'with-more': 'claude-fourth',
    gateway: '2',
    plain: 'default',
    gone: 'default',
    'by-registry': '3',
  });
  expect([...after.values()].map(({ uuid }) => uuid)).toEqual(
    rows.map(({ uuid }) => uuid),
  );
  expect(after.get('by-file')?.envFile).toBeUndefined();
  expect(after.get('with-more')?.envFile).toBe(join(dir, 'more.env'));
  expect(after.get('plain')).toEqual(
    loadSessions(m).find(({ name }) => name === 'plain'),
  );
  // Every one of them starts, the gateway with its own token; the one without its directory says so.
  for (const session of after.values())
    if (session.name !== 'gone') expect(() => claudeLaunchEnv(m, session)).not.toThrow();
  const gateway = after.get('gateway');
  if (gateway === undefined) throw new Error('missing');
  expect(claudeLaunchEnv(m, gateway).ANTHROPIC_AUTH_TOKEN).toBe('placeholder');
  const gone = after.get('gone');
  if (gone === undefined) throw new Error('missing');
  expect(() => claudeLaunchEnv(m, gone)).toThrow('CLAUDE_CONFIG_DIR');

  // The second start finds nothing to do.
  const [config, registryRows] = [
    readFileSync(machineConfigPath(), 'utf8'),
    readFileSync(sessionsPath(m), 'utf8'),
  ];
  await listProfiles(m);
  expect(readFileSync(machineConfigPath(), 'utf8')).toBe(config);
  expect(readFileSync(sessionsPath(m), 'utf8')).toBe(registryRows);
});

test('a machine without profiles is not written to', async () => {
  const { dir } = room();
  const m = makeMachine({ stateDir: dir });
  expect(await listProfiles(m)).toBe(m);
  expect(() => readFileSync(machineConfigPath())).toThrow();
});

test('the subscription is what the vendor wrote, and a date that has passed is not one', () => {
  const { dir, profile } = room();
  const home = profile('.claude-second', 'studio@example.test', {
    planDisplayName: 'Max',
    subscriptionCreatedAt: '2026-03-16T08:00:00.000Z',
  });
  expect(claudeLogin(join(home, '.claude.json'))).toEqual({
    email: 'studio@example.test',
    plan: 'Max',
    subscribedAt: '2026-03-16T08:00:00.000Z',
  });
  const odd = profile('.claude-odd', 'odd@example.test', {
    subscriptionCreatedAt: 'soon',
  });
  expect(claudeLogin(join(odd, '.claude.json'))).toMatchObject({ subscribedAt: null });

  const claims = Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': {
        chatgpt_subscription_active_until: '2026-08-19T12:00:00+00:00',
      },
    }),
  ).toString('base64url');
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({ tokens: { id_token: `a.${claims}.c` } }),
  );
  expect(codexPaidUntil(dir, Date.parse('2026-08-01T00:00:00Z'))).toBe(
    '2026-08-19T12:00:00+00:00',
  );
  expect(codexPaidUntil(dir, Date.parse('2026-08-20T00:00:00Z'))).toBeNull();
  expect(codexPaidUntil(join(dir, 'absent'))).toBeNull();
});
