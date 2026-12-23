import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { z } from 'zod';
import { providerFor } from '../../agent/index.ts';
import { managedPeer } from '../../chat/identity.ts';
import { parseAndAuthorizeSessionOverlays } from '../../control/overlayAdmission.ts';
import { type RefusalCode, refusals } from '../../control/schema/refusals.ts';
import { controlTarget } from '../../control/target.ts';
import { delegationStopped } from '../../delegation/stopRecord.ts';
import { withNativeAdmission } from '../../runtime/admission.ts';
import { envOverlayFingerprint, writeEnvOverlay } from '../../runtime/envOverlay.ts';
import type { SessionEnvironment } from '../../runtime/envOverlaySchema.ts';
import { mcpOverlayFingerprint, writeMcpOverlay } from '../../runtime/mcpOverlay.ts';
import type { SessionMcpServers } from '../../runtime/mcpOverlaySchema.ts';
import { hasNativeRuntime } from '../../runtime/modes.ts';
import { capturePaneStyled } from '../../tmux/tmux.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../../types.ts';
import { stripAnsi } from '../../util/ansi.ts';
import { directSupervisorPath, isDirectSessionRunning } from '../directHost.ts';
import { usesDirectSessionHost } from '../hostKind.ts';
import { readLifecycleBlockForSession } from '../lifecycleBlocks.ts';
import { ensureRegistrationGeneration, findSession, loadSessions } from '../registry.ts';
import { startSession } from '../start.ts';
import { listSessionPanes } from './proof.ts';
import { clearStaleSleepStateIfActive, reconcileSleepRecord } from './reconcile.ts';
import { awaitRelease, sessionHasFreshLiveProcess, tmuxSessionAlive } from './release.ts';
import {
  SleepReceiptSchema,
  type SleepRecord,
  type WakeRequestSchema,
} from './schema.ts';
import { inspectSleepRecord, readSleep, sleepUnsettled, writeSleep } from './store.ts';
import {
  WAKE_READY_BUDGET_MS,
  type WakeBudgetOptions,
  type WakeProgress,
  wakeOuterSignal,
  withinWakeBudget,
} from './wakeBudget.ts';
import {
  appendWakeOperation,
  readWakeOperations,
  writeWakeOperations,
} from './wakeStore.ts';

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function refuse(code: RefusalCode, message: string): never {
  throw refusals.errors[code]({ message });
}

function assertWakeTarget(
  m: MachineConfig,
  input: { target: Parameters<typeof controlTarget>[1]; registrationGeneration: string },
): Session {
  const s = controlTarget(m, input.target);
  if (s.archived || s.registrationGeneration !== input.registrationGeneration) {
    refuse('IDENTITY_MISMATCH', 'Exact active registration required');
  }
  return s;
}

function receipt(
  s: Session,
  row: SleepRecord,
  state: 'sleeping' | 'awake',
  duplicate: boolean,
) {
  return SleepReceiptSchema.parse({
    target: row.target,
    registrationGeneration: row.registrationGeneration,
    operationId: row.operationId,
    state,
    release: 'processReleased',
    nativeId: s.nativeSession?.id ?? s.uuid,
    duplicate,
  });
}

async function rollbackWakingToSleeping(
  m: MachineConfig,
  s: Session,
  sleepOperationId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await withNativeAdmission(
      m,
      s,
      async () => {
        const current = readSleep(m, s);
        if (current?.operationId === sleepOperationId && current.phase === 'waking') {
          await writeSleep(m, s, {
            ...current,
            phase: 'sleeping',
            updatedAt: new Date().toISOString(),
          });
        }
      },
      signal,
    );
  } catch {
    /* preserve original wake error if rollback fails */
  }
}

/**
 * Whether the registration being woken now stands under another conversation.
 *
 * A record of sleep lives under the conversation it was made with. Once the session is up its owner
 * may follow it into the conversation it continues in, and the settled record goes with the old one.
 * The same registration under another uuid is therefore this wake finished, not another sleep.
 */
function conversationMoved(m: MachineConfig, s: Session): boolean {
  const now = findSession(loadSessions(m), s.name);
  return (
    now !== undefined &&
    now.uuid !== s.uuid &&
    now.registrationGeneration !== undefined &&
    now.registrationGeneration === s.registrationGeneration
  );
}

async function acknowledgeAwake(
  m: MachineConfig,
  s: Session,
  sleepOperationId: string,
  signal: AbortSignal,
): Promise<void> {
  await withNativeAdmission(
    m,
    s,
    async () => {
      const current = readSleep(m, s);
      if (current === null && conversationMoved(m, s)) return;
      if (current?.operationId !== sleepOperationId) {
        refuse('SLEEP_SUPERSEDED', 'Sleep changed before wake acknowledgement');
      }
      if (current.phase === 'waking') {
        await writeSleep(m, s, {
          ...current,
          phase: 'awake',
          updatedAt: new Date().toISOString(),
        });
        return;
      }
      if (current.phase !== 'awake') {
        refuse(
          'WAKE_FAILED',
          `Wake of '${s.name}' was rolled back to '${current.phase}' before acknowledgement`,
        );
      }
    },
    signal,
  );
}

/** Wake waits outside admission: native resume seeds selection under that same lock. */
async function wakeSleepingSessionWithinBudget(
  m: MachineConfig,
  s: Session,
  signal: AbortSignal,
  progress: WakeProgress,
  expectedSleepOperationId?: string,
  mcpServers?: SessionMcpServers,
  environment?: SessionEnvironment,
): Promise<boolean> {
  if (delegationStopped(m, s)) refuse('DELEGATION_REFUSED', 'Delegated work has ended');
  const row = readSleep(m, s);
  if (
    expectedSleepOperationId !== undefined &&
    row?.operationId !== expectedSleepOperationId
  ) {
    refuse('SLEEP_SUPERSEDED', 'The sleep addressed by this wake has been superseded');
  }
  if (row === null || row.phase === 'awake') return false;
  progress.stage = 'waiting for the previous process to exit';
  const released = await awaitRelease(row, signal, 10_000);
  if (!released) {
    refuse(
      'SLEEP_PENDING',
      'Owned executor has not confirmed release; retry the same operation',
    );
  }
  progress.stage = 'waiting for the session lock';
  const alreadyAwake = await withNativeAdmission(
    m,
    s,
    async () => {
      signal.throwIfAborted();
      if (delegationStopped(m, s))
        refuse('DELEGATION_REFUSED', 'Delegated work has ended');
      const current = readSleep(m, s);
      if (current?.operationId !== row.operationId) {
        refuse('SLEEP_SUPERSEDED', 'Sleep changed before executor start');
      }
      if (current === null || current.phase === 'awake') return true;
      if (mcpServers !== undefined) {
        await writeMcpOverlay(m, s, mcpServers);
      }
      if (environment !== undefined) {
        await writeEnvOverlay(m, s, environment);
      }
      await writeSleep(m, s, {
        ...current,
        phase: 'waking',
        updatedAt: new Date().toISOString(),
      });
      progress.stage = 'starting the session';
      await startSession(m, s.name, s.dir, signal);
      return false;
    },
    signal,
  );
  if (alreadyAwake) return false;
  const directTracked =
    usesDirectSessionHost(m, s) && existsSync(directSupervisorPath(m, s.name));
  let sawHost = directTracked;
  progress.stage = hasNativeRuntime(s)
    ? 'waiting for the native runtime to report ready'
    : 'waiting for the agent process to start';
  while (true) {
    signal.throwIfAborted();
    const block = readLifecycleBlockForSession(m, s);
    if (block !== null) {
      await rollbackWakingToSleeping(m, s, row.operationId, signal);
      refuse('SESSION_BLOCKED', block.error);
    }
    const liveSleep = readSleep(m, s);
    const moved = liveSleep === null && conversationMoved(m, s);
    if (!moved && liveSleep?.operationId !== row.operationId) {
      refuse('SLEEP_SUPERSEDED', 'Sleep changed before wake acknowledgement');
    }
    if (
      liveSleep !== null &&
      liveSleep.phase !== 'waking' &&
      liveSleep.phase !== 'awake'
    ) {
      refuse(
        'WAKE_FAILED',
        `Wake of '${s.name}' was rolled back to '${liveSleep.phase}' before becoming ready`,
      );
    }
    if (hasNativeRuntime(s)) {
      const freshLive = await sessionHasFreshLiveProcess(m, s, row, signal);
      if (freshLive) {
        progress.stage = 'recording wake acknowledgement';
        await acknowledgeAwake(m, s, row.operationId, signal);
        return true;
      }
      const hostAlive = directTracked
        ? await isDirectSessionRunning(m, s.name)
        : await tmuxSessionAlive(m, s.name, signal);
      if (hostAlive === true) {
        sawHost = true;
        progress.stage =
          'session host is running, waiting for the native runtime to report ready';
      } else if (hostAlive === false && sawHost) {
        await rollbackWakingToSleeping(m, s, row.operationId, signal);
        refuse('WAKE_FAILED', `Session '${s.name}' exited before becoming ready`);
      } else {
        progress.stage = 'waiting for the native runtime to report ready';
      }
      await sleepAbortable(100, signal);
      continue;
    }
    // TUI wake proof: fresh (panePid, startTime), live provider child, and painted UI or prompt.
    const panes = await listSessionPanes(m, s.name, signal);
    if (panes !== null && panes.length > 0) {
      sawHost = true;
      const freshLive = await sessionHasFreshLiveProcess(m, s, row, signal);
      if (freshLive) {
        progress.stage =
          'agent process is running, waiting for its interactive UI to render';
        const provider = providerFor(s);
        const styled = await capturePaneStyled(m, s.name, 40);
        const scan = provider.scanPane(stripAnsi(styled));
        if (
          scan.ready ||
          scan.atPrompt !== null ||
          (s.agent !== 'claude' && s.agent !== 'codex')
        ) {
          progress.stage = 'recording wake acknowledgement';
          await acknowledgeAwake(m, s, row.operationId, signal);
          return true;
        }
      } else {
        progress.stage = 'tmux session is up, waiting for the agent process to start';
      }
    } else if (sawHost) {
      await rollbackWakingToSleeping(m, s, row.operationId, signal);
      refuse('WAKE_FAILED', `Session '${s.name}' exited before becoming ready`);
    } else {
      progress.stage = 'waiting for the tmux session to start';
    }
    await sleepAbortable(150, signal);
  }
}

async function wakeSessionWithinBudget(
  m: MachineConfig,
  input: z.input<typeof WakeRequestSchema>,
  signal: AbortSignal,
  progress: WakeProgress,
  principal?: ChatPrincipal,
) {
  const s = assertWakeTarget(m, input);
  const { mcpServers, environment } = parseAndAuthorizeSessionOverlays(m, s, principal, {
    mcpServers: input.mcpServers,
    environment: input.environment,
  });
  const mcpOverlayDigest =
    mcpServers === undefined ? null : mcpOverlayFingerprint(mcpServers);
  const envOverlayDigest =
    environment === undefined ? null : envOverlayFingerprint(environment);
  const admitted = await withNativeAdmission(
    m,
    s,
    async () => {
      clearStaleSleepStateIfActive(m, s);
      const row = readSleep(m, s);
      if (row === null) refuse('NOT_SLEEPING', 'Session has no sleep receipt');
      const journal = readWakeOperations(m, s);
      const prior = journal.find((record) => record.operationId === input.operationId);
      if (prior !== undefined) {
        if ((prior.mcpOverlayDigest ?? null) !== mcpOverlayDigest) {
          refuse(
            'IDEMPOTENCY_CONFLICT',
            'Wake operationId was already used with a different MCP overlay',
          );
        }
        if ((prior.envOverlayDigest ?? null) !== envOverlayDigest) {
          refuse(
            'IDEMPOTENCY_CONFLICT',
            'Wake operationId was already used with a different environment overlay',
          );
        }
        if (prior.result !== null) return { row, result: prior.result };
        if (prior.sleepOperationId !== row.operationId) {
          refuse(
            'SLEEP_SUPERSEDED',
            'The sleep addressed by this wake has been superseded',
          );
        }
      } else {
        if (mcpServers !== undefined && row.phase === 'awake') {
          refuse(
            'NOT_SLEEPING',
            'Session is already awake; cannot rotate per-session MCP overlay via wake',
          );
        }
        if (environment !== undefined && row.phase === 'awake') {
          refuse(
            'NOT_SLEEPING',
            'Session is already awake; cannot rotate per-session environment overlay via wake',
          );
        }
        const nextJournal = appendWakeOperation(
          journal,
          {
            operationId: input.operationId,
            sleepOperationId: row.operationId,
            mcpOverlayDigest,
            envOverlayDigest,
            result: null,
          },
          row.operationId,
        );
        if (nextJournal === null)
          refuse('WAKE_CAPACITY', 'Wake receipt capacity reached');
        writeWakeOperations(m, s, nextJournal);
      }
      return { row, result: null };
    },
    signal,
  );
  if (admitted.result !== null) return { ...admitted.result, duplicate: true };
  await wakeSleepingSessionWithinBudget(
    m,
    s,
    signal,
    progress,
    admitted.row.operationId,
    mcpServers,
    environment,
  );
  progress.stage = 'recording wake receipt';
  return withNativeAdmission(
    m,
    s,
    async () => {
      const current = readSleep(m, s);
      const result = {
        ...receipt(s, admitted.row, 'awake', false),
        operationId: input.operationId,
      };
      // The journal of the conversation it slept with went with that conversation.
      if (current === null && conversationMoved(m, s)) return result;
      if (current?.operationId !== admitted.row.operationId) {
        refuse('SLEEP_SUPERSEDED', 'Wake sleep identity changed');
      }
      const journal = readWakeOperations(m, s);
      writeWakeOperations(
        m,
        s,
        journal.map((record) =>
          record.operationId === input.operationId ? { ...record, result } : record,
        ),
      );
      return result;
    },
    signal,
  );
}

export interface WakeSleepingOptions extends WakeBudgetOptions {
  readonly expectedSleepOperationId?: string | undefined;
}

export function wakeSleepingSession(
  m: MachineConfig,
  s: Session,
  signal: AbortSignal,
  options: WakeSleepingOptions = {},
) {
  return withinWakeBudget(m, s.name, signal, options, (bounded, progress) =>
    wakeSleepingSessionWithinBudget(
      m,
      s,
      bounded,
      progress,
      options.expectedSleepOperationId,
    ),
  );
}

export interface WakeSessionOptions extends WakeBudgetOptions {
  readonly principal?: ChatPrincipal | undefined;
}

export function wakeSession(
  m: MachineConfig,
  input: z.input<typeof WakeRequestSchema>,
  signal: AbortSignal,
  options: WakeSessionOptions = {},
) {
  return withinWakeBudget(m, input.target.session, signal, options, (bounded, progress) =>
    wakeSessionWithinBudget(m, input, bounded, progress, options.principal),
  );
}

export interface WakeByNameOptions {
  readonly signal?: AbortSignal | undefined;
  readonly readyBudgetMs?: number | undefined;
}

/** Convenience CLI/daemon wake by session name (idempotent if already awake; strict on corrupt journal). */
export async function wakeSessionByName(
  m: MachineConfig,
  name: string,
  options: WakeByNameOptions = {},
): Promise<{ readonly woke: boolean; readonly session: Session }> {
  const readyBudgetMs = options.readyBudgetMs ?? WAKE_READY_BUDGET_MS;
  const signal = options.signal ?? wakeOuterSignal(readyBudgetMs);
  const session = await ensureRegistrationGeneration(m, name);
  if (session === null) {
    throw refusals.errors.NOT_FOUND({ message: `Unknown session '${name}'` });
  }
  if (session.archived) {
    refuse('ARCHIVED', `Session '${name}' is archived`);
  }
  const registrationGeneration = session.registrationGeneration;
  if (registrationGeneration === undefined) {
    refuse('REGISTRATION_UNAVAILABLE', `Session '${name}' has no registrationGeneration`);
  }
  // Strict fail-fast on a corrupt sleep.json before any reconcile; a valid record from a prior
  // registration is cleared once by reconcileSleepRecord so the live session reports awake.
  const initialSleep = inspectSleepRecord(m, session);
  if (initialSleep.kind === 'corrupt') {
    throw initialSleep.error;
  }
  await reconcileSleepRecord(m, session, { signal });
  const current = readSleep(m, session);
  if (current === null || current.phase === 'awake') {
    return { woke: false, session };
  }
  await wakeSession(
    m,
    {
      target: managedPeer(m.rcPrefix, session),
      registrationGeneration,
      operationId: randomUUID(),
    },
    signal,
    { readyBudgetMs },
  );
  return { woke: true, session };
}

/**
 * Wake a session someone is about to attach to — the one sequence `stitchmux attach` and the TUI's
 * attach both run. Announces the wake before it starts, since it can take seconds; returns whether
 * a wake ran. An archived or awake session is left alone.
 */
export async function wakeBeforeAttach(
  m: MachineConfig,
  s: Session,
  announce: (line: string) => void,
): Promise<boolean> {
  if (s.archived || !sleepUnsettled(m, s)) return false;
  announce(`waking ${s.name}…\n`);
  await wakeSessionByName(m, s.name);
  return true;
}
