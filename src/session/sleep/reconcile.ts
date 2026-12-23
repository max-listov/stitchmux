import { withNativeAdmission } from '../../runtime/admission.ts';
import { hasNativeRuntime } from '../../runtime/modes.ts';
import { forgetAgentPane } from '../../tmux/agentPane.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { log } from '../../util/log.ts';
import {
  clearStaleNativeJournals,
  hasStaleNativeJournals,
} from '../registrationState.ts';
import { findSession, loadSessions } from '../registry.ts';
import { clearStatus } from '../status.ts';
import {
  processesReleasedAsync,
  sessionHasFreshLiveProcess,
  tmuxSessionAlive,
} from './release.ts';
import type { SleepRecord } from './schema.ts';
import {
  type ClearStaleSleepResult,
  clearStaleSleepState,
  inspectSleepRecord,
  writeSleep,
} from './store.ts';
import { hasStaleWakeOperations } from './wakeStore.ts';

const STALE_PHASE_MS = 30_000;

function logClearedStale(active: Session, cleared: ClearStaleSleepResult): void {
  if (!cleared.removedSleep && !cleared.removedWake) return;
  log.warn({
    msg: 'removed stale sleep state of a prior registration',
    name: active.name,
    staleGeneration: cleared.staleGeneration,
    currentGeneration: active.registrationGeneration ?? null,
    removedSleep: cleared.removedSleep,
    removedWake: cleared.removedWake,
  });
}

function logClearedNativeJournals(active: Session, removed: readonly string[]): void {
  if (removed.length === 0) return;
  log.warn({
    msg: 'removed stale native journals of a prior registration',
    name: active.name,
    currentGeneration: active.registrationGeneration ?? null,
    removed,
  });
}

function activeSessionFor(m: MachineConfig, s: Session): Session | null {
  const active = findSession(loadSessions(m), s.name);
  if (
    active === undefined ||
    active.archived ||
    active.uuid !== s.uuid ||
    active.registrationGeneration === undefined ||
    active.registrationGeneration !== s.registrationGeneration
  ) {
    return null;
  }
  return active;
}

/**
 * Remove stale sleep/wake state belonging to a replaced registration while the caller already holds
 * `withNativeAdmission(m, s)`. Re-checks the live registry first so a stale `Session` snapshot can
 * never delete a newer registration's sleep record. Never deletes corrupt files.
 */
export function clearStaleSleepStateIfActive(
  m: MachineConfig,
  s: Session,
): ClearStaleSleepResult {
  const active = activeSessionFor(m, s);
  if (active === null) {
    return { removedSleep: false, removedWake: false, staleGeneration: null };
  }
  const cleared = clearStaleSleepState(m, active);
  logClearedStale(active, cleared);
  return cleared;
}

/**
 * Remove both stale sleep/wake state and stale native journals (`selection`, `context`,
 * `message-receipts`, `steering`, `mcp-overlay`) for the verified active registration under
 * `withNativeAdmission(m, s)`. Never deletes corrupt files.
 */
export function clearStaleRegistrationStateIfActive(m: MachineConfig, s: Session): void {
  const active = activeSessionFor(m, s);
  if (active === null) return;
  logClearedStale(active, clearStaleSleepState(m, active));
  if (hasNativeRuntime(active)) {
    logClearedNativeJournals(active, clearStaleNativeJournals(m, active));
  }
}

/**
 * Reconcile crash-interrupted intermediate sleep phases (`requested` or `waking`) and remove dead
 * sleep/wake files left over from a prior registration so a daemon or host reboot can never wedge
 * a session permanently in `SLEEP_PENDING` or `IDENTITY_MISMATCH`.
 *
 * - stale `sleep.json` / `wake-operations.json` of a replaced registration -> removed once under
 *   admission lock after confirming `s` is still the active registration (corrupt files stay untouched).
 * - `requested` + processes & tmux gone -> settle to `sleeping` (and clear stale TUI status/pane cache).
 * - `requested` on a TUI session still alive past `STALE_PHASE_MS` (caller crashed before teardown)
 *   -> roll back to `awake` rather than killing a pane whose idle proof is stale.
 * - `waking` + fresh live process -> settle to `awake`.
 * - `waking` + tmux gone past `STALE_PHASE_MS` (without active wake) -> roll back to `sleeping`.
 */
export async function reconcileSleepRecord(
  m: MachineConfig,
  s: Session,
  options: {
    readonly activeWake?: boolean;
    readonly forceStaleRollback?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<SleepRecord | null> {
  const initialSleep = inspectSleepRecord(m, s);
  if (initialSleep.kind === 'corrupt') {
    log.warn({
      msg: 'ignoring unreadable sleep record',
      name: s.name,
      err: String(initialSleep.error),
    });
  }
  const hasStale =
    s.registrationGeneration !== undefined &&
    (initialSleep.kind === 'stale' ||
      hasStaleWakeOperations(m, s) ||
      (hasNativeRuntime(s) && hasStaleNativeJournals(m, s)));
  const needsPhaseReconcile =
    initialSleep.kind === 'current' &&
    (initialSleep.record.phase === 'requested' || initialSleep.record.phase === 'waking');
  if (!hasStale && !needsPhaseReconcile) {
    return initialSleep.kind === 'current' ? initialSleep.record : null;
  }
  return withNativeAdmission(
    m,
    s,
    async () => {
      const active = activeSessionFor(m, s);
      if (active === null) return null;
      logClearedStale(active, clearStaleSleepState(m, active));
      if (hasNativeRuntime(active)) {
        logClearedNativeJournals(active, clearStaleNativeJournals(m, active));
      }
      const inspected = inspectSleepRecord(m, active);
      if (inspected.kind !== 'current') return null;
      const current = inspected.record;
      if (current.phase === 'sleeping' || current.phase === 'awake') {
        return current;
      }
      const isNative = hasNativeRuntime(active);
      const staleMs = Date.now() - Date.parse(current.updatedAt);
      if (current.phase === 'requested') {
        const released = await processesReleasedAsync(current, options.signal);
        const tmuxAlive = await tmuxSessionAlive(m, active.name, options.signal);
        const tmuxGone = isNative ? tmuxAlive !== true : tmuxAlive === false;
        if (released && tmuxGone) {
          if (!isNative) {
            clearStatus(active.name);
            forgetAgentPane(m, active.name);
          }
          const settled: SleepRecord = {
            ...current,
            phase: 'sleeping',
            updatedAt: new Date().toISOString(),
          };
          await writeSleep(m, active, settled);
          return settled;
        }
        // TUI agents do not poll `ownerShouldSleep`: if the caller crashed before teardown and the
        // session stayed alive past STALE_PHASE_MS, roll back cleanly instead of wedging forever.
        if (
          !isNative &&
          (options.forceStaleRollback === true || staleMs > STALE_PHASE_MS)
        ) {
          const rolledBack: SleepRecord = {
            ...current,
            phase: 'awake',
            updatedAt: new Date().toISOString(),
          };
          await writeSleep(m, active, rolledBack);
          return rolledBack;
        }
        return current;
      }
      // phase === 'waking'
      const liveFresh = await sessionHasFreshLiveProcess(
        m,
        active,
        current,
        options.signal,
      );
      if (liveFresh) {
        const settled: SleepRecord = {
          ...current,
          phase: 'awake',
          updatedAt: new Date().toISOString(),
        };
        await writeSleep(m, active, settled);
        return settled;
      }
      if (
        !options.activeWake &&
        (options.forceStaleRollback === true || staleMs > STALE_PHASE_MS)
      ) {
        const tmuxAlive = await tmuxSessionAlive(m, active.name, options.signal);
        const tmuxGone = isNative ? tmuxAlive !== true : tmuxAlive === false;
        if (tmuxGone) {
          const rolledBack: SleepRecord = {
            ...current,
            phase: 'sleeping',
            updatedAt: new Date().toISOString(),
          };
          await writeSleep(m, active, rolledBack);
          return rolledBack;
        }
      }
      return current;
    },
    options.signal,
  );
}
