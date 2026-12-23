import net from 'node:net';
import { dirname, join } from 'node:path';
import { verifyManagedLaunchRecipe } from '../../../config/launchRecipes.ts';
import { contextMutationPending } from '../../../context/store.ts';
import { delegationStopped } from '../../../delegation/stopRecord.ts';
import { verifyApplicationPolicy } from '../../../policy/resolve.ts';
import { readEnvOverlayRecord, removeEnvOverlay } from '../../../runtime/envOverlay.ts';
import { ManagedRuntimeExit } from '../../../runtime/exit.ts';
import { readRuntimeInput } from '../../../runtime/input.ts';
import {
  buildCodexMcpOverlay,
  readMcpOverlay,
  removeMcpOverlay,
} from '../../../runtime/mcpOverlay.ts';
import {
  createSessionProcessSandbox,
  declaredSessionEnvKeys,
  type SessionProcessSandboxOptions,
} from '../../../runtime/processSandbox.ts';
import { privateRuntimeDirectory } from '../../../runtime/store.ts';
import { nativeRuntimeWake } from '../../../runtime/wake.ts';
import { usesDirectSessionHost } from '../../../session/hostKind.ts';
import { loadSessions } from '../../../session/registry.ts';
import { ownerShouldSleep } from '../../../session/sleep/store.ts';
import { writeLaunchStamp } from '../../../session/status.ts';
import type { MachineConfig, Session } from '../../../types.ts';
import { promptInvocation } from '../../../util/env.ts';
import { HOME } from '../../../util/home.ts';
import { withLock } from '../../../util/lock.ts';
import { log } from '../../../util/log.ts';
import { grantIdentity, IDENTITY_ENV_KEYS } from '../../launch/identityEnv.ts';
import { computeStamp } from '../../launch/launchStamp.ts';
import { codexLaunchEnv } from '../launch.ts';
import { codexHistoryPresent } from '../resume.ts';
import { ownedChildAlive, stopOwnedChildGroup } from './child.ts';
import { OwnedCodexConnection } from './connection.ts';
import { ensureCodexImageDir } from './images.ts';
import { ownedCodexArgv, ownedCodexClientArgv } from './launch.ts';
import { ownedCodexSocket } from './paths.ts';

type Process = ReturnType<typeof Bun.spawn>;

async function stopProcess(proc: Process): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (proc.exitCode === null) proc.kill('SIGKILL');
  }, 2_000);
  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}

async function socketOccupied(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(path);
    const finish = (occupied: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(occupied);
    };
    const timer = setTimeout(() => finish(true), 500);
    socket.once('connect', () => finish(true));
    socket.once('error', (error) =>
      finish(
        !('code' in error && ['ENOENT', 'ECONNREFUSED'].includes(String(error.code))),
      ),
    );
  });
}

/** One native server per session; the provider's own OS writer lock also guards its UUID. */
export async function runOwnedCodexProcess(
  m: MachineConfig,
  initial: Session,
  promote?: (uuid: string) => Promise<Session>,
): Promise<void> {
  if (delegationStopped(m, initial)) throw new Error('Delegated work has ended');
  verifyManagedLaunchRecipe(m, initial);
  if (initial.applicationPolicy !== undefined)
    verifyApplicationPolicy(m, 'codex', initial.applicationPolicy);
  const socket = ownedCodexSocket(m, initial.name);
  privateRuntimeDirectory(dirname(socket));
  await withLock(
    `${socket}.owner`,
    async () => {
      // Never attach to an orphan or another supervisor by accidentally reusing its endpoint.
      if (await socketOccupied(socket))
        throw new Error('Native runtime endpoint already has an owner');
      if (promote === undefined && !codexHistoryPresent(initial, m))
        throw new Error(
          'Native resume history is missing; refusing to create another conversation',
        );
      await run(m, initial, promote);
    },
    'native Codex runtime',
  );
}

/**
 * Build the separated environments for the Codex App Server (receives per-session env & MCP
 * overlays, with StitchMux identity vars pinned) and its interactive TUI client (never receives
 * per-session env or MCP overlays).
 */
export function buildOwnedCodexProcessEnv(
  m: MachineConfig,
  initial: Session,
): {
  readonly clientEnv: Record<string, string | undefined>;
  readonly serverEnv: Record<string, string | undefined>;
  readonly mcpOverlayEnv: Record<string, string>;
} {
  const clientEnv = codexLaunchEnv(m, initial);
  grantIdentity(clientEnv, m, initial);
  const envOverlay =
    initial.delegation === undefined ? readEnvOverlayRecord(m, initial) : null;
  const mcpOverlay = initial.delegation === undefined ? readMcpOverlay(m, initial) : null;
  const mcpOverlayEnv =
    mcpOverlay !== null && mcpOverlay.length > 0
      ? buildCodexMcpOverlay(mcpOverlay).env
      : {};
  const serverEnv: Record<string, string | undefined> =
    envOverlay !== null || Object.keys(mcpOverlayEnv).length > 0
      ? { ...clientEnv, ...(envOverlay ?? {}), ...mcpOverlayEnv }
      : clientEnv;
  if (envOverlay !== null) {
    for (const key of IDENTITY_ENV_KEYS) {
      if (clientEnv[key] !== undefined) serverEnv[key] = clientEnv[key];
    }
  }
  return { clientEnv, serverEnv, mcpOverlayEnv };
}

/**
 * Where Codex keeps its listener lock and socket: `codex app-server --listen` creates them under
 * `/tmp/codex-daemon-<uid>` whatever `TMPDIR` says. Under Bubblewrap `/tmp` is the sandbox's own
 * tmpfs; macOS Seatbelt shares the host's `/tmp`, so there the directory must be writable or
 * Codex exits with `Operation not permitted` before it listens.
 */
export function codexDaemonDir(
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'darwin') return null;
  return join('/private/tmp', `codex-daemon-${process.getuid?.() ?? 0}`);
}

/** The sandbox an owned Codex App Server runs in. */
export function ownedCodexSandboxOptions(
  m: MachineConfig,
  session: Session,
  options: {
    profile: NonNullable<Session['sandbox']>;
    executable: string;
    socket: string;
    envKeys: readonly string[];
    platform?: NodeJS.Platform;
  },
): SessionProcessSandboxOptions {
  const daemonDir = codexDaemonDir(options.platform);
  // Codex creates it 0700 itself; creating it first keeps that true when the sandbox would be
  // the first to ask for it.
  if (daemonDir !== null) privateRuntimeDirectory(daemonDir);
  return {
    profile: options.profile,
    executable: options.executable,
    writableDirs: [
      m.codexHome ?? join(HOME, '.codex'),
      dirname(options.socket),
      ...(daemonDir === null ? [] : [daemonDir]),
    ],
    readOnlyPaths: [ensureCodexImageDir(session)],
    extraEnvKeys: [...options.envKeys],
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  };
}

async function run(
  m: MachineConfig,
  initial: Session,
  promote?: (uuid: string) => Promise<Session>,
): Promise<void> {
  const {
    clientEnv: env,
    serverEnv,
    mcpOverlayEnv,
  } = buildOwnedCodexProcessEnv(m, initial);
  const abort = new AbortController();
  let stopping = false;
  const stop = () => {
    stopping = true;
    abort.abort();
  };
  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const signal of signals) process.once(signal, stop);
  let server: Process | null = null;
  let client: Process | null = null;
  let connection: OwnedCodexConnection | null = null;
  let admitted = false;
  let stderrTail = '';
  let drain: Promise<void> = Promise.resolve();
  let wake: ReturnType<typeof nativeRuntimeWake> | null = null;
  try {
    const rawArgv = ownedCodexArgv(initial, m);
    let spawnArgv = rawArgv;
    let spawnCwd = initial.dir;
    let spawnEnv: Record<string, string | undefined> = serverEnv;
    if (initial.sandbox !== undefined) {
      const executable = rawArgv[0];
      if (executable === undefined) throw new Error('Owned Codex argv is empty');
      const socket = ownedCodexSocket(m, initial.name);
      const sandbox = createSessionProcessSandbox(
        m,
        initial,
        ownedCodexSandboxOptions(m, initial, {
          profile: initial.sandbox,
          executable,
          socket,
          envKeys: [...declaredSessionEnvKeys(m, initial), ...Object.keys(mcpOverlayEnv)],
        }),
      );
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(serverEnv))
        if (v !== undefined) cleanEnv[k] = v;
      const wrapped = await sandbox.wrapCommand({
        executable,
        args: rawArgv.slice(1),
        cwd: initial.dir,
        env: cleanEnv,
        signal: abort.signal,
      });
      spawnArgv = [wrapped.executable, ...wrapped.args];
      spawnCwd = wrapped.cwd;
      spawnEnv = wrapped.env;
    }
    const child = Bun.spawn(spawnArgv, {
      cwd: spawnCwd,
      env: spawnEnv,
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    });
    server = child;
    void child.exited.then(() => abort.abort());
    drain = (async () => {
      for await (const bytes of child.stderr)
        stderrTail = (stderrTail + Buffer.from(bytes).toString()).slice(-8_192);
    })();
    const deadline = Date.now() + m.codexCorrelationTimeoutMs;
    while (!abort.signal.aborted) {
      const candidate = new OwnedCodexConnection(m, initial, child.pid, () =>
        wake?.notify(),
      );
      try {
        await candidate.open(abort.signal);
        connection = candidate;
        break;
      } catch (error) {
        await candidate.close('starting');
        if (Date.now() >= deadline) throw error;
        await Bun.sleep(100);
      }
    }
    if (connection === null) throw new Error('Native App Server exited before admission');
    let session = await connection.admit(promote !== undefined, abort.signal);
    const cleanupMigrated = () => {
      if (session.delegation === undefined && session.uuid !== initial.uuid) {
        removeMcpOverlay(m, session);
        removeEnvOverlay(m, session);
      }
    };
    if (stopping) {
      cleanupMigrated();
      return;
    }
    if (child.exitCode !== null) {
      cleanupMigrated();
      throw new Error('Native App Server exited during admission');
    }
    if (promote !== undefined) {
      try {
        session = await promote(session.uuid);
      } catch (error) {
        cleanupMigrated();
        throw error;
      }
    }
    admitted = true;
    connection.activateEvents(session);
    wake = nativeRuntimeWake(m, session, abort.signal);
    let inputPending = true;
    let contextPending = true;
    writeLaunchStamp(session.name, computeStamp(session, m, promptInvocation()));
    let reconnectAt = 0;
    let reconnectDelay = 500;
    let clientAt = 0;
    while (!abort.signal.aborted) {
      if (ownerShouldSleep(m, session) || delegationStopped(m, session)) {
        stopping = true;
        break;
      }
      // Some launchers leave a native grandchild holding stderr after their own death, so the
      // process exit promise alone is not a sufficient crash detector.
      if (!ownedChildAlive(child.pid))
        throw new ManagedRuntimeExit('Native provider launcher exited');
      if (
        !usesDirectSessionHost(m, session) &&
        process.stdout.isTTY === true &&
        (client === null || client.exitCode !== null) &&
        Date.now() >= clientAt
      ) {
        client = Bun.spawn(ownedCodexClientArgv(session, m), {
          cwd: session.dir,
          env,
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
        });
        clientAt = Date.now() + 5_000;
      }
      if (Date.now() >= reconnectAt) {
        const commandsChanged = wake.changed();
        if (commandsChanged) {
          const current = loadSessions(m).find((row) => row.name === session.name);
          if (
            current?.uuid !== session.uuid ||
            current.runtime !== session.runtime ||
            current.registrationGeneration !== session.registrationGeneration
          ) {
            throw new Error(
              'Managed identity changed while the native runtime was alive',
            );
          }
        }
        try {
          if (connection === null) {
            const candidate = new OwnedCodexConnection(m, session, child.pid, () =>
              wake?.notify(),
            );
            connection = candidate;
            await candidate.open(abort.signal);
            await candidate.admit(false, abort.signal);
            candidate.activateEvents(session);
            inputPending = true;
            contextPending = true;
          } else {
            if (commandsChanged || inputPending) {
              await connection.applyControlResponse();
              await connection.applyInterrupt(session);
              await connection.applyInput(session);
              const input = readRuntimeInput(m, session);
              inputPending = input !== null && input.phase !== 'accepted';
            }
            if (commandsChanged || contextPending) {
              connection.applyContext(session, abort.signal);
              contextPending = contextMutationPending(m, session);
            }
            await connection.refresh(session);
          }
          reconnectDelay = 500;
        } catch (error) {
          if (!abort.signal.aborted)
            log.warn({
              msg: 'native observer reconnecting',
              name: session.name,
              error: String(error),
            });
          await connection?.close('disconnected').catch((error: unknown) =>
            log.error({
              msg: 'native disconnect publication failed',
              error: String(error),
            }),
          );
          connection = null;
          reconnectAt = Date.now() + reconnectDelay;
          reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
        }
      }
      await wake.wait(500);
    }
    if (!stopping)
      throw new ManagedRuntimeExit('Native App Server exited after admission');
  } catch (error) {
    if (stopping) return;
    // A server that exited before admission has usually said why on stderr: read it to the end
    // before reporting, or the line that explains the failure is still in the pipe.
    if (server !== null && server.exitCode !== null)
      await Promise.race([drain, Bun.sleep(1_000)]);
    log.error({
      msg: 'owned Codex runtime failure',
      name: initial.name,
      error: String(error),
      stderr: stderrTail,
    });
    if (admitted && server?.exitCode !== null)
      throw new ManagedRuntimeExit(String(error));
    throw error;
  } finally {
    abort.abort();
    wake?.close();
    await connection
      ?.close('stopped')
      .catch((error: unknown) =>
        log.error({ msg: 'native stop publication failed', error: String(error) }),
      );
    if (client !== null) await stopProcess(client);
    if (server !== null) await stopOwnedChildGroup(server);
    await drain;
    for (const signal of signals) process.removeListener(signal, stop);
  }
}
