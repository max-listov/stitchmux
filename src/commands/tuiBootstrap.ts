import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  forkRolloutIdsForMarker,
  rolloutIdsForMarker,
} from '../agent/codex/correlation.ts';
import {
  buildAdoptArgv,
  buildForkArgv,
  CODEX_LAUNCH_MARKER_ENV,
} from '../agent/codex/launch.ts';
import { codexProfile } from '../agent/codex/profileRoot.ts';
import { getProvider } from '../agent/index.ts';
import { grantIdentity } from '../agent/launch/identityEnv.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { readNativeForkIntent } from '../context/fork.ts';
import { processEnv } from '../env.ts';
import { codexLockHeldByDescendant } from '../external/codexLocks.ts';
import { isDescendantProcess, processSnapshot } from '../external/processes.ts';
import { writeLifecycleBlock } from '../session/lifecycleBlocks.ts';
import {
  loadPendingSessions,
  markPendingBlocked,
  promotePendingSession,
  removePendingSession,
} from '../session/pending.ts';
import {
  clearUnownedChatCredential,
  loadSessions,
  removeSessionIfGeneration,
} from '../session/registry.ts';
import { SessionSchema } from '../session/schema.ts';
import { currentBundleStamp } from '../session/supervisorCode.ts';
import { buildTuiPlanScript } from '../session/tuiWrapper.ts';
import type { MachineConfig } from '../types.ts';
import { promptInvocation } from '../util/env.ts';
import { setStderrLogging } from '../util/log.ts';
import { exhaustedBudgetReason } from './bootstrap.ts';
import { isSupervisorPidAlive, writeTuiPlanFile } from './tuiSupervisor.ts';

const CORRELATE_POLL_MS = 50;

function findProcessStartTime(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const rows = processSnapshot();
  if (rows === null) return null;
  return rows.find((row) => row.pid === pid)?.startTime ?? null;
}

function isSameSupervisorAlive(pid: number, expectedStart: string | null): boolean {
  if (!isSupervisorPidAlive(pid)) return false;
  if (expectedStart === null) return true;
  return findProcessStartTime(pid) === expectedStart;
}

async function blockBootstrap(
  m: MachineConfig,
  generation: string,
  error: string,
): Promise<number> {
  const pending = loadPendingSessions(m).find((item) => item.generation === generation);
  if (pending) {
    await markPendingBlocked(m, generation, error);
    await writeLifecycleBlock(m, {
      name: pending.session.name,
      agent: pending.session.agent,
      generation: pending.generation,
      error,
      at: new Date().toISOString(),
    });
    const provisional = SessionSchema.parse({
      ...pending.session,
      uuid: pending.generation,
      registrationGeneration: generation,
    });
    const fork =
      pending.operation.kind === 'fork' ? readNativeForkIntent(m, provisional) : null;
    if (fork === null || fork.state === 'reserved') {
      await removeSessionIfGeneration(m, pending.session.name, generation);
      await removePendingSession(m, generation);
      await clearUnownedChatCredential(m, pending.session.name);
    }
  } else {
    const ready = loadSessions(m).find(
      (session) => session.registrationGeneration === generation,
    );
    if (ready !== undefined) {
      await writeLifecycleBlock(m, {
        name: ready.name,
        agent: ready.agent,
        uuid: ready.uuid,
        generation,
        error,
        at: new Date().toISOString(),
      });
    }
  }
  console.error(`stitchmux: ${error}`);
  return 1;
}

/** Terminate every descendant of the verified bootstrap supervisor (excluding self) with SIGTERM -> SIGKILL. */
async function killSupervisorSubtree(
  supervisorPid: number,
  supervisorStart: string | null,
): Promise<void> {
  if (!isSameSupervisorAlive(supervisorPid, supervisorStart)) return;
  const collectTargets = (): number[] => {
    if (!isSameSupervisorAlive(supervisorPid, supervisorStart)) return [];
    const rows = processSnapshot();
    if (rows === null) return [];
    return rows
      .filter(
        (row) =>
          row.pid !== process.pid &&
          !isDescendantProcess(rows, row.pid, process.pid) &&
          isDescendantProcess(rows, row.pid, supervisorPid),
      )
      .map((row) => row.pid);
  };
  let targets = collectTargets();
  if (targets.length === 0) {
    await Bun.sleep(150);
    targets = collectTargets();
  }
  if (targets.length === 0) return;
  for (const pid of targets) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* exited */
    }
  }
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (collectTargets().length === 0) return;
    await Bun.sleep(50);
  }
  for (const pid of collectTargets()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* exited */
    }
  }
}

/** One-shot prepare for a fresh interactive Codex bootstrap under `tui-supervisor.sh`. */
export async function cmdTuiBootstrapPrepare(args: string[]): Promise<number> {
  const [rawGeneration, planPath, loadedStampRaw] = args;
  if (!rawGeneration || !planPath) return 1;
  setStderrLogging(false);

  const generation = z.uuid().parse(rawGeneration);
  const m = loadMachineConfig();
  const pending = loadPendingSessions(m).find((item) => item.generation === generation);
  if (pending?.status !== 'pending') return 1;
  if (pending.session.agent !== 'codex') {
    return blockBootstrap(m, generation, 'Interactive bootstrap requires Codex');
  }

  const provider = getProvider('codex');
  const provisional = SessionSchema.parse({
    ...pending.session,
    uuid: pending.generation,
    registrationGeneration: generation,
  });
  let env: Record<string, string>;
  try {
    env = provider.launchEnv(m, provisional);
  } catch (error) {
    return blockBootstrap(m, generation, `Codex bootstrap env failed: ${String(error)}`);
  }
  env[CODEX_LAUNCH_MARKER_ENV] = pending.marker;
  grantIdentity(env, m, provisional);

  const operation = pending.operation;
  const argv =
    operation.kind === 'create'
      ? provider.buildArgv(provisional, m, promptInvocation(), false)
      : operation.kind === 'adopt'
        ? buildAdoptArgv(provisional, m, operation.sourceThreadId)
        : buildForkArgv(
            provisional,
            m,
            operation.sourceThreadId,
            promptInvocation(),
            pending.marker,
          );

  const installed = currentBundleStamp();
  const loadedStamp =
    loadedStampRaw && loadedStampRaw !== '' ? loadedStampRaw : installed;
  writeTuiPlanFile(
    planPath,
    buildTuiPlanScript({
      cwd: provisional.dir,
      env,
      inheritedEnv: processEnv,
      argv,
      loadedStamp,
      needsSettle: false,
      agent: 'codex',
    }),
  );
  return 0;
}

/**
 * One-shot correlation + CAS promotion helper for a fresh interactive Codex launched by
 * `tui-supervisor.sh --bootstrap`. Exits 0 immediately after promotion so zero resident Bun remains.
 */
export async function cmdTuiBootstrapCorrelate(args: string[]): Promise<number> {
  const [rawGeneration, supervisorPidRaw, markerPath] = args;
  if (!rawGeneration || !markerPath) return 1;
  setStderrLogging(false);

  const generation = z.uuid().parse(rawGeneration);
  const supervisorPid = Number.parseInt(supervisorPidRaw ?? '0', 10);
  const supervisorStart = findProcessStartTime(supervisorPid);
  const m = loadMachineConfig();
  const pending = loadPendingSessions(m).find((item) => item.generation === generation);
  if (pending?.status !== 'pending') return 1;

  const provisional = SessionSchema.parse({
    ...pending.session,
    uuid: pending.generation,
    registrationGeneration: generation,
  });
  const operation = pending.operation;
  const profile = codexProfile(provisional, m);
  const deadline = Date.now() + m.codexCorrelationTimeoutMs;

  const readExitedCode = (): number | null => {
    if (!existsSync(markerPath)) return null;
    try {
      const text = readFileSync(markerPath, 'utf8').trim();
      if (text === '') return null;
      const code = Number.parseInt(text, 10);
      return Number.isInteger(code) ? code : 1;
    } catch {
      return null;
    }
  };

  let readyUuid: string | null = null;
  while (Date.now() < deadline) {
    if (supervisorPid > 1 && !isSameSupervisorAlive(supervisorPid, supervisorStart)) {
      return blockBootstrap(
        m,
        generation,
        'Codex bootstrap supervisor exited before correlation',
      );
    }
    if (operation.kind === 'adopt') {
      if (
        supervisorPid > 1 &&
        codexLockHeldByDescendant(
          m,
          operation.sourceThreadId,
          supervisorPid,
          profile.codexHome,
        )
      ) {
        readyUuid = operation.sourceThreadId;
        break;
      }
      const exitCode = readExitedCode();
      if (exitCode !== null) {
        return blockBootstrap(
          m,
          generation,
          'Codex resume admission was rejected by the active writer or child exited',
        );
      }
      await Bun.sleep(CORRELATE_POLL_MS);
      continue;
    }

    const ids =
      operation.kind === 'fork'
        ? forkRolloutIdsForMarker(
            m,
            pending.marker,
            operation.sourceThreadId,
            profile.sessionsDir,
          )
        : rolloutIdsForMarker(m, pending.marker, profile.sessionsDir);
    if (ids.length > 1) {
      await killSupervisorSubtree(supervisorPid, supervisorStart);
      return blockBootstrap(
        m,
        generation,
        `Codex ${operation.kind} marker matched ${ids.length} rollouts; refusing ambiguous promotion`,
      );
    }
    if (ids.length === 1) {
      readyUuid = ids[0] ?? null;
      break;
    }
    const exitCode = readExitedCode();
    if (exitCode !== null) {
      return blockBootstrap(
        m,
        generation,
        `Codex ${operation.kind} child exited before writing session_meta`,
      );
    }
    await Bun.sleep(CORRELATE_POLL_MS);
  }

  if (!readyUuid) {
    const exitCode = readExitedCode();
    const reason = exhaustedBudgetReason(operation.kind, exitCode);
    await killSupervisorSubtree(supervisorPid, supervisorStart);
    return blockBootstrap(m, generation, reason);
  }

  try {
    await promotePendingSession(m, generation, readyUuid);
  } catch (error) {
    await killSupervisorSubtree(supervisorPid, supervisorStart);
    return blockBootstrap(
      m,
      generation,
      `Codex promotion lost its CAS: ${String(error)}`,
    );
  }
  return 0;
}
