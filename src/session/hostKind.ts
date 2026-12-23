import { existsSync } from 'node:fs';
import { hasNativeRuntime, hasNoComposer } from '../runtime/modes.ts';
import type { MachineConfig, Session } from '../types.ts';

// A leaf on purpose: the prompt every launch path builds asks it, and `host.ts` reaches the agent
// registry through its status imports — the prompt importing `host.ts` closed a module cycle that
// left `codexProvider` uninitialized when a test loaded the registry first. `runtime/modes.ts` has
// only a type-only import of `Session`, keeping this module a pure leaf.

/**
 * Whether this host runs all sessions through `DirectSessionHost` (detached `_run` supervisors
 * tracked via `ProcessInstance`) instead of `tmux`. True in `--plugin-mode` or whenever `tmuxBin`
 * is not configured on the host.
 */
export function usesDirectHost(
  m: Pick<MachineConfig, 'pluginMode' | 'tmuxBin'>,
): boolean {
  return m.pluginMode === true || m.tmuxBin === undefined || !existsSync(m.tmuxBin);
}

/**
 * Whether a specific session runs under `DirectSessionHost` instead of `tmux`.
 *
 * True whenever the host itself has no tmux (`usesDirectHost`), or when the session is a headless
 * native runtime without an interactive terminal composer (`claude --runtime native`, `antigravity`,
 * `opencode`, `custom`) or a delegated native runtime (`codex --runtime app-server` with
 * `delegation`). Interactive TUI sessions and non-delegated `codex app-server` (which keeps an
 * interactive terminal client pane) continue to use `tmux` when configured.
 */
export function usesDirectSessionHost(
  m: Pick<MachineConfig, 'pluginMode' | 'tmuxBin'>,
  session?: Pick<Session, 'agent' | 'runtime' | 'delegation'>,
): boolean {
  if (usesDirectHost(m)) return true;
  if (session === undefined) return false;
  return (
    hasNoComposer(session) ||
    (hasNativeRuntime(session) && session.delegation !== undefined)
  );
}

/** Whether `tmux` is configured and executable on this host (and not disabled by `--plugin-mode`). */
export function hasTmuxHost(m: Pick<MachineConfig, 'pluginMode' | 'tmuxBin'>): boolean {
  return !usesDirectHost(m);
}
