import { listAgentLiveness } from '../tmux/agentPane.ts';
import {
  applySessionOptionsBatch,
  hasSession as hasTmuxSession,
  killSession as killTmuxSession,
  killSessionIfGeneration as killTmuxSessionIfGeneration,
  newSession as newTmuxSession,
} from '../tmux/tmux.ts';
import type { MachineConfig, Session } from '../types.ts';
import {
  isDirectSessionRunning,
  listDirectSupervisors,
  stopDirectSupervisor,
  stopDirectSupervisorIfGeneration,
} from './directHost.ts';
import { hasTmuxHost, usesDirectSessionHost } from './hostKind.ts';

export { pidExists } from '../external/terminate.ts';
export {
  buildDirectChildEnv,
  type DirectSupervisorInventory,
  type DirectSupervisorRecord,
  directSupervisorPath,
  directSupervisorsDir,
  isDirectSessionRunning,
  listDirectSupervisors,
  startDirectSupervisor,
  stopDirectSupervisor,
  stopDirectSupervisorIfGeneration,
} from './directHost.ts';

/** Check whether a session is running under either `DirectSessionHost` or `TmuxSessionHost`. */
export async function isSessionHostRunning(
  m: MachineConfig,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (await isDirectSessionRunning(m, name)) return true;
  if (!hasTmuxHost(m)) return false;
  return hasTmuxSession(m, name, signal);
}

/**
 * Reason `attach` cannot open a tmux terminal for `session`, or `null` when it can.
 *
 * Refuses BEFORE `wakeBeforeAttach` when the session uses `DirectSessionHost` (headless native or
 * tmux-less host) unless a pre-upgrade legacy tmux session is still live for it.
 */
export async function tmuxAttachRefusal(
  m: MachineConfig,
  session: Session,
): Promise<string | null> {
  if (!usesDirectSessionHost(m, session)) return null;
  if (hasTmuxHost(m) && (await hasTmuxSession(m, session.name))) return null;
  if (!hasTmuxHost(m)) {
    return `${session.name} cannot be attached: this host runs without tmux (DirectSessionHost)`;
  }
  return `${session.name} runs headless under DirectSessionHost without a tmux terminal (use 'stitchmux logs ${session.name}' or the control API)`;
}

/** Stop a session across both `DirectSessionHost` and (if configured) `TmuxSessionHost`. */
export async function stopSessionHost(
  m: MachineConfig,
  name: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const direct = await stopDirectSupervisor(m, name);
  if (!hasTmuxHost(m)) return direct;
  const tmux = await killTmuxSession(m, name);
  return {
    killed: direct.killed || tmux.killed,
    lingering: direct.lingering ?? tmux.lingering,
  };
}

/** Stop a bootstrap session matching `generation` across direct and tmux hosts. */
export async function stopSessionHostIfGeneration(
  m: MachineConfig,
  name: string,
  generation: string,
): Promise<{ killed: boolean; lingering: number | null }> {
  const direct = await stopDirectSupervisorIfGeneration(m, name, generation);
  if (!hasTmuxHost(m)) return direct;
  const tmuxKilled = await killTmuxSessionIfGeneration(m, name, generation);
  return {
    killed: direct.killed || tmuxKilled,
    lingering: direct.lingering,
  };
}

/** Running session names across `DirectSessionHost` and (when configured) `TmuxSessionHost`. */
export async function sessionHostRunningNames(m: MachineConfig): Promise<Set<string>> {
  const direct = await listDirectSupervisors(m);
  if (!hasTmuxHost(m)) return direct.live;
  const tmux = await listAgentLiveness(m);
  for (const name of direct.live) tmux.live.add(name);
  return tmux.live;
}

/** Observe liveness across direct supervisors and (when configured) tmux agent panes. */
export async function observeSessionHostLiveness(
  m: MachineConfig,
): Promise<{ live: Set<string>; agentGone: Set<string>; uncertain: Set<string> }> {
  const direct = await listDirectSupervisors(m);
  if (!hasTmuxHost(m)) {
    return { live: direct.live, agentGone: new Set(), uncertain: new Set() };
  }
  const tmux = await listAgentLiveness(m);
  for (const name of direct.live) {
    tmux.live.add(name);
    tmux.agentGone.delete(name);
    tmux.uncertain.delete(name);
  }
  return tmux;
}

/** Apply standard pane/session options when running under `TmuxSessionHost`. */
export async function startTmuxHostSession(
  m: MachineConfig,
  input: {
    name: string;
    dir: string;
    cmd: string[];
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<void> {
  await newTmuxSession(m, input.name, input.dir, input.cmd, input.extraEnv ?? {}, input.signal);
  await applySessionOptionsBatch(
    m,
    input.name,
    [
      ['automatic-rename', 'off'],
      ['allow-rename', 'off'],
      ['mouse', 'on'],
      ['history-limit', '50000'],
    ],
    [['allow-passthrough', 'on']],
    input.signal,
  );
}
