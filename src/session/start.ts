import { claudeExecutorProfile } from '../agent/claude/native/driver.ts';
import { rcName } from '../config/machine.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { MachineConfig, PendingSession } from '../types.ts';
import { SELF_ARGV_NO_ENV_FILE } from '../util/env.ts';
import { log } from '../util/log.ts';
import { launchInBoundary } from './boundary.ts';
import { isSessionHostRunning, startDirectSupervisor, startTmuxHostSession } from './host.ts';
import { usesDirectHost } from './hostKind.ts';
import { findSession, loadSessions } from './registry.ts';
import { tuiBootstrapWrapperArgv, tuiWrapperArgv } from './tuiWrapper.ts';

/** Start stitchmux's supervisor under `DirectSessionHost` (plugin/tmux-less) or `tmux` (minimal POSIX wrapper for interactive TUI sessions). Idempotent. */
export async function startSession(
  m: MachineConfig,
  name: string,
  dir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (await isSessionHostRunning(m, name, signal)) {
    console.log(`${name} already running`);
    return;
  }
  const session = findSession(loadSessions(m), name);
  const command =
    !usesDirectHost(m) && session !== undefined && !hasNativeRuntime(session)
      ? tuiWrapperArgv(m, name)
      : [...SELF_ARGV_NO_ENV_FILE, '_run', name];
  if (usesDirectHost(m)) {
    if (session !== undefined && !hasNativeRuntime(session)) {
      throw new Error(
        `Session '${name}' requires an interactive terminal (tmux-not-configured); use a native runtime or configure tmuxBin`,
      );
    }
    await startDirectSupervisor(m, {
      name,
      dir,
      sessionId: session?.uuid ?? name,
      cmd: command,
      ...(session?.resourceLimits === undefined ? {} : { limits: session.resourceLimits }),
      ...(signal === undefined ? {} : { signal }),
    });
  } else {
    await startTmuxHostSession(m, {
      name,
      dir,
      cmd: session === undefined ? command : launchInBoundary(session, command),
      ...(signal === undefined ? {} : { signal }),
    });
  }
  log.info({ msg: 'session started', name, rc: rcName(m, name), dir });
  console.log(`started ${name} (${rcName(m, name)})`);
}

/** Start the provider's pending transaction in a direct supervisor or tmux pane. */
export async function startBootstrapSession(
  m: MachineConfig,
  pending: PendingSession,
): Promise<void> {
  const { session, operation, generation } = pending;
  const { name, dir } = session;
  if (await isSessionHostRunning(m, name)) throw new Error(`${name} already running`);
  const usePosixCodexBootstrap =
    !usesDirectHost(m) && session.agent === 'codex' && !hasNativeRuntime(session);
  const command = usePosixCodexBootstrap
    ? tuiBootstrapWrapperArgv(m, generation, name)
    : [...SELF_ARGV_NO_ENV_FILE, '_bootstrap', generation];
  const extraEnv: Record<string, string> = { STITCHMUX_BOOTSTRAP_GENERATION: generation };
  // The SDK's standalone forkSession reads the owning process environment, before a query exists.
  if (session.agent === 'claude' && operation.kind === 'fork') {
    const profile = claudeExecutorProfile(m, session);
    if (usesDirectHost(m)) {
      if (profile.claudeConfigDir !== 'default') extraEnv.CLAUDE_CONFIG_DIR = profile.home;
    } else {
      command.unshift(
        '/usr/bin/env',
        ...(profile.claudeConfigDir === 'default'
          ? ['-u', 'CLAUDE_CONFIG_DIR']
          : [`CLAUDE_CONFIG_DIR=${profile.home}`]),
      );
    }
  }
  if (usesDirectHost(m)) {
    if (!hasNativeRuntime(session)) {
      throw new Error(
        `Session '${name}' requires an interactive terminal (tmux-not-configured); use a native runtime or configure tmuxBin`,
      );
    }
    await startDirectSupervisor(m, {
      name,
      dir,
      sessionId: generation,
      cmd: command,
      extraEnv,
      generation,
      ...(session.resourceLimits === undefined ? {} : { limits: session.resourceLimits }),
    });
    return;
  }
  // A pending session has no uuid yet; its scope is named by the create's generation, and the
  // monitoring row attributes the scope to the session by its root process, not by that name.
  await startTmuxHostSession(m, {
    name,
    dir,
    cmd: launchInBoundary({ uuid: generation, resourceLimits: session.resourceLimits }, command),
    extraEnv,
  });
}
