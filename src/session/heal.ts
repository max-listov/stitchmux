import { forkedUuid } from '../agent/index.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { delegationStopped } from '../delegation/stopRecord.ts';
import { withNativeAdmission } from '../runtime/admission.ts';
import type { MachineConfig, Session } from '../types.ts';
import { log } from '../util/log.ts';
import { VERSION } from '../util/version.ts';
import { observeSessionHostLiveness, stopSessionHost } from './host.ts';
import {
  clearBlockOfOlderVersion,
  readLifecycleBlockForSession,
} from './lifecycleBlocks.ts';
import {
  backfillRegistrationGenerations,
  findSession,
  loadSessions,
  updateSessionUuid,
} from './registry.ts';
import { reconcileSleepRecord } from './sleep/reconcile.ts';
import { sleepBlocksStart, sleepUnsettled } from './sleep/store.ts';
import { startSession } from './start.ts';

type EnsureDeps = {
  sessions: () => Session[];
  /** Sessions whose agent runs, and sessions that exist while their agent's pane is gone. */
  observe: () => Promise<{
    live: Set<string>;
    agentGone: Set<string>;
    uncertain?: Set<string>;
  }>;
  /** Optional predicate for intentionally sleeping sessions skipped before followFork/retire/start. */
  shouldSkip?: (s: Session) => boolean;
  /** Take down a session whose agent is gone, so it can be started again. */
  retire: (name: string) => Promise<void>;
  // Follow-the-fork: if the agent moved the conversation to a new uuid, re-pin the
  // registry and return the updated session; unchanged otherwise. Runs BEFORE the
  // start decision so a heal/reboot resumes the conversation where it lives NOW.
  followFork: (s: Session) => Promise<Session>;
  start: (name: string, dir: string) => Promise<void>;
  /** Aborted by a daemon that stops: the one after it starts the sessions that are left. */
  signal?: AbortSignal;
};

/** Pure heal logic over injected deps — re-reads sessions each call, follows forks,
 *  starts only down + non-archived sessions. Dependency-injected so it's unit-testable
 *  without tmux or a real registry. */
export async function ensureOnce(deps: EnsureDeps): Promise<void> {
  const { live, agentGone, uncertain } = await deps.observe();
  for (const s of deps.sessions()) {
    if (s.archived || deps.shouldSkip?.(s) === true) continue;
    if (deps.signal?.aborted) return;
    const cur = await deps.followFork(s);
    // A session tmux reported in a form we could not read is neither up nor down: acting on it —
    // taking it down, or starting it again every second — would act on a guess.
    if (live.has(cur.name) || uncertain?.has(cur.name)) continue;
    // A session kept alive by another window after its agent died is down, not up: it is taken down
    // whole — its other windows live and die with it — and started like any other down session.
    if (agentGone.has(cur.name)) await deps.retire(cur.name);
    await deps.start(cur.name, cur.dir);
  }
}

/**
 * The heal's start of one down session: not when it is stopped on purpose, and not when a block of THIS
 * version or a newer one stands. A block written by an older version is not final for this one — it is removed once and
 * the session is started under the code that is installed now; if that code refuses too, its own block
 * (with its own version) stays.
 */
export async function startHealed(
  m: MachineConfig,
  name: string,
  dir: string,
  start: (name: string, dir: string) => Promise<void> = (n, d) => startSession(m, n, d),
): Promise<void> {
  const session = findSession(loadSessions(m), name);
  if (!session || delegationStopped(m, session) || sleepBlocksStart(m, session)) return;
  const block = readLifecycleBlockForSession(m, session);
  if (block !== null) {
    // A lock that cannot be taken must not end the pass for the sessions after this one.
    const cleared = await clearBlockOfOlderVersion(m, name).catch((error: unknown) => {
      log.warn({ msg: 'heal: could not look at a block', name, err: String(error) });
      return false;
    });
    if (!cleared) return;
    log.info({
      msg: 'heal: block written by an older stitchmux version — trying again under this one',
      name,
      blockVersion: block.version ?? 'unknown',
      version: VERSION,
      error: block.error.slice(0, 300),
    });
  }
  log.info({ msg: 'heal: session down — restarting', name });
  await start(name, dir);
}

/**
 * Point the registry at the conversation the session lives in now.
 *
 * Not while the session is being woken: its sleep record is kept under the conversation it slept
 * with, and moving the registration then takes the record away from the wake that is waiting on it.
 * The next pass follows the same move once the session is up.
 */
export async function followConversation(m: MachineConfig, s: Session): Promise<Session> {
  const next = forkedUuid(s, m, loadSessions(m));
  if (next === null) return s;
  return withNativeAdmission(m, s, async () => {
    const fresh = findSession(loadSessions(m), s.name) ?? s;
    if (fresh.archived || fresh.uuid !== s.uuid || sleepUnsettled(m, fresh)) return fresh;
    log.info({
      msg: 'follow fork: conversation moved — re-pinning',
      name: fresh.name,
      from: fresh.uuid,
      to: next,
    });
    await updateSessionUuid(m, fresh.name, next);
    return { ...fresh, uuid: next };
  });
}

/** One heal pass over this machine's sessions: start what is down, follow forks, and take down a
 *  session kept alive by another window after its agent died. The daemon runs it every `ensureInterval` (30 s by default). */
export async function healOnce(signal?: AbortSignal): Promise<void> {
  const m = loadMachineConfig(); // fresh
  await backfillRegistrationGenerations(m).catch((error: unknown) => {
    log.warn({
      msg: 'heal: could not backfill registration generations',
      err: String(error),
    });
  });
  for (const s of loadSessions(m)) {
    if (s.archived) continue;
    await reconcileSleepRecord(m, s).catch((error: unknown) => {
      log.warn({
        msg: 'heal: could not reconcile sleep record',
        name: s.name,
        err: String(error),
      });
    });
  }
  await ensureOnce({
    sessions: () => loadSessions(m), // fresh — no module-level cache
    observe: () => observeSessionHostLiveness(m), // direct supervisors + one tmux fork per tick
    shouldSkip: (s) => sleepBlocksStart(m, s),
    retire: async (name) => {
      log.warn({
        msg: 'heal: agent pane gone while the session lived on — taking it down',
        name,
      });
      await stopSessionHost(m, name);
    },
    followFork: (s) => followConversation(m, s),
    start: (name, dir) => startHealed(m, name, dir),
    ...(signal && { signal }),
  });
}
