import { expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from 'stitchkit';
import { z } from 'zod';
import { servicePrincipal } from '../src/chat/identity.ts';
import { controlHostContract } from '../src/control/grants/hostContract.ts';
import {
  DEFAULT_APP_GRANT_OPERATIONS,
  HOST_ADMIN_ONLY_OPERATIONS,
} from '../src/control/grants/store.ts';
import { closeActiveAuthProcesses } from '../src/control/host/authProcess.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { refuseOutsideService } from '../src/control/transport/auth.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { wireControlDescriptor } from '../src/control/wire/descriptor.ts';
import { writeQuotaRecord } from '../src/quota/store.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { VERSION } from '../src/util/version.ts';
import { present } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

async function catchApiError(run: () => Promise<unknown>): Promise<ApiError> {
  try {
    await run();
    throw new Error('Expected ApiError refusal, but call succeeded');
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
}

function makeExecutable(path: string, script: string): string {
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function makeNativeClaudeSession(overrides: {
  name: string;
  dir: string;
  appNamespace: string;
  profileName?: string;
  configDir?: string;
}): Session {
  const uuid = crypto.randomUUID();
  return {
    name: overrides.name,
    dir: overrides.dir,
    uuid,
    registrationGeneration: crypto.randomUUID(),
    flags: [],
    archived: false,
    resumeText: 'continue',
    agent: 'claude',
    runtime: 'native',
    promptModules: [],
    chatEnabled: true,
    nativeSession: { runtime: 'claude', id: `native-${uuid}`, version: '1' },
    appNamespace: overrides.appNamespace,
    ...(overrides.profileName && overrides.configDir
      ? {
          profile: {
            source: 'machine' as const,
            name: overrides.profileName,
            configDir: overrides.configDir,
          },
        }
      : {}),
  };
}

async function writeLiveNativeSpend(
  m: MachineConfig,
  session: Session,
  accountEmail: string,
  costUsd: number,
) {
  const writer = new ManagedRuntimeStatusWriter(m, session);
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  await writer.write({
    protocol: 1,
    provider: 'claude',
    machine: m.rcPrefix,
    session: session.name,
    threadId: session.uuid,
    registrationGeneration: present(
      session.registrationGeneration,
      'session.registrationGeneration',
    ),
    generation: crypto.randomUUID(),
    sequence: 1,
    pid: process.pid,
    providerPid: process.pid,
    version: VERSION,
    connected: true,
    observedAt,
    expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
    state: 'idle',
    reason: null,
    turn: null,
    events: [],
    nativeSequence: 0,
    nativeItems: [],
    pendingRequests: [],
    nativeSelection: null,
    nativeSession: session.nativeSession,
    account: {
      label: accountEmail,
      organization: null,
      subscription: 'Claude Max',
      provider: 'claude',
    },
    spend: { totalCostUsd: costUsd, observedAt },
  });
}

test('new controlHostContract operations never leak into wireControlDescriptor and follow grant policy tiers', () => {
  const expectedNewOps = [
    'account.list',
    'account.probe',
    'host.doctor',
    'profile.list',
    'profile.doctor',
    'profile.create',
    'profile.authStatus',
    'profile.authStart',
    'profile.authRespond',
    'profile.authLogout',
    'profile.setProviderBin',
  ] as const;

  const wireOps = new Set(wireControlDescriptor.operations.map((op) => op.id));
  const wireCaller = servicePrincipal('host-b', 'declared-service');
  for (const op of expectedNewOps) {
    expect(op in controlHostContract.endpoints).toBe(true);
    expect(wireOps.has(op)).toBe(false);
    expect(() =>
      refuseOutsideService(wireCaller, controlHostContract.meta.prefix, op),
    ).toThrow(/not part of the declared service/);
  }

  const defaults = new Set<string>(DEFAULT_APP_GRANT_OPERATIONS);
  for (const op of [
    'account.list',
    'account.probe',
    'watchAccounts',
    'host.doctor',
    'profile.list',
    'profile.doctor',
    'profile.authStatus',
  ]) {
    expect(defaults.has(op)).toBe(true);
  }
  for (const mutating of [
    'profile.create',
    'profile.authStart',
    'profile.authRespond',
    'profile.authLogout',
    'profile.setProviderBin',
  ]) {
    expect(defaults.has(mutating)).toBe(false);
    expect(HOST_ADMIN_ONLY_OPERATIONS.has(mutating)).toBe(false);
  }
});

test('account.list, account.probe and watchAccounts strictly isolate two apps, enforce non-invasive probe and abort on revoke', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-host-accounts-'));
  const stateDir = join(root, 'state');
  const workDir = join(root, 'work');
  const binDir = join(root, 'bin');
  const claudeAlphaDir = join(root, 'claude-alpha');
  const claudeBetaDir = join(root, 'claude-beta');
  const claudeSharedDir = join(root, 'claude-shared');
  const agyAlphaDir = join(root, 'agy-alpha');
  const agyBetaDir = join(root, 'agy-beta');
  const agyUnsignedDir = join(root, 'agy-unsigned');
  for (const d of [
    stateDir,
    workDir,
    binDir,
    claudeAlphaDir,
    claudeBetaDir,
    claudeSharedDir,
    agyAlphaDir,
    agyBetaDir,
    agyUnsignedDir,
  ]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  const fakeAgy = makeExecutable(join(binDir, 'agy'), '#!/bin/sh\necho "1.5.18"\n');
  const fakeClaude = makeExecutable(
    join(binDir, 'claude'),
    '#!/bin/sh\necho "2.1.332"\n',
  );
  const fakeTmux = makeExecutable(join(binDir, 'tmux'), '#!/bin/sh\necho "tmux 3.5"\n');

  writeFileSync(
    join(claudeAlphaDir, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'alpha@example.com' } }),
  );
  writeFileSync(
    join(claudeBetaDir, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'beta@example.com' } }),
  );
  writeFileSync(
    join(claudeSharedDir, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'shared@example.com' } }),
  );
  writeFileSync(
    join(agyAlphaDir, 'antigravity-oauth-token'),
    JSON.stringify({
      id_token_email: 'ag-alpha@example.com',
      token: { access_token: 'non-empty-test-placeholder' },
    }),
  );
  writeFileSync(
    join(agyBetaDir, 'antigravity-oauth-token'),
    JSON.stringify({
      id_token_email: 'ag-beta@example.com',
      token: { access_token: 'non-empty-test-placeholder' },
    }),
  );

  const staleAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  const expiredReset = new Date(Date.now() - 60_000).toISOString();
  const futureReset = new Date(Date.now() + 60 * 60_000).toISOString();

  await writeQuotaRecord({
    key: `antigravity:${agyAlphaDir}`,
    provider: 'antigravity',
    label: 'ag-alpha@example.com',
    plan: 'pro',
    accountProvider: 'antigravity',
    limits: {
      answer: 'known',
      plan: 'pro',
      observedAt: staleAt,
      source: 'probe',
      error: null,
      windows: [
        {
          key: 'five_hour',
          label: '5h',
          percent: 40,
          windowMinutes: 300,
          resetsAt: expiredReset,
          scope: null,
        },
        {
          key: 'seven_day',
          label: '7d',
          percent: 15,
          windowMinutes: 10_080,
          resetsAt: futureReset,
          scope: null,
        },
      ],
    },
    error: null,
    attemptedAt: staleAt,
    failures: 0,
  });
  await writeQuotaRecord({
    key: `antigravity:${agyBetaDir}`,
    provider: 'antigravity',
    label: 'ag-beta@example.com',
    plan: 'ultra',
    accountProvider: 'antigravity',
    limits: {
      answer: 'known',
      plan: 'ultra',
      observedAt: new Date().toISOString(),
      source: 'probe',
      error: null,
      windows: [
        {
          key: 'five_hour',
          label: '5h',
          percent: 80,
          windowMinutes: 300,
          resetsAt: futureReset,
          scope: null,
        },
      ],
    },
    error: null,
    attemptedAt: new Date().toISOString(),
    failures: 0,
  });

  const m: MachineConfig = makeMachine({
    rcPrefix: 'host-a',
    stateDir,
    projectsDir: join(root, 'projects'),
    claudeBin: fakeClaude,
    tmuxBin: fakeTmux,
    antigravityBin: fakeAgy,
    antigravityDataDir: join(root, 'agy-default'),
    claudeProfiles: {
      alpha: claudeAlphaDir,
      beta: claudeBetaDir,
      shared: claudeSharedDir,
    },
    antigravityProfiles: {
      'ag-alpha': { dataDir: agyAlphaDir },
      'ag-beta': { dataDir: agyBetaDir },
      'ag-unsigned': { dataDir: agyUnsignedDir },
    },
    quota: { probe: 'auto', refreshMinutes: 15 },
  });

  const alphaSession = makeNativeClaudeSession({
    name: 'alpha-worker',
    dir: workDir,
    appNamespace: 'app-alpha',
    profileName: 'alpha',
    configDir: claudeAlphaDir,
  });
  const betaSession = makeNativeClaudeSession({
    name: 'beta-worker',
    dir: workDir,
    appNamespace: 'app-beta',
    profileName: 'beta',
    configDir: claudeBetaDir,
  });
  const alphaSharedSession = makeNativeClaudeSession({
    name: 'alpha-shared-worker',
    dir: workDir,
    appNamespace: 'app-alpha',
    profileName: 'shared',
    configDir: claudeSharedDir,
  });
  const betaSharedSession = makeNativeClaudeSession({
    name: 'beta-shared-worker',
    dir: workDir,
    appNamespace: 'app-beta',
    profileName: 'shared',
    configDir: claudeSharedDir,
  });

  await appendSession(m, alphaSession);
  await appendSession(m, betaSession);
  await appendSession(m, alphaSharedSession);
  await appendSession(m, betaSharedSession);
  await writeLiveNativeSpend(m, alphaSession, 'alpha@example.com', 1.75);
  await writeLiveNativeSpend(m, betaSession, 'beta@example.com', 42.5);
  await writeLiveNativeSpend(m, alphaSharedSession, 'shared@example.com', 3.25);
  await writeLiveNativeSpend(m, betaSharedSession, 'shared@example.com', 99.0);

  const probedKeys: string[] = [];
  const publisher = new ControlPublisher(m);
  const control = createControlServer(
    m,
    publisher,
    undefined,
    () => m,
    undefined,
    {},
    {
      probeAccount: async (_machine, target) => {
        probedKeys.push(target.key);
        const nowIso = new Date().toISOString();
        return {
          ok: true,
          label: 'ag-alpha@example.com',
          plan: 'pro',
          provider: 'antigravity',
          limits: {
            answer: 'known',
            plan: 'pro',
            observedAt: nowIso,
            source: 'probe',
            error: null,
            windows: [
              {
                key: 'five_hour',
                label: '5h',
                percent: 12,
                windowMinutes: 300,
                resetsAt: futureReset,
                scope: null,
              },
            ],
          },
        };
      },
    },
  );

  const socket = join(m.stateDir, 'control', 'api.sock');
  const owner = createControlClient({ socket });
  try {
    const alphaIssued = await owner['grant.issue']({
      appId: 'app-alpha',
      allowedWorkspaces: [workDir],
      profiles: [
        'claude:alpha',
        'claude:shared',
        'antigravity:ag-alpha',
        'antigravity:ag-unsigned',
      ],
    });
    const betaIssued = await owner['grant.issue']({
      appId: 'app-beta',
      allowedWorkspaces: [workDir],
      profiles: ['claude:beta', 'claude:shared', 'antigravity:ag-beta'],
    });

    const alpha = createControlClient({ socket, grantToken: alphaIssued.token });
    const beta = createControlClient({ socket, grantToken: betaIssued.token });
    try {
      // Negative control: fleet.list remains strictly FORBIDDEN for both apps.
      const alphaFleetErr = await catchApiError(() => alpha['fleet.list']({}));
      expect(alphaFleetErr.status).toBe(403);
      expect(alphaFleetErr.code).toBe('FORBIDDEN');

      // 1. Scoped account.list: zero leakage of foreign emails, session names or costUsd.
      const alphaAccounts = await alpha['account.list']({});
      const alphaJson = JSON.stringify(alphaAccounts);
      expect(alphaJson).not.toContain('beta@example.com');
      expect(alphaJson).not.toContain('ag-beta@example.com');
      expect(alphaJson).not.toContain('beta-worker');
      expect(alphaJson).not.toContain('beta-shared-worker');
      expect(alphaAccounts.accounts.map((a) => a.costUsd)).not.toContain(42.5);
      expect(alphaAccounts.accounts.map((a) => a.costUsd)).not.toContain(99);

      const alphaPrimary = alphaAccounts.accounts.find(
        (a) => a.label === 'alpha@example.com',
      );
      expect(alphaPrimary?.sessions).toEqual(['host-a:alpha-worker']);
      expect(alphaPrimary?.costUsd).toBe(1.75);

      // Shared profile still isolates sessions, profile session counts and costUsd per app!
      const alphaShared = alphaAccounts.accounts.find(
        (a) => a.label === 'shared@example.com',
      );
      expect(alphaShared?.sessions).toEqual(['host-a:alpha-shared-worker']);
      expect(alphaShared?.costUsd).toBe(3.25);
      expect(alphaShared?.profiles[0]?.sessions).toBe(1);

      // ProjectedPlanLimits reports antigravity provider, stale and expired accurately.
      const alphaAg = alphaAccounts.accounts.find(
        (a) => a.label === 'ag-alpha@example.com',
      );
      expect(alphaAg?.provider).toBe('antigravity');
      expect(alphaAg?.limits?.stale).toBe(true);
      expect(alphaAg?.limits?.windows[0]?.expired).toBe(true);
      expect(alphaAg?.limits?.windows[1]?.expired).toBe(false);

      const betaAccounts = await beta['account.list']({});
      const betaJson = JSON.stringify(betaAccounts);
      expect(betaJson).not.toContain('alpha@example.com');
      expect(betaJson).not.toContain('ag-alpha@example.com');
      expect(betaJson).not.toContain('alpha-worker');
      expect(betaJson).not.toContain('alpha-shared-worker');
      expect(betaAccounts.accounts.map((a) => a.costUsd)).not.toContain(1.75);
      expect(betaAccounts.accounts.map((a) => a.costUsd)).not.toContain(3.25);

      const betaShared = betaAccounts.accounts.find(
        (a) => a.label === 'shared@example.com',
      );
      expect(betaShared?.sessions).toEqual(['host-a:beta-shared-worker']);
      expect(betaShared?.costUsd).toBe(99);
      expect(betaShared?.profiles[0]?.sessions).toBe(1);

      // 2. watchAccounts initial baseline per app + non-invasive account.probe push + quiet foreign stream.
      const alphaWatchCtrl = new AbortController();
      const betaWatchCtrl = new AbortController();
      const alphaStream = await alpha.watchAccounts.withOptions({
        signal: alphaWatchCtrl.signal,
      });
      const betaStream = await beta.watchAccounts.withOptions({
        signal: betaWatchCtrl.signal,
      });
      const alphaIter = alphaStream[Symbol.asyncIterator]();
      const betaIter = betaStream[Symbol.asyncIterator]();

      const alphaInit = await alphaIter.next();
      const betaInit = await betaIter.next();
      expect(alphaInit.done).toBe(false);
      expect(betaInit.done).toBe(false);
      if (alphaInit.done || betaInit.done)
        throw new Error('Expected initial watchAccounts frames');
      expect(JSON.stringify(alphaInit.value)).not.toContain('beta@example.com');
      expect(JSON.stringify(betaInit.value)).not.toContain('alpha@example.com');

      // Disallowed profile probe is refused with 403 FORBIDDEN.
      const forbiddenProbe = await catchApiError(() =>
        alpha['account.probe']({
          provider: 'antigravity',
          profile: 'ag-beta',
          force: true,
        }),
      );
      expect(forbiddenProbe.status).toBe(403);
      expect(forbiddenProbe.code).toBe('FORBIDDEN');

      // Allowed antigravity probe: skips ag-unsigned fail-closed (never calls probeAccount!) and probes ag-alpha.
      const probeResult = await alpha['account.probe']({
        provider: 'antigravity',
        force: true,
      });
      expect(probedKeys).toEqual([`antigravity:${agyAlphaDir}`]);
      expect(probeResult.outcomes.find((o) => o.profile === 'ag-unsigned')).toEqual({
        key: `antigravity:${agyUnsignedDir}`,
        provider: 'antigravity',
        profile: 'ag-unsigned',
        action: 'skipped',
        why: 'auth-unavailable',
      });
      expect(probeResult.outcomes.find((o) => o.profile === 'ag-alpha')).toEqual({
        key: `antigravity:${agyAlphaDir}`,
        provider: 'antigravity',
        profile: 'ag-alpha',
        action: 'probed',
        ok: true,
      });

      // alpha.watchAccounts immediately receives the fresh probe update (stale=false, usedPercent=12).
      const alphaNext = await Promise.race([
        alphaIter.next(),
        Bun.sleep(2_000).then(() => {
          throw new Error(
            'Timed out waiting for watchAccounts update after account.probe',
          );
        }),
      ]);
      expect(alphaNext.done).toBe(false);
      if (alphaNext.done) throw new Error('Expected updated watchAccounts snapshot');
      const updatedAg = alphaNext.value.accounts.find(
        (a) => a.label === 'ag-alpha@example.com',
      );
      expect(updatedAg?.limits?.stale).toBe(false);
      expect(updatedAg?.limits?.windows[0]?.percent).toBe(12);

      // beta.watchAccounts must remain quiet (no tick leaked from alpha's probe).
      const betaQuiet = await Promise.race([
        betaIter.next().then(() => 'frame' as const),
        Bun.sleep(150).then(() => 'quiet' as const),
      ]);
      expect(betaQuiet).toBe('quiet');

      // 3. grant.revoke immediately aborts alpha's active watchAccounts stream.
      const revokeReceipt = await owner['grant.revoke']({
        grantId: alphaIssued.grant.grantId,
      });
      expect(revokeReceipt.revokedGrantIds).toEqual([alphaIssued.grant.grantId]);
      expect(revokeReceipt.abortedStreams).toBe(1);
      const afterRevoke = await Promise.race([
        alphaIter.next().then((r) => ({ ok: true as const, done: r.done })),
        Bun.sleep(2_000).then(() => ({ ok: false as const, done: false })),
      ]).catch(() => ({ ok: true as const, done: true }));
      expect(afterRevoke.ok).toBe(true);
      expect(afterRevoke.done).toBe(true);

      const postRevokeErr = await catchApiError(() => alpha['account.list']({}));
      expect(postRevokeErr.status).toBe(401);
      expect(postRevokeErr.code).toBe('UNAUTHORIZED');

      betaWatchCtrl.abort();
    } finally {
      await Promise.all([alpha.close(), beta.close()]);
    }
  } finally {
    await owner.close();
    control.accounts.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    rmSync(root, { recursive: true, force: true });
  }
});

test('host.doctor detects conflicting agy versions on synthetic PATH and reports mode and unconfigured reasons', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-host-doctor-'));
  const stateDir = join(root, 'state');
  const dirA = join(root, 'path-a');
  const dirB = join(root, 'path-b');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const agyOld = makeExecutable(join(dirA, 'agy'), '#!/bin/sh\necho "1.5.14"\n');
  const agyNew = makeExecutable(join(dirB, 'agy'), '#!/bin/sh\necho "1.5.18"\n');
  const claudeBin = makeExecutable(
    join(dirA, 'claude'),
    '#!/bin/sh\necho "2.1.332 (Claude Code)"\n',
  );
  const tmuxBin = makeExecutable(join(dirA, 'tmux'), '#!/bin/sh\necho "tmux 3.5a"\n');

  const m: MachineConfig = makeMachine({
    rcPrefix: 'host-a',
    stateDir,
    projectsDir: join(root, 'projects'),
    claudeBin,
    tmuxBin,
    codexBin: join(root, 'missing-codex'),
    antigravityBin: agyOld,
    antigravityDataDir: join(root, 'agy-empty'),
  });

  const publisher = new ControlPublisher(m);
  const control = createControlServer(
    m,
    publisher,
    undefined,
    () => m,
    undefined,
    {},
    {
      doctorPathEnv: `${dirA}:${dirB}`,
      doctorMode: 'plugin',
    },
  );
  const socket = join(m.stateDir, 'control', 'api.sock');
  const owner = createControlClient({ socket });
  try {
    const report = await owner['host.doctor']({});
    expect(report.version).toBe(VERSION);
    expect(report.mode).toBe('plugin');
    expect(report.machine).toBe('host-a');
    expect(report.macos).toBeNull();

    const agyConflict = report.pathConflicts.find((c) => c.provider === 'antigravity');
    expect(agyConflict).toBeDefined();
    expect(agyConflict?.binaryName).toBe('agy');
    expect(agyConflict?.configuredPath).toBe(agyOld);
    expect(agyConflict?.configuredVersion).toBe('1.5.14');
    expect(agyConflict?.candidates.map((c) => c.version).sort()).toEqual([
      '1.5.14',
      '1.5.18',
    ]);
    expect(agyConflict?.candidates.map((c) => c.path)).toContain(agyNew);

    const reasonsByProvider = new Map(
      report.unconfiguredReasons.map((r) => [r.provider, r.code]),
    );
    expect(reasonsByProvider.get('opencode')).toBe('binary-not-found');
    expect(reasonsByProvider.get('codex')).toBe('binary-missing');
    expect(reasonsByProvider.get('antigravity')).toBe('auth-unavailable');
  } finally {
    await owner.close();
    control.accounts.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    rmSync(root, { recursive: true, force: true });
  }
});

test('profile.* operations manage profiles, authStatus, non-hanging authStart and setProviderBin safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-host-profiles-'));
  const stateDir = join(root, 'state');
  const binDir = join(root, 'bin');
  const configFile = join(root, 'machine.json');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(configFile, '{}\n', { mode: 0o600 });

  const prevConfigEnv = process.env.STITCHMUX_CONFIG;
  process.env.STITCHMUX_CONFIG = configFile;

  const fakeAgy18 = makeExecutable(
    join(binDir, 'agy-18'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.5.18"
  exit 0
fi
if [ "$1" = "acp" ]; then
  for arg in "$@"; do
    if [ "$arg" = "--login" ]; then
      echo "https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=staging-state-1"
      read _code || true
      exit 0
    fi
  done
fi
echo "1.5.18"
`,
  );
  const fakeAgy10 = makeExecutable(join(binDir, 'agy-10'), '#!/bin/sh\necho "1.4.0"\n');
  const fakeClaude = makeExecutable(
    join(binDir, 'claude'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2.1.332 (Claude Code)"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'
  exit 1
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo "Opening browser to sign in..."
  echo "https://claude.ai/oauth/authorize?test_probe=1"
  sleep 30
  exit 0
fi
exit 1
`,
  );
  const fakeCodex = makeExecutable(
    join(binDir, 'codex'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.171.0"
  exit 0
fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  echo "Not logged in" >&2
  exit 1
fi
exit 1
`,
  );
  const fakeTmux = makeExecutable(join(binDir, 'tmux'), '#!/bin/sh\necho "tmux 3.5"\n');

  const m: MachineConfig = makeMachine({
    rcPrefix: 'host-a',
    bootLabel: 'com.stitchmux.test-daemon',
    tmuxSocket: 'test-doctor-socket',
    stateDir,
    projectsDir: join(root, 'projects'),
    claudeBin: fakeClaude,
    codexBin: fakeCodex,
    codexHome: join(root, 'codex-home'),
    tmuxBin: fakeTmux,
    antigravityBin: fakeAgy18,
    antigravityDataDir: join(root, 'agy-default'),
  });

  const publisher = new ControlPublisher(m);
  const control = createControlServer(
    m,
    publisher,
    undefined,
    () => m,
    undefined,
    {},
    {
      doctorPathEnv: binDir,
    },
  );
  const socket = join(m.stateDir, 'control', 'api.sock');
  const owner = createControlClient({ socket });
  try {
    // Default App Grant cannot call mutating profile.create / profile.authStart / profile.setProviderBin.
    const readonlyGrant = await owner['grant.issue']({
      appId: 'app-readonly',
      profiles: ['antigravity:staging'],
    });
    const readonlyClient = createControlClient({
      socket,
      grantToken: readonlyGrant.token,
    });
    try {
      for (const call of [
        () =>
          readonlyClient['profile.create']({
            agent: 'antigravity',
            profile: 'staging',
            directory: join(root, 'ag-staging'),
          }),
        () =>
          readonlyClient['profile.authStart']({
            agent: 'antigravity',
            profile: 'staging',
          }),
        () =>
          readonlyClient['profile.authRespond']({
            agent: 'antigravity',
            profile: 'staging',
            flowId: 'flow-denied',
            codeOrUrl: '4/test-code',
          }),
        () =>
          readonlyClient['profile.authLogout']({
            agent: 'antigravity',
            profile: 'staging',
          }),
        () =>
          readonlyClient['profile.setProviderBin']({
            provider: 'antigravity',
            path: fakeAgy18,
          }),
      ]) {
        const err = await catchApiError(call);
        expect(err.status).toBe(403);
        expect(err.code).toBe('FORBIDDEN');
      }
      // Disallowed profile on profile.doctor / profile.authStatus is 403 FORBIDDEN.
      const disallowedDoctor = await catchApiError(() =>
        readonlyClient['profile.doctor']({ agent: 'claude', profile: 'default' }),
      );
      expect(disallowedDoctor.status).toBe(403);
      expect(disallowedDoctor.code).toBe('FORBIDDEN');
    } finally {
      await readonlyClient.close();
    }

    // Opt-in grant with profile management operations works end-to-end without editing machine.json manually.
    const adminAppGrant = await owner['grant.issue']({
      appId: 'app-onboarding',
      operations: [
        ...DEFAULT_APP_GRANT_OPERATIONS,
        'profile.create',
        'profile.authStart',
        'profile.setProviderBin',
      ],
      profiles: ['antigravity:*', 'claude:*', 'codex:*'],
    });
    const app = createControlClient({ socket, grantToken: adminAppGrant.token });
    try {
      const agStagingDir = join(root, 'ag-staging');
      const createdAg = await app['profile.create']({
        agent: 'antigravity',
        profile: 'staging',
        directory: agStagingDir,
      });
      expect(createdAg.createdDirectory).toBe(true);
      expect(createdAg.profile.name).toBe('staging');
      expect(createdAg.profile.storage).toBe('file');
      expect(statSync(configFile).mode & 0o777).toBe(0o600);

      const claudeTeamDir = join(root, 'claude-team');
      const createdClaude = await app['profile.create']({
        agent: 'claude',
        profile: 'team',
        directory: claudeTeamDir,
      });
      expect(createdClaude.profile.name).toBe('team');

      // Duplicate create fails with PRECONDITION_FAILED.
      const dupErr = await catchApiError(() =>
        app['profile.create']({
          agent: 'antigravity',
          profile: 'staging',
          directory: agStagingDir,
        }),
      );
      expect(dupErr.code).toBe('PRECONDITION_FAILED');

      // Directory aliasing against an existing or default profile directory is refused!
      const aliasDefaultErr = await catchApiError(() =>
        app['profile.create']({
          agent: 'antigravity',
          profile: 'steal-default',
          directory: join(root, 'agy-default'),
        }),
      );
      expect(aliasDefaultErr.code).toBe('FORBIDDEN');
      const aliasExistingErr = await catchApiError(() =>
        app['profile.create']({
          agent: 'antigravity',
          profile: 'steal-staging',
          directory: agStagingDir,
        }),
      );
      expect(aliasExistingErr.code).toBe('FORBIDDEN');

      // A non-wildcard App Grant cannot bind profile.create onto a pre-existing directory.
      const preExistingDir = join(root, 'pre-existing-dir');
      mkdirSync(preExistingDir, { recursive: true, mode: 0o700 });
      const scopedCreateGrant = await owner['grant.issue']({
        appId: 'app-scoped-create',
        operations: [...DEFAULT_APP_GRANT_OPERATIONS, 'profile.create'],
        profiles: ['antigravity:scoped-new'],
      });
      const scopedApp = createControlClient({
        socket,
        grantToken: scopedCreateGrant.token,
      });
      try {
        const existingDirErr = await catchApiError(() =>
          scopedApp['profile.create']({
            agent: 'antigravity',
            profile: 'scoped-new',
            directory: preExistingDir,
          }),
        );
        expect(existingDirErr.code).toBe('FORBIDDEN');
      } finally {
        await scopedApp.close();
      }

      // profile.list reflects newly created profiles immediately.
      const listed = await app['profile.list']({ agent: 'antigravity' });
      expect(listed.profiles.map((p) => p.name)).toContain('staging');

      // Unsigned Antigravity profile: doctor/authStatus report loggedIn=false; authStart returns code-entry with a validated OAuth URL!
      const doctorBefore = await app['profile.doctor']({
        agent: 'antigravity',
        profile: 'staging',
      });
      expect(doctorBefore.ok).toBe(false);
      expect(doctorBefore.loggedIn).toBe(false);

      const agAuthStart = await app['profile.authStart']({
        agent: 'antigravity',
        profile: 'staging',
      });
      expect(agAuthStart.outcome).toBe('code-entry');
      if (agAuthStart.outcome === 'code-entry') {
        expect(agAuthStart.flowId.length).toBeGreaterThan(0);
        expect(agAuthStart.authorizationUrl).toStartWith(
          'https://accounts.google.com/o/oauth2/auth?',
        );
        expect(Date.parse(agAuthStart.expiresAt)).toBeGreaterThan(Date.now());
      }

      // Signing in the file-backed Antigravity profile flips authStatus/doctor to ok and authStart to already-authenticated.
      writeFileSync(
        join(agStagingDir, 'antigravity-oauth-token'),
        JSON.stringify({
          id_token_email: 'staging@example.com',
          token: { access_token: 'non-empty-test-placeholder' },
        }),
      );
      const authAfter = await app['profile.authStatus']({
        agent: 'antigravity',
        profile: 'staging',
      });
      expect(authAfter.loggedIn).toBe(true);
      expect(authAfter.email).toBe('staging@example.com');
      const doctorAfter = await app['profile.doctor']({
        agent: 'antigravity',
        profile: 'staging',
      });
      expect(doctorAfter.ok).toBe(true);
      const alreadyAuth = await app['profile.authStart']({
        agent: 'antigravity',
        profile: 'staging',
      });
      expect(alreadyAuth.outcome).toBe('already-authenticated');

      // Claude authStart with openBrowser: true captures URL non-blockingly and returns browser-opened.
      // Provide a synthetic DISPLAY on headless Linux CI so `canOpenDesktopBrowser()` exercises the
      // desktop-browser launch path consistently across macOS and Linux.
      const prevDisplay = process.env.DISPLAY;
      if (
        process.platform !== 'darwin' &&
        !process.env.DISPLAY &&
        !process.env.WAYLAND_DISPLAY
      ) {
        process.env.DISPLAY = ':99';
      }
      let claudeBrowser: Awaited<ReturnType<(typeof app)['profile.authStart']>>;
      try {
        claudeBrowser = await app['profile.authStart']({
          agent: 'claude',
          profile: 'team',
          openBrowser: true,
        });
      } finally {
        if (prevDisplay === undefined) delete process.env.DISPLAY;
        else process.env.DISPLAY = prevDisplay;
      }
      expect(claudeBrowser.outcome).toBe('browser-opened');
      if (claudeBrowser.outcome === 'browser-opened') {
        expect(claudeBrowser.verificationUrl).toBe(
          'https://claude.ai/oauth/authorize?test_probe=1',
        );
      }

      // Claude authStart with openBrowser: false returns external-command-required.
      const claudeExternal = await app['profile.authStart']({
        agent: 'claude',
        profile: 'team',
        openBrowser: false,
      });
      expect(claudeExternal.outcome).toBe('external-command-required');

      // Codex named profile authStart returns unsupported cleanly.
      const codexNamed = await app['profile.authStart']({
        agent: 'codex',
        profile: 'work',
      });
      expect(codexNamed.outcome).toBe('unsupported');

      // On a shared host (`pluginMode !== true`), App Grants are refused `profile.setProviderBin`!
      const sharedHostBinErr = await catchApiError(() =>
        app['profile.setProviderBin']({ provider: 'antigravity', path: fakeAgy18 }),
      );
      expect(sharedHostBinErr.status).toBe(403);
      expect(sharedHostBinErr.code).toBe('FORBIDDEN');

      // Owner can call `profile.setProviderBin`: rejects invalid/old binary, persists valid binary,
      // and `path: null` clears even a static `base` key via `effectiveMachineConfig`.
      const missingBinErr = await catchApiError(() =>
        owner['profile.setProviderBin']({
          provider: 'antigravity',
          path: join(root, 'nope'),
        }),
      );
      expect(missingBinErr.code).toBe('INVALID_INPUT');

      const oldAgyErr = await catchApiError(() =>
        owner['profile.setProviderBin']({ provider: 'antigravity', path: fakeAgy10 }),
      );
      expect(oldAgyErr.code).toBe('PRECONDITION_FAILED');

      const updatedBin = await owner['profile.setProviderBin']({
        provider: 'antigravity',
        path: fakeAgy18,
      });
      expect(updatedBin.configKey).toBe('antigravityBin');
      expect(updatedBin.path).toBe(fakeAgy18);
      expect(updatedBin.version).toBe('1.5.18');
      const persisted = z
        .looseObject({
          antigravityBin: z.string().optional(),
          claudeProfiles: z.record(z.string(), z.string()).optional(),
          antigravityProfiles: z
            .record(z.string(), z.looseObject({ dataDir: z.string() }))
            .optional(),
        })
        .parse(JSON.parse(readFileSync(configFile, 'utf8')));
      expect(persisted.antigravityBin).toBe(fakeAgy18);
      expect(persisted.claudeProfiles?.team).toBe(claudeTeamDir);
      expect(persisted.antigravityProfiles?.staging?.dataDir).toBe(agStagingDir);

      // Clearing provider bin removes it from machine.json and effective host.doctor configuration.
      const clearedBin = await owner['profile.setProviderBin']({
        provider: 'antigravity',
        path: null,
      });
      expect(clearedBin.path).toBeNull();
      const doctorAfterClear = await owner['host.doctor']({});
      expect(
        doctorAfterClear.providers.find((p) => p.provider === 'antigravity')
          ?.configuredPath,
      ).toBeNull();
    } finally {
      await app.close();
    }
  } finally {
    closeActiveAuthProcesses();
    if (prevConfigEnv === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfigEnv;
    await owner.close();
    control.accounts.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    rmSync(root, { recursive: true, force: true });
  }
});
