import { loadMachineConfig } from '../config/machine.ts';
import { forwardIfRemote } from '../fleet/forward.ts';
import { restartSession, stopSession } from '../session/lifecycle.ts';
import { clearLifecycleBlock } from '../session/lifecycleBlocks.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import { sleepUnsettled } from '../session/sleep/store.ts';
import { wakeSessionByName } from '../session/sleep/wake.ts';
import { WAKE_COMMAND_TIMEOUT_MS } from '../session/sleep/wakeBudget.ts';
import { startSession } from '../session/start.ts';
import { lingeringNotice } from '../tmux/tmux.ts';
import type { MachineConfig } from '../types.ts';
import { refusesSelf } from './guard.ts';
import {
  changeTurnDefaults,
  describeTurnDefaultsChange,
  type TurnDefaultsChange,
} from './restartModel.ts';

export async function cmdStart(address: string | undefined): Promise<number> {
  if (!address) {
    console.log(
      'usage: stitchmux start <name>   ·   <machine>:<name> for another fleet machine',
    );
    return 1;
  }
  const fwd = await forwardIfRemote(address, 'start', [], {
    timeoutMs: WAKE_COMMAND_TIMEOUT_MS,
  });
  if (fwd.done) return fwd.code;
  const { session: name, m } = fwd;
  const s = findSession(loadSessions(m), name);
  if (!s) {
    console.log(`unknown session: ${name}`);
    return 1;
  }
  clearLifecycleBlock(m, name);
  if (sleepUnsettled(m, s)) {
    await wakeSessionByName(m, name);
    return 0;
  }
  await startSession(m, name, s.dir);
  return 0;
}

export async function cmdStop(
  address: string | undefined,
  force = false,
): Promise<number> {
  if (!address) {
    console.log(
      'usage: stitchmux stop <name>   ·   <machine>:<name> for another fleet machine',
    );
    return 1;
  }
  const fwd = await forwardIfRemote(address, 'stop', force ? ['--force'] : []);
  if (fwd.done) return fwd.code;
  const { session: name, m } = fwd;
  if (refusesSelf('stop', name, force)) return 1;
  // The ADDRESS is checked before the state, and the two answers stay apart. Without this a typo
  // printed "not running" and exited zero — the most common mistake answered as success, which is
  // the same lie `restart` was taught to stop telling and `stop` went on telling beside it. A
  // session that exists and is already down is still zero: that is the state, and it is honest.
  if (!findSession(loadSessions(m), name)) {
    console.error(`unknown session: ${name}`);
    return 1;
  }
  const { stopped, lingering } = await stopSession(m, name);
  console.log(stopped ? `stopped ${name}` : `${name} not running`);
  // Said, not thrown: the session IS down, and a process group that outlived it is a fact an
  // operator can act on rather than a failure of the command that reports it.
  if (lingering !== null) console.log(lingeringNotice(lingering, name));
  return 0;
}

/** The machine and the restart itself, replaced in tests so the command runs end to end without
 * the operator's config or a detached restart worker. */
export interface RestartCommandDeps {
  readonly m?: MachineConfig;
  readonly restartSession?: typeof restartSession;
}

export async function cmdRestart(
  target: string,
  change: TurnDefaultsChange = {},
  deps: RestartCommandDeps = {},
): Promise<number> {
  const forwarded = [
    ...(change.model === undefined ? [] : ['--model', change.model]),
    ...(change.effort === undefined ? [] : ['--effort', change.effort]),
  ];
  const fwd = await forwardIfRemote(target, 'restart', forwarded, {
    timeoutMs: 120_000,
    ...(deps.m === undefined ? {} : { m: deps.m }),
  });
  if (fwd.done) return fwd.code;
  const { session: name, m } = fwd;
  // Verify the session EXISTS before killing anything. Without this a typo killed nothing, spawned a
  // detached worker that failed silently into /dev/null, and still returned 0 — "restarted!" while
  // nothing happened. Over ssh that lie becomes an initiator waiting forever for a task that was
  // never started; it is the same silent-miss class fleet addressing exists to remove.
  const session = findSession(loadSessions(m), name);
  if (!session) {
    console.error(`unknown session: ${name}`);
    return 1;
  }
  // The new defaults are written before the restart, so the owner it starts opens with them; a
  // refused change restarts nothing.
  if (change.model !== undefined || change.effort !== undefined) {
    try {
      const { before, after } = await changeTurnDefaults(
        m,
        session,
        change,
        AbortSignal.timeout(120_000),
      );
      console.log(`${name}: ${describeTurnDefaultsChange(before, after)}`);
    } catch (error) {
      console.error(
        `cannot change ${name}: ${error instanceof Error ? error.message : error}`,
      );
      return 1;
    }
  }
  try {
    await (deps.restartSession ?? restartSession)(m, session);
  } catch (error) {
    console.error(`cannot restart ${name}: ${String(error)}`);
    return 1;
  }
  console.log(`restarting ${name}`);
  return 0;
}

export async function cmdRestartWorker(name: string | undefined): Promise<number> {
  if (!name) return 1;
  await Bun.sleep(1000); // let the kill settle before relaunch (race-safe)
  const m = loadMachineConfig();
  const s = findSession(loadSessions(m), name);
  if (!s) return 1;
  clearLifecycleBlock(m, name);
  if (sleepUnsettled(m, s)) {
    await wakeSessionByName(m, name);
    return 0;
  }
  await startSession(m, name, s.dir);
  return 0;
}
