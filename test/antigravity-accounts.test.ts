import { expect, test } from 'bun:test';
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
import {
  antigravityAuthoritativeFileAccount,
  antigravityCanProbeUsage,
  antigravityFileAccount,
  antigravityFileAccountDigest,
} from '../src/agent/antigravity/account.ts';
import { antigravityTierName } from '../src/agent/antigravity/catalog.ts';
import {
  selectAntigravityProfile,
  verifyAntigravityProfile,
} from '../src/agent/antigravity/namedProfiles.ts';
import { antigravityDirFlags } from '../src/agent/antigravity/preflight.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import { STATE_DIR } from '../src/config/paths.ts';
import { getHostProfileAuthStatus } from '../src/control/host/profileAuth.ts';
import { listHostProfiles } from '../src/control/host/profiles.ts';
import { fleetAccounts, fleetMachineProfiles } from '../src/fleet/accounts.ts';
import { peerListMachine } from '../src/fleet/fleetList.ts';
import { packListAnswer } from '../src/fleet/peerRead.ts';
import {
  parseAntigravityLogIdentity,
  parseAntigravityUsage,
} from '../src/quota/antigravityUsage.ts';
import { probeAntigravity } from '../src/quota/probeAntigravity.ts';
import { writeQuotaRecord } from '../src/quota/store.ts';
import { antigravityProfileEmail, profileViews } from '../src/quota/view.ts';
import { planWindowLabel } from '../src/runtime/planLimits.ts';
import { standIn } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

const NOW = Date.parse('2026-11-28T00:00:00.000Z');
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

test('parseAntigravityUsage inverts remaining_fraction, normalizes epoch-0 reset, skips disabled buckets, and refuses model turns', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    conversation_id: '',
    usage: { total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly',
                window: 'weekly',
                remaining_fraction: 0.04,
                reset_time: '2026-12-01T10:00:00Z',
              },
              {
                id: 'gemini-5h',
                name: '5-Hour',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '1970-01-01T00:00:00Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly',
                window: 'weekly',
                remaining_fraction: 0,
                reset_time: '2026-12-01T10:00:00Z',
              },
              {
                id: '3p-5h',
                name: '5-Hour',
                window: '5h',
                remaining_fraction: 1,
                reset_time: null,
                disabled: true,
              },
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAntigravityUsage(sample, NOW);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.limits.answer).toBe('known');
  expect(parsed.limits.source).toBe('probe');
  // Disabled 3p-5h is omitted; 3 active windows remain.
  expect(parsed.limits.windows).toEqual([
    {
      key: 'gemini-weekly',
      label: 'Weekly',
      percent: 96,
      windowMinutes: 10080,
      resetsAt: '2026-12-01T10:00:00.000Z',
      scope: 'Gemini Models',
    },
    {
      key: 'gemini-5h',
      label: '5-Hour',
      percent: 0,
      windowMinutes: 300,
      resetsAt: null,
      scope: 'Gemini Models',
    },
    {
      key: '3p-weekly',
      label: 'Weekly',
      percent: 100,
      windowMinutes: 10080,
      resetsAt: '2026-12-01T10:00:00.000Z',
      scope: 'Claude and GPT models',
    },
  ]);
  const [firstWindow, secondWindow] = parsed.limits.windows;
  expect(firstWindow).toBeDefined();
  expect(secondWindow).toBeDefined();
  if (firstWindow) expect(planWindowLabel(firstWindow)).toBe('7d Gemini Models');
  if (secondWindow) expect(planWindowLabel(secondWindow)).toBe('5h Gemini Models');

  // Negative controls: model turn, wrong command, failed status must all be refused.
  const modelTurn = JSON.parse(sample);
  modelTurn.num_turns = 1;
  expect(parseAntigravityUsage(JSON.stringify(modelTurn), NOW)).toMatchObject({
    ok: false,
  });

  const otherCmd = JSON.parse(sample);
  otherCmd.command.name = 'status';
  expect(parseAntigravityUsage(JSON.stringify(otherCmd), NOW)).toMatchObject({
    ok: false,
  });

  const failedStatus = JSON.parse(sample);
  failedStatus.status = 'ERROR';
  expect(parseAntigravityUsage(JSON.stringify(failedStatus), NOW)).toMatchObject({
    ok: false,
  });
});

test('parseAntigravityLogIdentity reads authenticated email without touching credentials', () => {
  const log = [
    'I1128 07:08:00.554013 1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)',
    'I1128 07:08:00.554035 1 server_oauth.go:221] applyAuthResult: email=agent-a@example.test, authMethod=consumer, quotaProject=',
    'I1128 07:08:00.554046 1 server_oauth.go:226] OAuth: authenticated successfully as agent-a@example.test',
  ].join('\n');
  expect(parseAntigravityLogIdentity(log)).toEqual({
    email: 'agent-a@example.test',
    authMethod: 'consumer',
  });
  expect(parseAntigravityLogIdentity('no auth lines here')).toEqual({
    email: null,
    authMethod: null,
  });
  expect(
    antigravityTierName({
      antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra' } },
    }),
  ).toBe('Google AI Ultra');
  // Two plans have this name, and only the id tells which one it is.
  const ultra = (id: string) =>
    antigravityTierName({ antigravity: { tier: { name: 'Google AI Ultra', id } } });
  expect(ultra('g1-ultra-lite-tier')).toBe('Google AI Ultra 5x');
  expect(ultra('g1-ultra-tier')).toBe('Google AI Ultra 20x');
  expect(antigravityTierName(undefined)).toBeNull();
});

test('antigravityCanProbeUsage refuses unauthenticated profiles before spawning agy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-gate-'));
  const emptyDir = join(root, 'empty');
  const signedDir = join(root, 'signed');
  const spawnMarker = join(root, 'spawned');
  mkdirSync(emptyDir, { recursive: true });
  mkdirSync(signedDir, { recursive: true });
  writeFileSync(
    join(signedDir, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'never-read-by-stitchmux' },
      auth_method: 'consumer',
      id_token_email: 'agent-file@example.test',
    }),
  );
  const bin = join(root, 'agy');
  writeFileSync(bin, `#!/bin/sh\necho ran > "${spawnMarker}"\nexit 0\n`, { mode: 0o700 });

  try {
    // Named/file-backed profile without token file is refused fail-closed.
    expect(
      await antigravityCanProbeUsage(emptyDir, { forceFileStorage: true }),
    ).toMatchObject({
      ok: false,
    });
    // macOS default profile with negative metadata Keychain probe is refused fail-closed.
    writeFileSync(join(emptyDir, 'installation_id'), 'id\n');
    expect(
      await antigravityCanProbeUsage(emptyDir, {
        forceFileStorage: false,
        platform: 'darwin',
        keychainProbe: async () => false,
      }),
    ).toMatchObject({ ok: false });
    // Linux default profile without token file is refused fail-closed.
    expect(
      await antigravityCanProbeUsage(emptyDir, {
        forceFileStorage: false,
        platform: 'linux',
      }),
    ).toMatchObject({ ok: false });
    // Signed file-backed profile passes the gate with source='file' and reads only email metadata.
    expect(await antigravityCanProbeUsage(signedDir, { forceFileStorage: true })).toEqual(
      {
        ok: true,
        source: 'file',
      },
    );
    // macOS default checks Keychain before any fallback token file, distinguishing source='keychain'
    // from source='file'.
    let keychainChecked = false;
    expect(
      await antigravityCanProbeUsage(signedDir, {
        forceFileStorage: false,
        platform: 'darwin',
        keychainProbe: async () => {
          keychainChecked = true;
          return true;
        },
      }),
    ).toEqual({ ok: true, source: 'keychain' });
    expect(keychainChecked).toBe(true);
    let fallbackChecked = false;
    expect(
      await antigravityCanProbeUsage(signedDir, {
        forceFileStorage: false,
        platform: 'darwin',
        keychainProbe: async () => {
          fallbackChecked = true;
          return false;
        },
      }),
    ).toEqual({ ok: true, source: 'file' });
    expect(fallbackChecked).toBe(true);
    expect(
      await antigravityCanProbeUsage(signedDir, {
        forceFileStorage: false,
        platform: 'linux',
      }),
    ).toEqual({ ok: true, source: 'file' });
    expect(antigravityFileAccount(signedDir)).toEqual({
      label: 'agent-file@example.test',
      organization: null,
      subscription: null,
      provider: 'antigravity',
    });

    // End-to-end negative control: probeAntigravity does NOT spawn the binary when unsigned.
    const m = makeMachine({ antigravityBin: bin, antigravityDataDir: emptyDir });
    const refused = await probeAntigravity(m, {
      provider: 'antigravity',
      key: `antigravity:${emptyDir}`,
      home: emptyDir,
      envFile: null,
    });
    expect(refused.ok).toBe(false);
    expect(() => readFileSync(spawnMarker)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('antigravityDirFlags uses relative --app_data_dir under ~/.gemini and adds --gemini_dir outside', () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-flags-'));
  try {
    expect(antigravityDirFlags(join(root, '.gemini', 'antigravity-cli'), root)).toEqual(
      [],
    );
    expect(antigravityDirFlags(join(root, '.gemini', 'antigravity-cli-2'), root)).toEqual(
      ['--app_data_dir', 'antigravity-cli-2'],
    );
    expect(antigravityDirFlags(join(root, 'custom', 'profile-a'), root)).toEqual([
      '--gemini_dir',
      join(root, 'custom'),
      '--app_data_dir',
      'profile-a',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fleetAccounts keeps unlabelled measured profiles separate per machine and merges remote 0-session profiles', () => {
  const limits = {
    answer: 'known' as const,
    plan: 'Google AI Ultra',
    source: 'probe' as const,
    observedAt: new Date(NOW).toISOString(),
    error: null,
    windows: [
      {
        key: 'gemini-weekly',
        label: 'Weekly',
        percent: 96,
        windowMinutes: 10080,
        resetsAt: '2026-12-01T10:00:00.000Z',
        scope: 'Gemini Models',
      },
    ],
  };

  // Unlabelled profiles on two machines must never merge into one row.
  const unlabelled = fleetAccounts([], NOW, [
    {
      machine: 'host-a',
      view: {
        key: 'antigravity:default',
        provider: 'antigravity',
        account: null,
        limits,
        error: null,
        attemptedAt: new Date(NOW).toISOString(),
        home: null,
        name: 'default',
        label: null,
        subscribedAt: null,
        paidUntil: null,
        sessions: [],
        identityChanged: false,
        loginExpiresAt: null,
        signedOutAt: null,
      },
    },
    {
      machine: 'host-b',
      view: {
        key: 'antigravity:default',
        provider: 'antigravity',
        account: null,
        limits,
        error: null,
        attemptedAt: new Date(NOW).toISOString(),
        home: null,
        name: 'default',
        label: null,
        subscribedAt: null,
        paidUntil: null,
        sessions: [],
        identityChanged: false,
        loginExpiresAt: null,
        signedOutAt: null,
      },
    },
  ]);
  expect(unlabelled.map((a) => [a.id, a.label, a.provider])).toEqual([
    ['antigravity:host-a:default', 'host-a:default', 'antigravity'],
    ['antigravity:host-b:default', 'host-b:default', 'antigravity'],
  ]);

  // Remote peer's 0-session Antigravity profile arrives via packed `_peer-read list` payload.
  const packed = packListAnswer(
    {
      version: '0.96.2',
      generatedAt: new Date(NOW).toISOString(),
      rcPrefix: 'host-b',
      stateDir: '/tmp/state',
      release: {
        current: '0.96.2',
        latest: null,
        latestAt: null,
        checkedAt: null,
        ok: true,
        checksOverdue: false,
      },
      sessions: [],
      inventory: null,
      profiles: [
        {
          key: 'antigravity:default',
          provider: 'antigravity',
          account: {
            label: 'remote-ag@example.test',
            organization: null,
            subscription: null,
            provider: 'antigravity',
          },
          limits,
          error: null,
          attemptedAt: new Date(NOW).toISOString(),
          home: null,
          sessions: [],
          loginExpiresAt: null,
          signedOutAt: null,
        },
      ],
    },
    new Set(),
  );
  const remoteMachine = peerListMachine('host-b', 'ssh-b', {
    code: 0,
    stdout: JSON.stringify(packed),
    stderr: '',
    transportFailed: false,
    delivery: 'received',
  });
  expect(remoteMachine.ok).toBe(true);
  const allProfiles = fleetMachineProfiles([remoteMachine], []);
  const accounts = fleetAccounts([remoteMachine], NOW, allProfiles);
  expect(accounts).toHaveLength(1);
  expect(accounts[0]?.id).toBe('antigravity:remote-ag@example.test');
  expect(accounts[0]?.profiles).toEqual([
    {
      machine: 'host-b',
      profile: 'default',
      sessions: 0,
      error: null,
      attemptedAt: new Date(NOW).toISOString(),
      loginExpiresAt: null,
      signedOutAt: null,
      name: 'default',
      label: null,
    },
  ]);
});

test('stitchmux accounts --local --refresh discovers and probes Antigravity end-to-end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-ag-cmd-'));
  const home = join(root, 'home');
  const agDir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(agDir, { recursive: true });
  writeFileSync(
    join(agDir, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'stub' },
      auth_method: 'consumer',
      id_token_email: 'ag-user@example.test',
    }),
  );
  const agy = join(root, 'agy');
  const invocationsFile = join(root, 'invocations.jsonl');
  const namedUnderGemini = join(home, '.gemini', 'antigravity-cli-two');
  const namedExternal = join(root, 'custom', 'profile-ext');
  mkdirSync(namedUnderGemini, { recursive: true });
  mkdirSync(namedExternal, { recursive: true });
  writeFileSync(
    join(namedUnderGemini, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'stub-two' },
      auth_method: 'consumer',
      id_token_email: 'ag-two@example.test',
    }),
  );
  writeFileSync(
    join(namedExternal, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'stub-ext' },
      auth_method: 'consumer',
      id_token_email: 'ag-ext@example.test',
    }),
  );
  writeFileSync(
    agy,
    `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('-p') || args.includes('/usage') || args.includes('--print')) {
  console.error('forbidden print-mode invocation');
  process.exit(2);
}
const usageIdx = args.indexOf('usage');
if (usageIdx < 0) {
  console.error('missing usage subcommand');
  process.exit(2);
}
const globalArgs = args.slice(0, usageIdx);
const subArgs = args.slice(usageIdx + 1);
for (const flag of ['--log-file', '--app_data_dir', '--gemini_dir']) {
  if (subArgs.includes(flag)) {
    console.error('Error: flags provided but not defined: ' + flag.slice(1));
    process.exit(2);
  }
}
if (!subArgs.includes('--json')) {
  console.error('missing --json flag');
  process.exit(2);
}
const logIdx = globalArgs.indexOf('--log-file');
if (logIdx < 0 || !globalArgs[logIdx + 1]) {
  console.error('missing global --log-file before usage');
  process.exit(2);
}
appendFileSync(
  ${JSON.stringify(invocationsFile)},
  JSON.stringify({
    args,
    forceFile: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
  }) + '\\n',
);
const appDirIdx = globalArgs.indexOf('--app_data_dir');
const appDir = appDirIdx >= 0 ? globalArgs[appDirIdx + 1] : null;
const email =
  appDir === 'antigravity-cli-two'
    ? 'ag-two@example.test'
    : appDir === 'profile-ext'
      ? 'ag-ext@example.test'
      : 'ag-user@example.test';
await Bun.write(globalArgs[logIdx + 1], \`applyAuthResult: email=\${email}, authMethod=consumer\\n\`);
console.log(JSON.stringify({
  status: 'SUCCESS',
  num_turns: 0,
  conversation_id: '',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: '2026-12-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
}));
`,
  );
  chmodSync(agy, 0o755);
  const tmux = join(root, 'tmux');
  writeFileSync(tmux, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const claude = join(root, 'claude');
  writeFileSync(claude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const state = join(root, 'state');
  const machine = MachineConfigSchema.parse({
    claudeBin: claude,
    antigravityBin: agy,
    antigravityDataDir: agDir,
    antigravityProfiles: {
      two: { dataDir: namedUnderGemini },
      ext: { dataDir: namedExternal },
    },
    tmuxBin: tmux,
    projectsDir: join(root, 'claude-projects'),
    codexSessionsDir: join(root, 'codex-sessions'),
    rcPrefix: 'host-a',
    stateDir: state,
    bootLabel: 'stitchmux-test.service',
  });
  const config = join(root, 'machine.json');
  writeFileSync(config, JSON.stringify(machine));

  try {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
      if (value !== undefined) env[key] = value;
    env.STITCHMUX_CONFIG = config;
    env.STITCHMUX_STATE_DIR = state;
    env.HOME = home;
    delete env.CLAUDE_CONFIG_DIR;

    const proc = Bun.spawn(['bun', CLI, 'accounts', '--local', '--refresh', '--json'], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    const answer = standIn<{
      accounts: {
        id: string;
        provider: string | null;
        limits: { source: string; windows: { key: string; percent: number }[] } | null;
      }[];
      problems: unknown[];
    }>(JSON.parse(stdout));
    const ag = answer.accounts.find((a) => a.id === 'antigravity:ag-user@example.test');
    const agTwo = answer.accounts.find((a) => a.id === 'antigravity:ag-two@example.test');
    const agExt = answer.accounts.find((a) => a.id === 'antigravity:ag-ext@example.test');
    expect(ag).toBeDefined();
    expect(agTwo).toBeDefined();
    expect(agExt).toBeDefined();
    expect(ag?.provider).toBe('antigravity');
    expect(ag?.limits?.source).toBe('probe');
    expect(ag?.limits?.windows).toMatchObject([{ key: 'gemini-weekly', percent: 75 }]);
    expect(agTwo?.limits?.windows).toMatchObject([{ key: 'gemini-weekly', percent: 75 }]);
    expect(agExt?.limits?.windows).toMatchObject([{ key: 'gemini-weekly', percent: 75 }]);
    expect(answer.problems).toEqual([]);

    const invocations = readFileSync(invocationsFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) =>
        z
          .looseObject({ args: z.array(z.string()), forceFile: z.string().nullable() })
          .parse(JSON.parse(line)),
      );
    expect(invocations).toHaveLength(3);
    const defaultCall = invocations.find((c) => !c.args.includes('--app_data_dir'));
    const twoCall = invocations.find((c) => c.args.includes('antigravity-cli-two'));
    const extCall = invocations.find((c) => c.args.includes('profile-ext'));
    expect(defaultCall).toBeDefined();
    expect(defaultCall?.forceFile).toBeNull();
    expect(defaultCall?.args).toEqual([
      '--log-file',
      expect.any(String),
      'usage',
      '--json',
    ]);
    expect(twoCall).toBeDefined();
    expect(twoCall?.forceFile).toBe('1');
    expect(twoCall?.args).toEqual([
      '--app_data_dir',
      'antigravity-cli-two',
      '--log-file',
      expect.any(String),
      'usage',
      '--json',
    ]);
    expect(extCall).toBeDefined();
    expect(extCall?.forceFile).toBe('1');
    expect(extCall?.args).toEqual([
      '--gemini_dir',
      join(root, 'custom'),
      '--app_data_dir',
      'profile-ext',
      '--log-file',
      expect.any(String),
      'usage',
      '--json',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('probeAntigravity prioritizes --log-file over stale fallback token file on default profile, and darwin views/profiles do not let fallback file override Keychain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-ag-keychain-'));
  const defaultDir = join(root, 'default');
  const namedDir = join(root, 'named');
  mkdirSync(defaultDir, { recursive: true });
  mkdirSync(namedDir, { recursive: true });
  writeFileSync(
    join(defaultDir, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'stale-fallback' },
      auth_method: 'consumer',
      id_token_email: 'account-a@example.com',
    }),
  );
  writeFileSync(
    join(namedDir, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'named-token' },
      auth_method: 'consumer',
      id_token_email: 'account-a@example.com',
    }),
  );

  const makeAgy = (name: string, logLine: string | null) => {
    const bin = join(root, name);
    writeFileSync(
      bin,
      `#!/usr/bin/env bun
const args = process.argv.slice(2);
const usageIdx = args.indexOf('usage');
if (args.includes('-p') || args.includes('/usage') || usageIdx < 0) {
  console.error('expected usage subcommand');
  process.exit(2);
}
const globalArgs = args.slice(0, usageIdx);
const subArgs = args.slice(usageIdx + 1);
const logIdx = globalArgs.indexOf('--log-file');
if (logIdx < 0 || !globalArgs[logIdx + 1] || !subArgs.includes('--json')) {
  console.error('invalid flag order for usage');
  process.exit(2);
}
if (${JSON.stringify(logLine !== null)}) {
  await Bun.write(globalArgs[logIdx + 1], ${JSON.stringify(logLine ? `${logLine}\n` : '')});
}
console.log(JSON.stringify({
  status: 'SUCCESS',
  num_turns: 0,
  conversation_id: '',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.4, reset_time: '2026-12-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
}));
`,
      { mode: 0o755 },
    );
    return bin;
  };

  const agyWithKeychainLog = makeAgy(
    'agy-keychain',
    'I1204 20:29:00.000 1 server_oauth.go:221] applyAuthResult: email=account-b@example.com, authMethod=consumer, quotaProject=',
  );
  const agyWithoutLogEmail = makeAgy('agy-nolog', null);

  const defaultQuotaFile = join(STATE_DIR, 'quota', 'antigravity_default.json');
  const priorDefaultQuota = existsSync(defaultQuotaFile)
    ? readFileSync(defaultQuotaFile, 'utf8')
    : null;

  try {
    const m = makeMachine({
      antigravityBin: agyWithKeychainLog,
      antigravityDataDir: defaultDir,
      antigravityProfiles: { two: { dataDir: namedDir } },
    });

    // 1. default profile (forceFileStorage === false): --log-file wins over fallback token file.
    const defaultProbe = await probeAntigravity(m, {
      provider: 'antigravity',
      key: 'antigravity:default',
      home: null,
      envFile: null,
    });
    expect(defaultProbe.ok).toBe(true);
    if (!defaultProbe.ok) return;
    expect(defaultProbe.label).toBe('account-b@example.com');
    expect(defaultProbe.limits.windows).toMatchObject([
      { key: 'gemini-weekly', percent: 60 },
    ]);

    // 2. default profile when --log-file has no email: darwin returns null (never attributes quota
    // to a stale fallback token file), while non-darwin reads the authoritative token file.
    const mNoLog = makeMachine({
      antigravityBin: agyWithoutLogEmail,
      antigravityDataDir: defaultDir,
    });
    const fallbackProbe = await probeAntigravity(mNoLog, {
      provider: 'antigravity',
      key: 'antigravity:default',
      home: null,
      envFile: null,
    });
    expect(fallbackProbe.ok).toBe(true);
    if (fallbackProbe.ok) {
      expect(fallbackProbe.label).toBe(
        process.platform === 'darwin' ? null : 'account-a@example.com',
      );
    }

    // 3. Named file-backed profile (forceFileStorage === true): token file remains authoritative.
    const namedProbe = await probeAntigravity(m, {
      provider: 'antigravity',
      key: `antigravity:${namedDir}`,
      home: namedDir,
      envFile: null,
    });
    expect(namedProbe.ok && namedProbe.label).toBe('account-a@example.com');

    // 4. Platform-deterministic authoritative file storage helper and digest guards.
    expect(
      antigravityAuthoritativeFileAccount(defaultDir, {
        forceFileStorage: false,
        platform: 'darwin',
      }),
    ).toBeNull();
    expect(
      antigravityAuthoritativeFileAccount(defaultDir, {
        forceFileStorage: false,
        platform: 'linux',
      })?.label,
    ).toBe('account-a@example.com');
    expect(
      antigravityAuthoritativeFileAccount(namedDir, {
        forceFileStorage: true,
        platform: 'darwin',
      })?.label,
    ).toBe('account-a@example.com');
    expect(
      antigravityFileAccountDigest(defaultDir, {
        forceFileStorage: false,
        platform: 'darwin',
      }),
    ).toBeUndefined();
    expect(
      antigravityFileAccountDigest(defaultDir, {
        forceFileStorage: false,
        platform: 'linux',
      }),
    ).toBeDefined();

    // 5. Legacy persisted macOS default binding with a MISMATCHED accountDigest still verifies on
    // darwin (Keychain is authoritative), while linux (file-backed default) fails closed as before.
    const legacyBinding = {
      agent: 'antigravity' as const,
      source: 'default' as const,
      name: 'default' as const,
      dataDir: null,
      storage: 'default' as const,
      accountDigest: '0'.repeat(64),
    };
    expect(() =>
      verifyAntigravityProfile(m, legacyBinding, root, 'darwin'),
    ).not.toThrow();
    expect(() => verifyAntigravityProfile(m, legacyBinding, root, 'linux')).toThrow(
      /no longer identifies the pinned account/,
    );
    const freshDarwinDefault = selectAntigravityProfile(m, 'default', {
      home: root,
      platform: 'darwin',
    });
    expect(freshDarwinDefault.accountDigest).toBeUndefined();

    // 6. profileViews on darwin keeps probed Keychain record without false identityChanged;
    // on linux (file-backed default), differing file triggers identityChanged.
    await writeQuotaRecord({
      key: 'antigravity:default',
      provider: 'antigravity',
      label: 'account-b@example.com',
      plan: 'Google AI Ultra',
      accountProvider: 'antigravity',
      limits: defaultProbe.limits,
      error: null,
      attemptedAt: new Date(NOW).toISOString(),
      failures: 0,
    });
    const session = {
      name: 'ag-default',
      agent: 'antigravity' as const,
      dir: root,
      uuid: crypto.randomUUID(),
      flags: [],
      resumeText: '',
      promptModules: [],
      createdAt: new Date(NOW).toISOString(),
      archived: false,
    };
    const darwinViews = profileViews(m, [session], { scan: false, platform: 'darwin' });
    expect(darwinViews).toHaveLength(1);
    expect(darwinViews[0]?.identityChanged).toBe(false);
    expect(darwinViews[0]?.account?.label).toBe('account-b@example.com');
    expect(darwinViews[0]?.limits?.windows).toMatchObject([
      { key: 'gemini-weekly', percent: 60 },
    ]);

    const linuxViews = profileViews(m, [session], { scan: false, platform: 'linux' });
    expect(linuxViews).toHaveLength(1);
    expect(linuxViews[0]?.identityChanged).toBe(true);
    expect(linuxViews[0]?.account?.label).toBe('account-a@example.com');
    expect(linuxViews[0]?.limits).toBeNull();

    // 7. Shared antigravityProfileEmail helper handles darwin/linux, authSource, and allowQuotaFallback.
    expect(
      antigravityProfileEmail(defaultDir, {
        forceFileStorage: false,
        platform: 'darwin',
      }),
    ).toBe('account-b@example.com');
    expect(
      antigravityProfileEmail(defaultDir, {
        forceFileStorage: false,
        authSource: 'keychain',
        allowQuotaFallback: true,
        platform: 'darwin',
      }),
    ).toBe('account-b@example.com');
    // Keychain signed out with fallback token file present: report the file's real email, never the
    // stale Keychain quota record.
    expect(
      antigravityProfileEmail(defaultDir, {
        forceFileStorage: false,
        authSource: 'file',
        allowQuotaFallback: false,
        platform: 'darwin',
      }),
    ).toBe('account-a@example.com');
    expect(
      antigravityProfileEmail(defaultDir, {
        forceFileStorage: false,
        allowQuotaFallback: false,
        platform: 'darwin',
      }),
    ).toBeNull();
    expect(
      antigravityProfileEmail(defaultDir, { forceFileStorage: false, platform: 'linux' }),
    ).toBe('account-a@example.com');
    expect(
      antigravityProfileEmail(namedDir, { forceFileStorage: true, platform: 'darwin' }),
    ).toBe('account-a@example.com');

    // 8. Host profiles list, authStatus (signed in + signed out), and CLI profiles list/doctor.
    const unsignedDir = join(root, 'unsigned-default');
    mkdirSync(unsignedDir, { recursive: true });
    const mUnsigned = makeMachine({
      antigravityBin: agyWithKeychainLog,
      antigravityDataDir: unsignedDir,
    });
    const signedOutAuth = await getHostProfileAuthStatus(mUnsigned, null, {
      agent: 'antigravity',
      profile: 'default',
    });
    expect(signedOutAuth.loggedIn).toBe(false);
    expect(signedOutAuth.email).toBeNull();

    const agyVersioned = join(root, 'agy-ver');
    writeFileSync(
      agyVersioned,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.5.24"; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    );
    const cliState = join(root, 'cli-state');
    const cliQuotaDir = join(cliState, 'quota');
    mkdirSync(cliQuotaDir, { recursive: true });
    writeFileSync(
      join(cliQuotaDir, 'antigravity_default.json'),
      JSON.stringify({
        key: 'antigravity:default',
        provider: 'antigravity',
        label: 'account-b@example.com',
        plan: 'Google AI Ultra',
        accountProvider: 'antigravity',
        limits: defaultProbe.limits,
        error: null,
        attemptedAt: new Date(NOW).toISOString(),
        failures: 0,
      }),
    );
    const cliMachine = MachineConfigSchema.parse({
      claudeBin: agyVersioned,
      antigravityBin: agyVersioned,
      antigravityDataDir: defaultDir,
      antigravityProfiles: { two: { dataDir: namedDir } },
      tmuxBin: agyVersioned,
      projectsDir: join(root, 'claude-projects'),
      codexSessionsDir: join(root, 'codex-sessions'),
      rcPrefix: 'host-a',
      stateDir: cliState,
      bootLabel: 'stitchmux-test.service',
    });
    const cliConfig = join(root, 'cli-machine.json');
    writeFileSync(cliConfig, JSON.stringify(cliMachine));

    const cliUnsignedConfig = join(root, 'cli-machine-unsigned.json');
    writeFileSync(
      cliUnsignedConfig,
      JSON.stringify({ ...cliMachine, antigravityDataDir: unsignedDir }),
    );

    const runProfilesCli = async (configFile: string, ...args: string[]) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
      env.STITCHMUX_CONFIG = configFile;
      env.STITCHMUX_STATE_DIR = cliState;
      const p = Bun.spawn(['bun', CLI, 'profiles', ...args], {
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { stdout, stderr, code };
    };

    const docUnsigned = await runProfilesCli(
      cliUnsignedConfig,
      'doctor',
      '--agent',
      'antigravity',
      '--profile',
      'default',
      '--json',
    );
    expect(docUnsigned.code).toBe(1);
    expect(JSON.parse(docUnsigned.stdout)).toMatchObject({
      name: 'default',
      loggedIn: false,
      email: null,
    });

    if (process.platform === 'darwin') {
      const hostList = listHostProfiles(m, null, { agent: 'antigravity' });
      const defEntry = hostList.profiles.find((p) => p.name === 'default');
      const namedEntry = hostList.profiles.find((p) => p.name === 'two');
      expect(defEntry?.email).toBe('account-b@example.com');
      expect(namedEntry?.email).toBe('account-a@example.com');

      const defaultGate = await antigravityCanProbeUsage(defaultDir, {
        forceFileStorage: false,
      });
      const expectedDoctorEmail =
        defaultGate.ok && defaultGate.source === 'keychain'
          ? 'account-b@example.com'
          : 'account-a@example.com';

      const authStatus = await getHostProfileAuthStatus(m, null, {
        agent: 'antigravity',
        profile: 'default',
      });
      expect(authStatus.loggedIn).toBe(true);
      expect(authStatus.email).toBe(expectedDoctorEmail);

      const cliList = await runProfilesCli(
        cliConfig,
        'list',
        '--agent',
        'antigravity',
        '--json',
      );
      expect(cliList.code).toBe(0);
      const cliListed = z
        .array(z.looseObject({ name: z.string(), email: z.string().nullable() }))
        .parse(JSON.parse(cliList.stdout));
      expect(cliListed.map((p) => [p.name, p.email])).toEqual([
        ['default', 'account-b@example.com'],
        ['two', 'account-a@example.com'],
      ]);

      const cliDoc = await runProfilesCli(
        cliConfig,
        'doctor',
        '--agent',
        'antigravity',
        '--profile',
        'default',
        '--json',
      );
      expect(cliDoc.code).toBe(0);
      expect(JSON.parse(cliDoc.stdout)).toMatchObject({
        name: 'default',
        loggedIn: true,
        email: expectedDoctorEmail,
      });
    }
  } finally {
    if (priorDefaultQuota !== null) writeFileSync(defaultQuotaFile, priorDefaultQuota);
    else rmSync(defaultQuotaFile, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
