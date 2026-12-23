import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomicSync } from 'stitchkit/files';
import { codexHistoryPresent } from '../agent/codex/resume.ts';
import { providerFor } from '../agent/index.ts';
import { grantIdentity } from '../agent/launch/identityEnv.ts';
import { computeStamp } from '../agent/launch/launchStamp.ts';
import { droppedDeadAgentKeys, withoutDeadAgentEnv } from '../agent/launch/sshEnv.ts';
import { AgentKindSchema } from '../chat/identitySchema.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { delegationStopped } from '../delegation/stopRecord.ts';
import { processEnv } from '../env.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { privateRuntimeDirectory } from '../runtime/store.ts';
import { missingConversation } from '../session/conversationGuard.ts';
import {
  readLifecycleBlockForSession,
  sessionBlock,
  writeLifecycleBlock,
} from '../session/lifecycleBlocks.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import { sleepBlocksStart } from '../session/sleep/store.ts';
import { writeLaunchStamp } from '../session/status.ts';
import { currentBundleStamp, installedCodeDiffers } from '../session/supervisorCode.ts';
import { buildTuiPlanScript, sweepStaleTuiPlans } from '../session/tuiWrapper.ts';
import { workingDirectoryIssue } from '../session/workingDirectory.ts';
import { capturePane } from '../tmux/tmux.ts';

import { promptInvocation } from '../util/env.ts';
import { log, setStderrLogging } from '../util/log.ts';
import { VERSION } from '../util/version.ts';
import {
  FAST_FAIL_MS,
  FAST_FAILS_BEFORE_FORK,
  MAX_BACKOFF_MS,
  MIN_BACKOFF_MS,
  refuse,
  settlePrompts,
} from './run.ts';

/** Exit code returned by `_tui-prepare` to tell the POSIX wrapper to exit 0 cleanly. */
const CLEAN_EXIT_CODE = 10;
const SETTLE_WATCHDOG_MS = 100;

export function isSupervisorPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function writeTuiPlanFile(planPath: string, content: string): void {
  const dir = dirname(planPath);
  privateRuntimeDirectory(dir);
  sweepStaleTuiPlans(dir);
  writeFileAtomicSync(planPath, content, { mode: 0o600 });
}

function logHandOver(name: string): void {
  log.info({
    msg: 'supervisor: stitchmux was updated since this pane started — handing the session to heal',
    name,
    installedVersion: VERSION,
  });
}

/**
 * One-shot preflight + launch plan generator for `tui-supervisor.sh`.
 * Runs every safety check from `superviseReady` and writes a `0600` shell plan file, then exits.
 */
export async function cmdTuiPrepare(args: string[]): Promise<number> {
  const [name, planPath, forkNextFlag, loadedStampRaw, firstIterFlag, expectedAgentRaw] =
    args;
  if (!name || !planPath) return 1;
  setStderrLogging(false);

  const m = loadMachineConfig();
  const s = findSession(loadSessions(m), name);
  if (!s) return 1;
  if (firstIterFlag === '1' && readLifecycleBlockForSession(m, s)) return 1;

  const installed = currentBundleStamp();
  const loadedStamp =
    loadedStampRaw && loadedStampRaw !== '' ? loadedStampRaw : installed;
  if (installedCodeDiffers(loadedStamp, installed)) {
    logHandOver(name);
    return CLEAN_EXIT_CODE;
  }
  if (delegationStopped(m, s) || sleepBlocksStart(m, s)) return CLEAN_EXIT_CODE;
  if (hasNativeRuntime(s)) return CLEAN_EXIT_CODE;
  if (expectedAgentRaw && expectedAgentRaw !== '' && s.agent !== expectedAgentRaw) {
    await writeLifecycleBlock(
      m,
      sessionBlock(
        s,
        `provider changed from ${expectedAgentRaw} to ${s.agent} while supervisor was alive`,
        AgentKindSchema.safeParse(expectedAgentRaw).data,
      ),
    );
    return 1;
  }

  const provider = providerFor(s);
  const directoryIssue = workingDirectoryIssue(s.name, s.dir);
  if (directoryIssue !== null) return refuse(m, s, directoryIssue);

  let env: Record<string, string>;
  try {
    env = provider.launchEnv(m, s);
  } catch (error) {
    return refuse(m, s, String(error));
  }
  const hf = provider.historyFile(s, m);
  const present =
    provider.id === 'codex' ? codexHistoryPresent(s, m) : hf !== null && existsSync(hf);
  if (provider.id === 'codex' && !present) {
    return refuse(m, s, `ready Codex session ${name} is missing rollout ${s.uuid}`);
  }
  const refusal = missingConversation(m, s, provider, present, hf);
  if (refusal !== null) return refuse(m, s, refusal);

  const dropped = droppedDeadAgentKeys(env);
  if (dropped.length > 0) {
    env = withoutDeadAgentEnv(env);
    log.info({
      msg: 'dropped a dead agent socket from the session launch',
      name,
      dropped,
    });
  }
  grantIdentity(env, m, s);

  const argv = provider.buildArgv(s, m, promptInvocation(), present);
  if (forkNextFlag === '1' && provider.id === 'claude') {
    argv.push('--fork-session');
  }

  const beforeSpawn = findSession(loadSessions(m), name);
  if (
    !beforeSpawn ||
    delegationStopped(m, beforeSpawn) ||
    sleepBlocksStart(m, beforeSpawn)
  ) {
    return CLEAN_EXIT_CODE;
  }

  writeLaunchStamp(name, computeStamp(s, m, promptInvocation()));
  writeTuiPlanFile(
    planPath,
    buildTuiPlanScript({
      cwd: s.dir,
      env,
      inheritedEnv: processEnv,
      argv,
      loadedStamp,
      needsSettle: provider.settleMenu !== undefined,
      agent: s.agent,
    }),
  );
  return 0;
}

/**
 * One-shot post-exit classifier for `tui-supervisor.sh`.
 * Prints `exit <code>` or `retry <backoffSec> <fastFails> <forkNext>` to stdout and exits 0.
 */
export async function cmdTuiAfterExit(args: string[]): Promise<number> {
  const [name, elapsedSecRaw, exitCodeRaw, fastFailsRaw, backoffSecRaw, loadedStampRaw] =
    args;
  if (!name) return 1;
  setStderrLogging(false);

  const m = loadMachineConfig();
  const afterExit = findSession(loadSessions(m), name);
  if (
    !afterExit ||
    delegationStopped(m, afterExit) ||
    sleepBlocksStart(m, afterExit) ||
    hasNativeRuntime(afterExit)
  ) {
    process.stdout.write('exit 0\n');
    return 0;
  }

  const installed = currentBundleStamp();
  const loadedStamp = loadedStampRaw && loadedStampRaw !== '' ? loadedStampRaw : null;
  if (installedCodeDiffers(loadedStamp, installed)) {
    logHandOver(name);
    process.stdout.write('exit 0\n');
    return 0;
  }

  const directoryIssue = workingDirectoryIssue(afterExit.name, afterExit.dir);
  if (directoryIssue !== null) {
    await refuse(m, afterExit, directoryIssue);
    process.stdout.write('exit 1\n');
    return 0;
  }

  const provider = providerFor(afterExit);
  const elapsedMs = Math.max(0, Number.parseInt(elapsedSecRaw ?? '0', 10) || 0) * 1000;
  const exitCode = Number.parseInt(exitCodeRaw ?? '1', 10);
  const crashed = exitCode === 126 || exitCode === 127;
  let fastFails = Math.max(0, Number.parseInt(fastFailsRaw ?? '0', 10) || 0);
  let backoffMs = Math.max(
    MIN_BACKOFF_MS,
    (Number.parseInt(backoffSecRaw ?? '2', 10) || 2) * 1000,
  );
  let forkNext = 0;

  if (crashed || elapsedMs < FAST_FAIL_MS) {
    fastFails += 1;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    log.warn({
      msg: 'agent exited fast',
      name,
      agent: provider.id,
      elapsedMs,
      fastFails,
      backoffMs,
    });
    if (provider.id === 'codex') {
      let writerConflict = false;
      try {
        writerConflict = (await capturePane(m, name, 30)).includes(
          'already has an active writer',
        );
      } catch {
        writerConflict = false;
      }
      const error = writerConflict
        ? `Codex thread ${afterExit.uuid} already has an active writer; lifecycle blocked`
        : `Codex resume exited before admission for ${name}; lifecycle blocked to prevent a retry storm or second writer`;
      await refuse(m, afterExit, error);
      process.stdout.write('exit 1\n');
      return 0;
    }
    if (fastFails >= FAST_FAILS_BEFORE_FORK) {
      forkNext = 1;
      fastFails = 0;
      log.warn({ msg: 'attempting recovery relaunch', name, agent: provider.id });
    }
  } else {
    backoffMs = MIN_BACKOFF_MS;
    fastFails = 0;
  }

  process.stdout.write(
    `retry ${Math.max(1, Math.round(backoffMs / 1000))} ${fastFails} ${forkNext}\n`,
  );
  return 0;
}

/**
 * Short-lived startup menu watcher spawned by `tui-supervisor.sh` when `provider.settleMenu` is set.
 * Self-terminates immediately when its per-launch sentinel disappears, supervisor exits, bound
 * pane id disappears, or the 45s watch deadline expires.
 */
export async function cmdTuiSettle(args: string[]): Promise<number> {
  const [name, supervisorPidRaw, paneIdRaw, sentinelPath] = args;
  if (!name) return 1;
  setStderrLogging(false);

  const m = loadMachineConfig();
  const s = findSession(loadSessions(m), name);
  if (!s) return 0;
  const provider = providerFor(s);
  if (!provider.settleMenu) return 0;

  const supervisorPid = Number.parseInt(supervisorPidRaw ?? '0', 10);
  const expectedPaneId = paneIdRaw?.startsWith('%') ? paneIdRaw : undefined;
  const gone = new AbortController();
  const stop = () => gone.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.once('SIGHUP', stop);

  if (sentinelPath && !existsSync(sentinelPath)) return 0;
  const watchdog = setInterval(() => {
    if (
      (sentinelPath && !existsSync(sentinelPath)) ||
      (supervisorPid > 1 && !isSupervisorPidAlive(supervisorPid))
    ) {
      gone.abort();
    }
  }, SETTLE_WATCHDOG_MS);
  try {
    await settlePrompts(m, s, provider, gone.signal, expectedPaneId);
  } finally {
    clearInterval(watchdog);
  }
  return 0;
}
