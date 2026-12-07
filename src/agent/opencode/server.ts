import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { z } from 'zod';
import { verifyManagedLaunchRecipe } from '../../config/launchRecipes.ts';
import { captureNativeStderr, recordRuntimeDiagnostic } from '../../runtime/diagnostics.ts';
import { applyOpenCodeMcpOverlayEnv, readMcpOverlay } from '../../runtime/mcpOverlay.ts';
import {
  createSessionProcessSandbox,
  declaredSessionEnvKeys,
} from '../../runtime/processSandbox.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { compareSemver } from '../../util/version.ts';
import { stopOwnedChildGroup } from '../codex/owned/child.ts';
import { clearIdentity, grantIdentity } from '../launch/identityEnv.ts';
import { sessionEnvRecipe } from '../launch/sessionEnv.ts';
import { boundedOpenCodeFetch } from './http.ts';

const HealthSchema = z.object({ healthy: z.literal(true), version: z.string().min(1).max(64) });

/** The native schema is pinned; older native servers must not silently drop correlation metadata. */
export function preflightOpenCode(m: MachineConfig): void {
  if (m.opencodeBin === undefined) throw new Error('OpenCode executable is not configured');
  const result = Bun.spawnSync([m.opencodeBin, '--version'], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 5_000,
  });
  const version = result.stdout.toString().trim();
  if (
    result.exitCode !== 0 ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    compareSemver(version, '1.18.20') < 0
  )
    throw new Error('Managed OpenCode requires version 1.18.20 or newer');
}

async function ephemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      socket.close((error) => {
        if (error) reject(error);
        else if (address === null || typeof address === 'string')
          reject(new Error('No loopback listener address'));
        else resolve(address.port);
      });
    });
  });
}

/** Only this scope can stop the child. Authentication prevents a port-reuse race attaching another server. */
export async function startOpenCodeServer(
  m: MachineConfig,
  session: Pick<Session, 'dir' | 'envFile'>,
  signal: AbortSignal,
  /** The managed session this server runs for; absent for a server that is nobody's session. */
  identity?: Session,
) {
  preflightOpenCode(m);
  if (m.opencodeBin === undefined) throw new Error('OpenCode executable is not configured');
  const port = await ephemeralPort();
  signal.throwIfAborted();
  const password = randomBytes(32).toString('base64url');
  const env = sessionEnvRecipe(session, process.env, process.env.NODE_ENV);
  if (env.refused.length) throw new Error('Declared environment contains reserved names');
  if (identity) {
    verifyManagedLaunchRecipe(m, identity);
    grantIdentity(env.env, m, identity);
    if (identity.delegation === undefined) {
      const overlay = readMcpOverlay(m, identity);
      if (overlay !== null && overlay.length > 0) applyOpenCodeMcpOverlayEnv(env.env, overlay);
    }
  } else {
    clearIdentity(env.env);
  }
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({
    ...env.env,
    OPENCODE_SERVER_USERNAME: 'opencode',
    OPENCODE_SERVER_PASSWORD: password,
  })) {
    if (v !== undefined) baseEnv[k] = v;
  }
  let spawnArgv = [m.opencodeBin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)];
  let spawnCwd = session.dir;
  let spawnEnv: Record<string, string> = baseEnv;
  if (identity?.sandbox !== undefined) {
    const xdgDir = (value: string | undefined, fallback: string) =>
      value && value.trim().length > 0 ? value.trim() : fallback;
    const xdgData = xdgDir(baseEnv.XDG_DATA_HOME, join(HOME, '.local', 'share'));
    const xdgCache = xdgDir(baseEnv.XDG_CACHE_HOME, join(HOME, '.cache'));
    const xdgConfig = xdgDir(baseEnv.XDG_CONFIG_HOME, join(HOME, '.config'));
    const xdgState = xdgDir(baseEnv.XDG_STATE_HOME, join(HOME, '.local', 'state'));
    const writableDirs = [
      join(xdgData, 'opencode'),
      join(xdgCache, 'opencode'),
      join(xdgConfig, 'opencode'),
      join(xdgState, 'opencode'),
    ];
    // Bubblewrap `--bind` requires each mount source directory to exist on the host before launch.
    for (const dir of writableDirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sandbox = createSessionProcessSandbox(m, identity, {
      profile: identity.sandbox,
      executable: m.opencodeBin,
      writableDirs,
      extraEnvKeys: declaredSessionEnvKeys(m, identity),
    });
    const wrapped = await sandbox.wrapCommand({
      executable: m.opencodeBin,
      args: ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
      cwd: session.dir,
      env: baseEnv,
      signal,
    });
    spawnArgv = [wrapped.executable, ...wrapped.args];
    spawnCwd = wrapped.cwd;
    spawnEnv = wrapped.env;
  }
  const child = Bun.spawn(spawnArgv, {
    cwd: spawnCwd,
    detached: true,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
    env: spawnEnv,
  });
  const stderr = captureNativeStderr(child.stderr);
  const client = createOpencodeClient({
    baseUrl: `http://127.0.0.1:${port}`,
    directory: session.dir,
    headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
    fetch: boundedOpenCodeFetch,
    throwOnError: true,
  });
  let stopped = false;
  const close = async () => {
    if (!stopped) {
      stopped = true;
      await stopOwnedChildGroup(child);
      await stderr.closed;
    }
  };
  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (child.exitCode !== null) throw new Error('Native server exited before readiness');
      try {
        const health = HealthSchema.parse(
          (
            await client.global.health({
              signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
            })
          ).data,
        );
        if (child.exitCode !== null) throw new Error('Native server exited during readiness');
        return { client, child, version: health.version, close, stderr: stderr.text };
      } catch (error) {
        if (Date.now() + 100 >= deadline) throw error;
        await Bun.sleep(100);
      }
    }
    throw new Error('Native server readiness expired');
  } catch (error) {
    await close();
    await recordRuntimeDiagnostic(
      m,
      identity?.name ?? null,
      'server-readiness',
      error,
      stderr.text(),
    );
    throw new Error('Native server could not become ready');
  }
}

export type OpenCodeServer = Awaited<ReturnType<typeof startOpenCodeServer>>;
export type OpenCodeClient = OpenCodeServer['client'];
