import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { wakeSleepingSession } from '../session/sleep/wake.ts';
import { WAKE_READY_BUDGET_MS, wakeOuterSignal } from '../session/sleep/wakeBudget.ts';
import { writeChatHold } from '../session/status.ts';
import type { ChatMessage, MachineConfig, Session } from '../types.ts';
import { log } from '../util/log.ts';
import { isHeadlessHumanMessage } from './headlessHuman.ts';

const WAKE_BACKOFF_BASE_MS = 5_000;
const WAKE_BACKOFF_MAX_MS = 60_000;

const inFlightWakes = new Map<string, Promise<void>>();
const wakeBackoff = new Map<
  string,
  { attempts: number; nextAt: number; lastError: string }
>();

const wakeKey = (m: MachineConfig, s: Pick<Session, 'name' | 'uuid'>) =>
  `${m.stateDir}\u0000${s.name}:${s.uuid}`;

/** Clear backoff state once a session is observed running again. */
export function clearWakeBackoff(
  m: MachineConfig,
  s: Pick<Session, 'name' | 'uuid'>,
): void {
  wakeBackoff.delete(wakeKey(m, s));
}

/** Clear in-memory single-flight/backoff wake state (tests only). */
export function resetWakeCoordinator(): void {
  inFlightWakes.clear();
  wakeBackoff.clear();
}

/** Pure decision: should `deliverPending` trigger wake-on-demand for a non-running session? */
export function selectSleepingWakeMessage(input: {
  readonly session: Session;
  readonly chatEnabled: boolean;
  readonly supportsManagedInput: boolean;
  readonly delegationEnded: boolean;
  readonly blocked: boolean;
  readonly sleepPhase: 'requested' | 'sleeping' | 'waking' | 'awake' | null;
  readonly rateLimited: boolean;
  readonly duePick: { readonly msg: ChatMessage } | null;
}):
  | { readonly action: 'wake'; readonly msg: ChatMessage }
  | { readonly action: 'hold-rate-limit'; readonly msg: ChatMessage }
  | { readonly action: 'skip' } {
  if (
    input.session.archived ||
    !runtimeCapabilities(input.session).sleep ||
    !input.supportsManagedInput ||
    input.delegationEnded ||
    input.blocked ||
    input.sleepPhase === null ||
    input.sleepPhase === 'awake' ||
    input.duePick === null ||
    (!input.chatEnabled && !isHeadlessHumanMessage(input.session, input.duePick.msg))
  ) {
    return { action: 'skip' };
  }
  if (input.rateLimited) return { action: 'hold-rate-limit', msg: input.duePick.msg };
  return { action: 'wake', msg: input.duePick.msg };
}

export async function triggerSleepingWake(
  m: MachineConfig,
  s: Session,
  msgId: string,
  now: number,
  signal?: AbortSignal,
): Promise<void> {
  const key = wakeKey(m, s);
  if (inFlightWakes.has(key)) return;
  const backoff = wakeBackoff.get(key);
  if (backoff !== undefined && now < backoff.nextAt) {
    const retrySec = Math.max(1, Math.ceil((backoff.nextAt - now) / 1000));
    await writeChatHold(
      s.name,
      msgId,
      `wake failed (retry in ${retrySec}s): ${backoff.lastError}`,
      'other',
    );
    return;
  }
  await writeChatHold(s.name, msgId, 'waking sleeping session…', 'sleeping');
  if (signal?.aborted) return;
  const wakeSignal = signal ?? wakeOuterSignal(WAKE_READY_BUDGET_MS);
  const task = wakeSleepingSession(m, s, wakeSignal, {
    readyBudgetMs: WAKE_READY_BUDGET_MS,
  })
    .then(() => {
      wakeBackoff.delete(key);
      log.info({ msg: 'wake-on-demand: session awake for pending chat', name: s.name });
    })
    .catch(async (error: unknown) => {
      // Shutdown abort is not a wake failure: do not taint backoff or chatHold on disk.
      if (signal?.aborted) return;
      const attempts = (wakeBackoff.get(key)?.attempts ?? 0) + 1;
      const delay = Math.min(
        WAKE_BACKOFF_BASE_MS * 2 ** (attempts - 1),
        WAKE_BACKOFF_MAX_MS,
      );
      const reason = error instanceof Error ? error.message : String(error);
      wakeBackoff.set(key, { attempts, nextAt: Date.now() + delay, lastError: reason });
      await writeChatHold(
        s.name,
        msgId,
        `wake failed (retry in ${Math.round(delay / 1000)}s): ${reason}`,
        'other',
      );
      log.warn({
        msg: 'wake-on-demand: failed to wake sleeping session',
        name: s.name,
        err: reason,
      });
    })
    .finally(() => {
      inFlightWakes.delete(key);
    });
  inFlightWakes.set(key, task);
}
