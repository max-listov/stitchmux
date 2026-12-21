import { removeCodexImageDir } from '../agent/codex/owned/images.ts';
import { removeOpenCodeSandboxHome } from '../agent/opencode/sandboxHome.ts';
import {
  clearMessageJournalState,
  clearStaleMessageJournalState,
  hasStaleMessageJournalState,
} from '../chat/messageOperationStore.ts';
import {
  clearContextState,
  clearStaleContextState,
  hasStaleContextState,
} from '../context/store.ts';
import {
  clearStaleEnvOverlay,
  hasStaleEnvOverlay,
  removeEnvOverlay,
} from '../runtime/envOverlay.ts';
import {
  clearStaleMcpOverlay,
  hasStaleMcpOverlay,
  removeMcpOverlay,
} from '../runtime/mcpOverlay.ts';
import {
  clearSelectionState,
  clearStaleSelectionState,
  hasStaleSelectionState,
} from '../runtime/selection.ts';
import {
  clearStaleSteeringState,
  clearSteeringState,
  hasStaleSteeringState,
} from '../steering/store.ts';
import type { MachineConfig, Session } from '../types.ts';
import {
  type ClearStaleSleepResult,
  clearSleepState,
  clearStaleSleepState,
} from './sleep/store.ts';

/**
 * Remove provisional overlay files, the per-session OpenCode sandbox home and the Codex image
 * staging directory created before a failed session registration completed.
 */
export function clearProvisionalSessionOverlays(
  m: MachineConfig,
  s: Pick<Session, 'name' | 'uuid' | 'agent' | 'sandbox' | 'registrationGeneration'>,
  successor?: Session,
): void {
  removeMcpOverlay(m, s);
  removeEnvOverlay(m, s);
  if (s.agent === 'opencode' && s.sandbox !== undefined) removeOpenCodeSandboxHome(s);
  if (s.agent === 'codex') removeCodexImageDir(s, successor);
}

/**
 * Forget all registration-scoped runtime journals for a removed session or an abandoned `(name, uuid)`
 * key. Provider conversation history stays on disk untouched. `successor` is the same registration
 * re-pinned to another conversation: what is named by the registration rather than the uuid stays.
 */
export function clearRemovedRegistrationState(
  m: MachineConfig,
  s: Session,
  successor?: Session,
): void {
  clearSleepState(m, s);
  clearSelectionState(m, s);
  clearContextState(m, s);
  clearMessageJournalState(m, s);
  clearSteeringState(m, s);
  clearProvisionalSessionOverlays(m, s, successor);
}

export function hasStaleNativeJournals(m: MachineConfig, s: Session): boolean {
  if (s.registrationGeneration === undefined) return false;
  return (
    hasStaleSelectionState(m, s) ||
    hasStaleContextState(m, s) ||
    hasStaleMessageJournalState(m, s) ||
    hasStaleSteeringState(m, s) ||
    hasStaleMcpOverlay(m, s) ||
    hasStaleEnvOverlay(m, s)
  );
}

/**
 * Remove only valid native journals (`selection`, `context`, `message-receipts`, `steering`,
 * `mcp-overlay`, `env-overlay`) that belong to a replaced registration. Never deletes corrupt files or current
 * registration state, and is a no-op until `s.registrationGeneration` is assigned.
 */
export function clearStaleNativeJournals(m: MachineConfig, s: Session): string[] {
  if (s.registrationGeneration === undefined) return [];
  const removed: string[] = [];
  if (clearStaleSelectionState(m, s)) removed.push('selection');
  if (clearStaleContextState(m, s)) removed.push('context');
  if (clearStaleMessageJournalState(m, s)) removed.push('message-receipts');
  if (clearStaleSteeringState(m, s)) removed.push('steering');
  if (clearStaleMcpOverlay(m, s)) removed.push('mcp-overlay');
  if (clearStaleEnvOverlay(m, s)) removed.push('env-overlay');
  return removed;
}

export interface ClearStaleRegistrationResult extends ClearStaleSleepResult {
  readonly removedNativeJournals: readonly string[];
}

/**
 * Remove every valid registration-scoped journal under `managedRuntimeRoot(m, s)` that belongs to
 * a different registration. Safe to call synchronously under `registry.lock` (takes no locks).
 */
export function clearStaleRegistrationState(
  m: MachineConfig,
  s: Session,
): ClearStaleRegistrationResult {
  const sleep = clearStaleSleepState(m, s);
  const removedNativeJournals = clearStaleNativeJournals(m, s);
  return { ...sleep, removedNativeJournals };
}
