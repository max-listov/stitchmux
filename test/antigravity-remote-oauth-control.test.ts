import { afterEach, describe, expect, test } from 'bun:test';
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
import { ApiError, AppError } from 'stitchkit';
import { z } from 'zod';
import { DEFAULT_APP_GRANT_OPERATIONS } from '../src/control/grants/store.ts';
import {
  closeActiveAntigravityAuthFlows,
  respondAntigravityCodeAuth,
  startAntigravityCodeAuth,
} from '../src/control/host/antigravityAuthFlow.ts';
import {
  parseAntigravityAuthorizationUrl,
  parseAntigravityCodeOrUrl,
} from '../src/control/host/antigravityAuthUrl.ts';
import { logoutAntigravityProfile } from '../src/control/host/antigravityLogoutRpc.ts';
import { closeActiveAuthProcesses } from '../src/control/host/authProcess.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { NATIVE_RUNTIME_TTL_MS } from '../src/runtime/projectionSchema.ts';
import {
  ManagedRuntimeStatusWriter,
  managedRuntimeRoot,
  nativeOwnerLockPath,
} from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { VERSION } from '../src/util/version.ts';
import { present } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

afterEach(() => {
  closeActiveAuthProcesses();
});

async function catchApiError(fn: () => Promise<unknown>): Promise<ApiError> {
  try {
    await fn();
    throw new Error('Expected ApiError refusal, but call succeeded');
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
}

async function catchAppError(fn: () => Promise<unknown>): Promise<AppError> {
  try {
    await fn();
    throw new Error('Expected AppError refusal, but call succeeded');
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
}

function makeExecutable(path: string, script: string): string {
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(25);
  }
  return predicate();
}

/**
 * Fake `agy` binary implemented in Bun that supports:
 * - `--version`
 * - `acp <dirFlags> --login`: logs received env/stdin, prints configurable OAuth URL, writes token file on code/url
 * - `acp <dirFlags>`: JSON-RPC 2.0 `initialize` + `logout` (configurable capability via `FAKE_AGY_LOGOUT_CAP`)
 */
function makeFakeAgy(
  binDir: string,
  logDir: string,
  options: {
    name?: string;
    version?: string;
    oauthUrl?: string;
    email?: string;
    logoutSupported?: boolean;
    failLoginCode?: number;
    failLoginStderr?: string;
  } = {},
): string {
  const name = options.name ?? 'agy';
  const version = options.version ?? '1.5.28';
  const oauthUrl =
    options.oauthUrl ??
    'https://accounts.google.com/o/oauth2/auth?client_id=test-client&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid+email&state=state-secret-999';
  const email = options.email ?? 'remote-user@example.com';
  const logoutSupported = options.logoutSupported ?? true;
  const failLoginCode = options.failLoginCode ?? 0;
  const failLoginStderr = options.failLoginStderr ?? '';

  const script = `#!${process.execPath}
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const logDir = ${JSON.stringify(logDir)};
mkdirSync(logDir, { recursive: true });

if (args[0] === '--version') {
  console.log(${JSON.stringify(version)});
  process.exit(0);
}

function resolveTargetDir(argv: string[]): string | null {
  let geminiDir: string | null = null;
  let appDataDir: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--gemini_dir' || argv[i] === '--gemini-dir') && argv[i + 1]) {
      geminiDir = argv[++i];
    } else if ((argv[i] === '--app_data_dir' || argv[i] === '--app-data-dir') && argv[i + 1]) {
      appDataDir = argv[++i];
    }
  }
  if (geminiDir && appDataDir) return join(geminiDir, appDataDir);
  if (appDataDir) return join(process.env.HOME ?? '', '.gemini', appDataDir);
  return null;
}

if (args[0] === 'acp' && args.includes('--login')) {
  const targetDir = resolveTargetDir(args);
  writeFileSync(
    join(logDir, 'last-login-spawn.json'),
    JSON.stringify({
      pid: process.pid,
      args,
      browser: process.env.BROWSER ?? null,
      display: process.env.DISPLAY ?? null,
      waylandDisplay: process.env.WAYLAND_DISPLAY ?? null,
      sshConnection: process.env.SSH_CONNECTION ?? null,
      forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
      disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
    }),
  );
  console.log('Visit the URL below to sign in:');
  console.log(${JSON.stringify(oauthUrl)});
  console.log('Enter the authorization code:');

  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    if (buf.includes('\\n')) break;
  }
  const received = buf.trim();
  writeFileSync(join(logDir, 'last-login-stdin.txt'), received);
  if (${failLoginCode} !== 0) {
    if (${JSON.stringify(failLoginStderr)}) console.error(${JSON.stringify(failLoginStderr)});
    process.exit(${failLoginCode});
  }
  if (received.length === 0) process.exit(1);
  if (targetDir) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(targetDir, 'antigravity-oauth-token'),
      JSON.stringify({
        id_token_email: ${JSON.stringify(email)},
        auth_method: 'oauth-personal',
        token: { access_token: 'fake-token-value' },
      }),
    );
  }
  process.exit(0);
}

if (args[0] === 'acp') {
  const targetDir = resolveTargetDir(args);
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const send = (obj: unknown) => {
    process.stdout.write(JSON.stringify(obj) + '\\n');
  };
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    const lines = buf.split(/\\r?\\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const msg = JSON.parse(trimmed);
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'antigravity-cli', version: ${JSON.stringify(version)} },
            agentCapabilities: ${logoutSupported ? '{ auth: { logout: true } }' : '{}'},
          },
        });
      } else if (msg.method === 'logout') {
        writeFileSync(
          join(logDir, 'last-logout.json'),
          JSON.stringify({
            args,
            targetDir,
            forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
          }),
        );
        if (targetDir) {
          const tokenFile = join(targetDir, 'antigravity-oauth-token');
          if (existsSync(tokenFile)) rmSync(tokenFile, { force: true });
        }
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  }
  process.exit(0);
}

process.exit(1);
`;

  return makeExecutable(join(binDir, name), script);
}

function makeAntigravitySession(opts: {
  name: string;
  dir: string;
  profileName: string;
  dataDir: string;
  archived?: boolean;
}): Session {
  const uuid = crypto.randomUUID();
  return {
    name: opts.name,
    dir: opts.dir,
    uuid,
    registrationGeneration: crypto.randomUUID(),
    flags: [],
    archived: opts.archived ?? false,
    resumeText: 'continue',
    agent: 'antigravity',
    runtime: 'native',
    promptModules: [],
    chatEnabled: true,
    nativeSession: { runtime: 'antigravity', id: `ag-${uuid}`, version: '1' },
    profile: {
      agent: 'antigravity',
      source: 'machine',
      name: opts.profileName,
      dataDir: opts.dataDir,
      storage: 'file',
    },
  };
}

async function writeLiveAntigravityStatus(
  m: MachineConfig,
  session: Session,
): Promise<void> {
  const writer = new ManagedRuntimeStatusWriter(m, session);
  const now = Date.now();
  await writer.write({
    protocol: 1,
    provider: 'antigravity',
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
    observedAt: new Date(now).toISOString(),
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
  });
}

describe('parseAntigravityAuthorizationUrl & parseAntigravityCodeOrUrl', () => {
  test('accepts valid Google OAuth authorization URL and rejects malformed or foreign URLs without leaking secrets', () => {
    const valid =
      'https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=secret-state-token-123';
    const ok = parseAntigravityAuthorizationUrl(valid);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.authorizationUrl).toBe(valid);
      expect(ok.value.state).toBe('secret-state-token-123');
      expect(ok.value.redirectUri).toBe('https://antigravity.google/oauth-callback');
    }

    const secretState = 'leak-check-state-XYZ';
    const invalidCases = [
      `https://evil.example/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${secretState}`,
      `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${secretState}`,
      `https://accounts.google.com/o/oauth2/auth?response_type=token&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${secretState}`,
      `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&state=${secretState}`,
      'https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback',
      `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${secretState}&state=dup`,
      `https://user:pass@accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${secretState}`,
      `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${secretState}#frag`,
    ];
    for (const bad of invalidCases) {
      const res = parseAntigravityAuthorizationUrl(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).not.toContain(secretState);
        expect(res.error).not.toContain('evil.example');
      }
    }
  });

  test('validates bare codes and callback URLs and rejects state mismatch, oauth errors, and line breaks without leaking code or state', () => {
    const bare = parseAntigravityCodeOrUrl('4/0AeanS0a_valid-code.123');
    expect(bare).toEqual({ ok: true, value: '4/0AeanS0a_valid-code.123' });

    const cbUrl =
      'https://antigravity.google/oauth-callback?code=4%2F0AsecretCode&state=st-42';
    expect(parseAntigravityCodeOrUrl(cbUrl, 'st-42')).toEqual({ ok: true, value: cbUrl });

    const secretCode = '4/0A-SUPER-SECRET-CODE';
    const wrongState = 'WRONG-STATE-TOKEN';
    const expectedState = 'EXPECTED-STATE-TOKEN';

    const wrongStateRes = parseAntigravityCodeOrUrl(
      `https://antigravity.google/oauth-callback?code=${encodeURIComponent(secretCode)}&state=${wrongState}`,
      expectedState,
    );
    expect(wrongStateRes.ok).toBe(false);
    if (!wrongStateRes.ok) {
      expect(wrongStateRes.error).toContain('state');
      expect(wrongStateRes.error).not.toContain(secretCode);
      expect(wrongStateRes.error).not.toContain(wrongState);
      expect(wrongStateRes.error).not.toContain(expectedState);
    }

    const deniedRes = parseAntigravityCodeOrUrl(
      `https://antigravity.google/oauth-callback?error=access_denied&state=${expectedState}`,
      expectedState,
    );
    expect(deniedRes.ok).toBe(false);
    if (!deniedRes.ok) {
      expect(deniedRes.error).toContain('access_denied');
      expect(deniedRes.error).not.toContain(expectedState);
    }

    for (const badCode of [
      `${secretCode}\ninjected`,
      `${secretCode}\r\n`,
      `${secretCode} extra`,
      `https://evil.example/oauth-callback?code=${encodeURIComponent(secretCode)}&state=${expectedState}`,
      `https://antigravity.google/oauth-callback?state=${expectedState}`,
    ]) {
      const res = parseAntigravityCodeOrUrl(badCode, expectedState);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).not.toContain(secretCode);
        expect(res.error).not.toContain(expectedState);
      }
    }
  });
});

describe('Antigravity remote OAuth and ACP logout lifecycle', () => {
  test('start → respond (bare code & callback URL) → logout end-to-end with env hygiene and principal isolation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-oauth-e2e-'));
    const stateDir = join(root, 'state');
    const binDir = join(root, 'bin');
    const logDir = join(root, 'logs');
    const alphaDir = join(root, 'agy-alpha');
    const betaDir = join(root, 'agy-beta');
    const configFile = join(root, 'machine.json');
    for (const d of [stateDir, binDir, logDir, alphaDir, betaDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    writeFileSync(configFile, '{}\n', { mode: 0o600 });

    const prevConfig = process.env.STITCHMUX_CONFIG;
    const prevDisplay = process.env.DISPLAY;
    const prevWayland = process.env.WAYLAND_DISPLAY;
    const prevSsh = process.env.SSH_CONNECTION;
    const prevBrowser = process.env.BROWSER;
    process.env.STITCHMUX_CONFIG = configFile;
    process.env.DISPLAY = ':99';
    process.env.WAYLAND_DISPLAY = 'wayland-0';
    process.env.BROWSER = '/usr/bin/open';
    delete process.env.SSH_CONNECTION;

    const fakeAgy = makeFakeAgy(binDir, logDir, {
      email: 'remote-a@example.com',
      logoutSupported: true,
    });
    const m: MachineConfig = makeMachine({
      rcPrefix: 'host-a',
      bootLabel: 'com.stitchmux.test-daemon',
      tmuxSocket: 'test-agy-oauth',
      stateDir,
      projectsDir: join(root, 'projects'),
      antigravityBin: fakeAgy,
      antigravityDataDir: join(root, 'agy-default'),
      antigravityProfiles: {
        alpha: { dataDir: alphaDir },
        beta: { dataDir: betaDir },
      },
    });

    const publisher = new ControlPublisher(m);
    const control = createControlServer(m, publisher, undefined, () => m);
    const socket = join(stateDir, 'control', 'api.sock');
    const owner = createControlClient({ socket });
    try {
      // 1. Bare-code sign-in flow by owner on profile `alpha`.
      const startAlpha = await owner['profile.authStart']({
        agent: 'antigravity',
        profile: 'alpha',
      });
      expect(startAlpha.outcome).toBe('code-entry');
      if (startAlpha.outcome !== 'code-entry') throw new Error('Expected code-entry');
      expect(startAlpha.authorizationUrl).toStartWith(
        'https://accounts.google.com/o/oauth2/auth?',
      );
      expect(Date.parse(startAlpha.expiresAt)).toBeGreaterThan(Date.now());

      // Verify subprocess env hygiene: BROWSER=/usr/bin/false, DISPLAY/WAYLAND stripped, no SSH_CONNECTION hack, file storage on.
      const spawnInfo = z
        .looseObject({
          browser: z.string().nullable(),
          display: z.string().nullable(),
          waylandDisplay: z.string().nullable(),
          sshConnection: z.string().nullable(),
          forceFileStorage: z.string().nullable(),
          disableAutoUpdate: z.string().nullable(),
        })
        .parse(JSON.parse(readFileSync(join(logDir, 'last-login-spawn.json'), 'utf8')));
      expect(spawnInfo.browser).toBe('/usr/bin/false');
      expect(spawnInfo.display).toBeNull();
      expect(spawnInfo.waylandDisplay).toBeNull();
      expect(spawnInfo.sshConnection).toBeNull();
      expect(spawnInfo.forceFileStorage).toBe('1');
      expect(spawnInfo.disableAutoUpdate).toBe('true');

      // Negative control: wrong flowId -> NOT_FOUND.
      const badFlowErr = await catchApiError(() =>
        owner['profile.authRespond']({
          agent: 'antigravity',
          profile: 'alpha',
          flowId: crypto.randomUUID(),
          codeOrUrl: '4/0A-bare-code-1',
        }),
      );
      expect(badFlowErr.code).toBe('NOT_FOUND');

      // Negative control: wrong profile for active flowId -> NOT_FOUND (flow stays intact!).
      const wrongProfileErr = await catchApiError(() =>
        owner['profile.authRespond']({
          agent: 'antigravity',
          profile: 'beta',
          flowId: startAlpha.flowId,
          codeOrUrl: '4/0A-bare-code-1',
        }),
      );
      expect(wrongProfileErr.code).toBe('NOT_FOUND');

      // Negative control: wrong state & access_denied -> INVALID_INPUT without leaking code or state!
      const leakedCode = '4/0A-SECRET-DO-NOT-LEAK';
      const wrongStateErr = await catchApiError(() =>
        owner['profile.authRespond']({
          agent: 'antigravity',
          profile: 'alpha',
          flowId: startAlpha.flowId,
          codeOrUrl: `https://antigravity.google/oauth-callback?code=${encodeURIComponent(leakedCode)}&state=wrong-state-777`,
        }),
      );
      expect(wrongStateErr.code).toBe('INVALID_INPUT');
      expect(wrongStateErr.message).not.toContain(leakedCode);
      expect(wrongStateErr.message).not.toContain('wrong-state-777');
      expect(wrongStateErr.message).not.toContain('state-secret-999');

      const deniedErr = await catchApiError(() =>
        owner['profile.authRespond']({
          agent: 'antigravity',
          profile: 'alpha',
          flowId: startAlpha.flowId,
          codeOrUrl:
            'https://antigravity.google/oauth-callback?error=access_denied&state=state-secret-999',
        }),
      );
      expect(deniedErr.code).toBe('INVALID_INPUT');
      expect(deniedErr.message).toContain('access_denied');
      expect(deniedErr.message).not.toContain('state-secret-999');

      // Negative control: another principal (App Grant) cannot hijack owner's active flowId.
      const grantA = await owner['grant.issue']({
        appId: 'app-alpha',
        operations: [
          ...DEFAULT_APP_GRANT_OPERATIONS,
          'profile.authStart',
          'profile.authRespond',
          'profile.authLogout',
        ],
        profiles: ['antigravity:alpha'],
      });
      const grantAClient = createControlClient({ socket, grantToken: grantA.token });
      try {
        const hijackErr = await catchApiError(() =>
          grantAClient['profile.authRespond']({
            agent: 'antigravity',
            profile: 'alpha',
            flowId: startAlpha.flowId,
            codeOrUrl: '4/0A-bare-code-1',
          }),
        );
        expect(hijackErr.code).toBe('NOT_FOUND');

        // App Grant scope check: `beta` is outside grantA's `profiles: ['antigravity:alpha']`.
        for (const call of [
          () =>
            grantAClient['profile.authStart']({ agent: 'antigravity', profile: 'beta' }),
          () =>
            grantAClient['profile.authRespond']({
              agent: 'antigravity',
              profile: 'beta',
              flowId: 'some-flow',
              codeOrUrl: '4/0A-code',
            }),
          () =>
            grantAClient['profile.authLogout']({ agent: 'antigravity', profile: 'beta' }),
        ]) {
          const forbidden = await catchApiError(call);
          expect(forbidden.status).toBe(403);
          expect(forbidden.code).toBe('FORBIDDEN');
        }
      } finally {
        await grantAClient.close();
      }

      // Positive control: owner completes flow with bare code.
      const respondAlpha = await owner['profile.authRespond']({
        agent: 'antigravity',
        profile: 'alpha',
        flowId: startAlpha.flowId,
        codeOrUrl: '4/0A-bare-code-1',
      });
      expect(respondAlpha.outcome).toBe('authenticated');
      if (respondAlpha.outcome === 'authenticated') {
        expect(respondAlpha.email).toBe('remote-a@example.com');
        expect(respondAlpha.authMethod).toBe('file-oauth');
      }
      expect(readFileSync(join(logDir, 'last-login-stdin.txt'), 'utf8')).toBe(
        '4/0A-bare-code-1',
      );

      const alphaStatus = await owner['profile.authStatus']({
        agent: 'antigravity',
        profile: 'alpha',
      });
      expect(alphaStatus.loggedIn).toBe(true);
      expect(alphaStatus.email).toBe('remote-a@example.com');

      // 2. Full callback URL flow on profile `beta`.
      const startBeta = await owner['profile.authStart']({
        agent: 'antigravity',
        profile: 'beta',
      });
      expect(startBeta.outcome).toBe('code-entry');
      if (startBeta.outcome !== 'code-entry') throw new Error('Expected code-entry');
      const callbackUrl =
        'https://antigravity.google/oauth-callback?code=4%2F0A-cb-code-2&state=state-secret-999';
      const respondBeta = await owner['profile.authRespond']({
        agent: 'antigravity',
        profile: 'beta',
        flowId: startBeta.flowId,
        codeOrUrl: callbackUrl,
      });
      expect(respondBeta.outcome).toBe('authenticated');
      expect(readFileSync(join(logDir, 'last-login-stdin.txt'), 'utf8')).toBe(
        callbackUrl,
      );

      // 3. Logout guard: live session on `alpha` blocks logout with PRECONDITION_FAILED,
      // while an archived session on `beta` does NOT block logout on `beta`.
      const workDir = join(root, 'work');
      mkdirSync(workDir, { recursive: true });
      const liveAlphaSession = makeAntigravitySession({
        name: 'ag-live-alpha',
        dir: workDir,
        profileName: 'alpha',
        dataDir: alphaDir,
      });
      const archivedBetaSession = makeAntigravitySession({
        name: 'ag-archived-beta',
        dir: workDir,
        profileName: 'beta',
        dataDir: betaDir,
        archived: true,
      });
      await appendSession(m, liveAlphaSession);
      await appendSession(m, archivedBetaSession);
      await writeLiveAntigravityStatus(m, liveAlphaSession);
      await writeLiveAntigravityStatus(m, archivedBetaSession);

      const blockedLogout = await catchApiError(() =>
        owner['profile.authLogout']({ agent: 'antigravity', profile: 'alpha' }),
      );
      expect(blockedLogout.code).toBe('PRECONDITION_FAILED');
      expect(blockedLogout.message).toContain('ag-live-alpha');
      expect(existsSync(join(logDir, 'last-logout.json'))).toBe(false);

      // Positive control: `beta` has no live non-archived sessions -> ACP `initialize` + `logout` succeeds!
      const logoutBeta = await owner['profile.authLogout']({
        agent: 'antigravity',
        profile: 'beta',
      });
      expect(logoutBeta.outcome).toBe('logged-out');
      expect(existsSync(join(logDir, 'last-logout.json'))).toBe(true);
      const betaStatusAfter = await owner['profile.authStatus']({
        agent: 'antigravity',
        profile: 'beta',
      });
      expect(betaStatusAfter.loggedIn).toBe(false);

      // Non-Antigravity agent returns `unsupported` cleanly on `profile.authLogout`.
      const claudeLogout = await owner['profile.authLogout']({
        agent: 'claude',
        profile: 'default',
      });
      expect(claudeLogout.outcome).toBe('unsupported');
    } finally {
      closeActiveAuthProcesses();
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
      if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = prevWayland;
      if (prevSsh === undefined) delete process.env.SSH_CONNECTION;
      else process.env.SSH_CONNECTION = prevSsh;
      if (prevBrowser === undefined) delete process.env.BROWSER;
      else process.env.BROWSER = prevBrowser;
      await owner.close();
      control.accounts.close();
      control.grantStreams.close();
      publisher.close();
      await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed on invalid OAuth URL, unsupported ACP logout, TTL expiry, and terminates hanging processes on closeActiveAuthProcesses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-oauth-neg-'));
    const stateDir = join(root, 'state');
    const binDir = join(root, 'bin');
    const logDir = join(root, 'logs');
    const profileDir = join(root, 'agy-profile');
    const configFile = join(root, 'machine.json');
    for (const d of [stateDir, binDir, logDir, profileDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    writeFileSync(configFile, '{}\n', { mode: 0o600 });

    const prevConfig = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = configFile;

    const badUrlAgy = makeFakeAgy(binDir, logDir, {
      name: 'agy-bad-url',
      oauthUrl:
        'https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fevil.example%2Fsteal&response_type=code&state=bad-state',
      logoutSupported: false,
    });
    const goodAgy = makeFakeAgy(binDir, logDir, {
      name: 'agy-good',
      logoutSupported: false,
    });

    const mBad: MachineConfig = makeMachine({
      rcPrefix: 'host-a',
      bootLabel: 'com.stitchmux.test-daemon',
      tmuxSocket: 'test-agy-neg',
      stateDir,
      projectsDir: join(root, 'projects'),
      antigravityBin: badUrlAgy,
      antigravityDataDir: join(root, 'agy-default'),
      antigravityProfiles: { work: { dataDir: profileDir } },
    });

    const publisher = new ControlPublisher(mBad);
    const control = createControlServer(mBad, publisher, undefined, () => mBad);
    const socket = join(stateDir, 'control', 'api.sock');
    const owner = createControlClient({ socket });
    try {
      // 1. Invalid OAuth URL is refused fail-closed and child process is killed.
      const badStart = await catchApiError(() =>
        owner['profile.authStart']({ agent: 'antigravity', profile: 'work' }),
      );
      expect(badStart.code).toBe('UNAVAILABLE');
      expect(badStart.message).not.toContain('evil.example');
      expect(badStart.message).not.toContain('bad-state');

      // 2. ACP `initialize` without `agentCapabilities.auth.logout` returns `unsupported`.
      const unsupportedLogout = await owner['profile.authLogout']({
        agent: 'antigravity',
        profile: 'work',
      });
      expect(unsupportedLogout.outcome).toBe('unsupported');

      // 3. Expired TTL rejects `respondAntigravityCodeAuth` with `not-found` and kills the process.
      const shortFlow = await startAntigravityCodeAuth({
        executable: goodAgy,
        dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-profile'],
        forceFileStorage: true,
        profile: 'work',
        principalKey: 'owner',
        ttlMs: 80,
      });
      expect(shortFlow.ok).toBe(true);
      if (!shortFlow.ok) throw new Error('Expected flow');
      const shortSpawn = z
        .looseObject({ pid: z.number() })
        .parse(JSON.parse(readFileSync(join(logDir, 'last-login-spawn.json'), 'utf8')));
      expect(await waitUntil(() => !isPidAlive(shortSpawn.pid))).toBe(true);
      const afterTtl = await respondAntigravityCodeAuth({
        flowId: shortFlow.flowId,
        profile: 'work',
        principalKey: 'owner',
        codeOrUrl: '4/0A-late-code',
      });
      expect(afterTtl.kind).toBe('not-found');

      // 4. Restarting the same (profile, principalKey) kills the previous pending process, and
      // `closeActiveAuthProcesses()` terminates the replacement cleanly.
      const firstFlow = await startAntigravityCodeAuth({
        executable: goodAgy,
        dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-profile'],
        forceFileStorage: false,
        profile: 'default',
        principalKey: 'owner',
        ttlMs: 60_000,
      });
      expect(firstFlow.ok).toBe(true);
      const firstSpawn = z
        .looseObject({
          pid: z.number(),
          forceFileStorage: z.string().nullable(),
          sshConnection: z.string().nullable(),
        })
        .parse(JSON.parse(readFileSync(join(logDir, 'last-login-spawn.json'), 'utf8')));
      expect(firstSpawn.forceFileStorage).toBeNull();
      expect(firstSpawn.sshConnection).toBeNull();
      expect(isPidAlive(firstSpawn.pid)).toBe(true);

      const secondFlow = await startAntigravityCodeAuth({
        executable: goodAgy,
        dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-profile'],
        forceFileStorage: false,
        profile: 'default',
        principalKey: 'owner',
        ttlMs: 60_000,
      });
      expect(secondFlow.ok).toBe(true);
      if (!secondFlow.ok) throw new Error('Expected replacement flow');
      // Previous process for same (profile, principalKey) is closed automatically.
      expect(await waitUntil(() => !isPidAlive(firstSpawn.pid))).toBe(true);

      const secondSpawn = z
        .looseObject({ pid: z.number() })
        .parse(JSON.parse(readFileSync(join(logDir, 'last-login-spawn.json'), 'utf8')));
      expect(isPidAlive(secondSpawn.pid)).toBe(true);

      closeActiveAuthProcesses();
      expect(await waitUntil(() => !isPidAlive(secondSpawn.pid))).toBe(true);
      const afterClose = await respondAntigravityCodeAuth({
        flowId: secondFlow.flowId,
        profile: 'default',
        principalKey: 'owner',
        codeOrUrl: '4/0A-after-close',
      });
      expect(afterClose.kind).toBe('not-found');
    } finally {
      closeActiveAuthProcesses();
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
      await owner.close();
      control.accounts.close();
      control.grantStreams.close();
      publisher.close();
      await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('logout fails closed for starting/default-dir/locked sessions, accepts newline-free RPC replies on fast exit, kills in-flight auth on shutdown, and rejects tokenless login exit 0', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-agy-oauth-edge-'));
    const stateDir = join(root, 'state');
    const binDir = join(root, 'bin');
    const logDir = join(root, 'logs');
    const defaultDataDir = join(root, 'agy-default');
    const namedDir = join(root, 'agy-named');
    const configFile = join(root, 'machine.json');
    for (const d of [stateDir, binDir, logDir, defaultDataDir, namedDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    writeFileSync(configFile, '{}\n', { mode: 0o600 });

    const prevConfig = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = configFile;

    // 1. Fake `agy` whose ACP logout writes JSON-RPC reply WITHOUT trailing '\n' and exits immediately,
    // and whose `--login` exits 0 WITHOUT writing `antigravity-oauth-token`.
    const fastExitNoTokenAgy = makeExecutable(
      join(binDir, 'agy-edge'),
      `#!${process.execPath}
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const logDir = ${JSON.stringify(logDir)};
mkdirSync(logDir, { recursive: true });
if (args[0] === '--version') {
  console.log('1.5.28');
  process.exit(0);
}
if (args[0] === 'acp' && args.includes('--login')) {
  console.log('https://accounts.google.com/o/oauth2/auth?client_id=t&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=st-edge');
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    buf += decoder.decode(c.value, { stream: true });
    if (buf.includes('\\n')) break;
  }
  // Exit 0 deliberately without persisting any token file.
  process.exit(0);
}
if (args[0] === 'acp') {
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    buf += decoder.decode(c.value, { stream: true });
    const lines = buf.split(/\\r?\\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const msg = JSON.parse(trimmed);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { auth: { logout: true } } },
        }) + '\\n');
      } else if (msg.method === 'logout') {
        // Write reply WITHOUT trailing newline and immediately exit 0.
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        process.exit(0);
      }
    }
  }
}
process.exit(1);
`,
    );

    // 2. Fake `agy` that records its PID and hangs before emitting OAuth URL (tests in-flight shutdown).
    const pidFile = join(logDir, 'inflight.pid');
    const slowStartAgy = makeExecutable(
      join(binDir, 'agy-slow'),
      `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await Bun.sleep(60_000);
`,
    );

    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    const m: MachineConfig = makeMachine({
      rcPrefix: 'host-a',
      bootLabel: 'com.stitchmux.test-daemon',
      tmuxSocket: 'test-agy-edge',
      stateDir,
      projectsDir: workDir,
      antigravityBin: fastExitNoTokenAgy,
      antigravityDataDir: defaultDataDir,
      antigravityProfiles: {
        named: { dataDir: namedDir },
        aliasDefault: { dataDir: defaultDataDir },
      },
    });

    const publisher = new ControlPublisher(m);
    const control = createControlServer(m, publisher, undefined, () => m);
    const socket = join(stateDir, 'control', 'api.sock');
    const owner = createControlClient({ socket });
    try {
      // A. Starting-state session blocks logout with PRECONDITION_FAILED.
      const startingSession = makeAntigravitySession({
        name: 'ag-starting-named',
        dir: workDir,
        profileName: 'named',
        dataDir: namedDir,
      });
      await appendSession(m, startingSession);
      const now = Date.now();
      await new ManagedRuntimeStatusWriter(m, startingSession).write({
        protocol: 1,
        provider: 'antigravity',
        machine: m.rcPrefix,
        session: startingSession.name,
        threadId: startingSession.uuid,
        registrationGeneration: present(
          startingSession.registrationGeneration,
          'startingSession.registrationGeneration',
        ),
        generation: crypto.randomUUID(),
        sequence: 0,
        pid: process.pid,
        providerPid: process.pid,
        version: VERSION,
        connected: false,
        observedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
        state: 'unknown',
        reason: 'starting',
        startupPhase: 'initializing',
        turn: null,
        events: [],
        nativeSequence: 0,
        nativeItems: [],
        pendingRequests: [],
        nativeSelection: null,
        nativeSession: startingSession.nativeSession,
      });
      const startingBlocked = await catchAppError(() =>
        logoutAntigravityProfile({
          m,
          executable: fastExitNoTokenAgy,
          dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-named'],
          dataDir: namedDir,
          forceFileStorage: true,
          profile: 'named',
        }),
      );
      expect(startingBlocked.code).toBe('PRECONDITION_FAILED');
      expect(startingBlocked.message).toContain('ag-starting-named');

      // B. Default-profile session (session.profile === undefined) blocks logout of a named profile
      // pointing to the default dataDir!
      const defaultSession: Session = {
        name: 'ag-default-live',
        dir: workDir,
        uuid: crypto.randomUUID(),
        registrationGeneration: crypto.randomUUID(),
        flags: [],
        archived: false,
        resumeText: 'continue',
        agent: 'antigravity',
        runtime: 'native',
        promptModules: [],
        chatEnabled: true,
        nativeSession: {
          runtime: 'antigravity',
          id: `ag-${crypto.randomUUID()}`,
          version: '1',
        },
      };
      await appendSession(m, defaultSession);
      await writeLiveAntigravityStatus(m, defaultSession);

      const aliasBlocked = await catchAppError(() =>
        logoutAntigravityProfile({
          m,
          executable: fastExitNoTokenAgy,
          dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-default'],
          dataDir: defaultDataDir,
          forceFileStorage: true,
          profile: 'aliasDefault',
        }),
      );
      expect(aliasBlocked.code).toBe('PRECONDITION_FAILED');
      expect(aliasBlocked.message).toContain('ag-default-live');

      // C. Live owner.lock also blocks logout even when status.json is missing; dead PID lock does not.
      const lockedDir = join(root, 'agy-locked');
      mkdirSync(lockedDir, { recursive: true, mode: 0o700 });
      const lockedSession = makeAntigravitySession({
        name: 'ag-locked-only',
        dir: workDir,
        profileName: 'locked',
        dataDir: lockedDir,
      });
      await appendSession(m, lockedSession);
      mkdirSync(managedRuntimeRoot(m, lockedSession), { recursive: true, mode: 0o700 });
      writeFileSync(
        nativeOwnerLockPath(m, lockedSession),
        JSON.stringify({
          pid: process.pid,
          host: 'host-a',
          acquiredAt: new Date().toISOString(),
        }),
      );
      const lockBlocked = await catchAppError(() =>
        logoutAntigravityProfile({
          m,
          executable: fastExitNoTokenAgy,
          dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-locked'],
          dataDir: lockedDir,
          forceFileStorage: true,
          profile: 'locked',
        }),
      );
      expect(lockBlocked.code).toBe('PRECONDITION_FAILED');
      expect(lockBlocked.message).toContain('ag-locked-only');

      // D. Fast-exit newline-free JSON-RPC logout response succeeds cleanly (once lock PID is dead).
      writeFileSync(
        nativeOwnerLockPath(m, lockedSession),
        JSON.stringify({
          pid: 999_999,
          host: 'host-a',
          acquiredAt: new Date().toISOString(),
        }),
      );
      const fastLogout = await logoutAntigravityProfile({
        m,
        executable: fastExitNoTokenAgy,
        dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-locked'],
        dataDir: lockedDir,
        forceFileStorage: true,
        profile: 'locked',
      });
      expect(fastLogout.outcome).toBe('logged-out');

      // E. closeActiveAntigravityAuthFlows() kills an in-flight process during `await ready`.
      const inFlightStart = startAntigravityCodeAuth({
        executable: slowStartAgy,
        dirFlags: ['--gemini_dir', root, '--app_data_dir', 'agy-named'],
        forceFileStorage: true,
        profile: 'named',
        principalKey: 'owner',
        captureTimeoutMs: 10_000,
      });
      expect(await waitUntil(() => existsSync(pidFile))).toBe(true);
      const inFlightPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(isPidAlive(inFlightPid)).toBe(true);
      closeActiveAntigravityAuthFlows();
      const inFlightRes = await inFlightStart;
      expect(inFlightRes.ok).toBe(false);
      expect(await waitUntil(() => !isPidAlive(inFlightPid))).toBe(true);

      // F. respondHostProfileAuth returns `failed` (not `authenticated`) when `--login` exits 0
      // without persisting profile credentials.
      const startNoToken = await owner['profile.authStart']({
        agent: 'antigravity',
        profile: 'named',
      });
      expect(startNoToken.outcome).toBe('code-entry');
      if (startNoToken.outcome !== 'code-entry') throw new Error('Expected code-entry');
      const respondNoToken = await owner['profile.authRespond']({
        agent: 'antigravity',
        profile: 'named',
        flowId: startNoToken.flowId,
        codeOrUrl: '4/0A-no-token-code',
      });
      expect(respondNoToken.outcome).toBe('failed');
      if (respondNoToken.outcome === 'failed') {
        expect(respondNoToken.reason).toContain('without persisting credentials');
      }
    } finally {
      closeActiveAuthProcesses();
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
      await owner.close();
      control.accounts.close();
      control.grantStreams.close();
      publisher.close();
      await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
