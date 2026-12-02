import { existsSync } from 'node:fs';
import type { MachineConfig } from '../types.ts';

// A leaf on purpose: the prompt every launch path builds asks it, and `host.ts` reaches the agent
// registry through its status imports — the prompt importing `host.ts` closed a module cycle that
// left `codexProvider` uninitialized when a test loaded the registry first.

/**
 * Whether this host runs sessions through `DirectSessionHost` (detached `_run` supervisors tracked
 * via `ProcessInstance`) instead of `tmux`. True in `--plugin-mode` or whenever `tmuxBin` is not
 * configured on the host.
 */
export function usesDirectHost(m: Pick<MachineConfig, 'pluginMode' | 'tmuxBin'>): boolean {
  return m.pluginMode === true || m.tmuxBin === undefined || !existsSync(m.tmuxBin);
}

/** Whether `tmux` is configured and executable on this host (and not disabled by `--plugin-mode`). */
export function hasTmuxHost(m: Pick<MachineConfig, 'pluginMode' | 'tmuxBin'>): boolean {
  return !usesDirectHost(m);
}
