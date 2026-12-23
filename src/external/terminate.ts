import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { log } from '../util/log.ts';

export interface HeldProcess {
  pid: number;
  instance: ProcessInstance;
}

export function matchesInstance(
  observed: ProcessInstance,
  recorded: ProcessInstance | null,
): boolean {
  return (
    recorded !== null &&
    observed.platform === recorded.platform &&
    observed.bootId === recorded.bootId &&
    observed.namespace === recorded.namespace &&
    observed.startId === recorded.startId
  );
}

export async function holdProcess(pid: number): Promise<HeldProcess | null> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return null;
  const reading = await observeProcessInstance(pid);
  if (reading.state === 'observed') return { pid, instance: reading.instance };
  if (pidExists(pid))
    log.warn({ msg: 'cannot establish process identity', pid, reason: reading.state });
  return null;
}

/** EPERM still identifies an occupied PID. Only ESRCH proves absence. */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

/** A disappeared instance is gone even if the kernel has assigned its PID to another process. */
async function inspect(
  held: HeldProcess,
  signal?: 'SIGTERM' | 'SIGKILL',
): Promise<boolean> {
  if (held.pid <= 1 || held.pid === process.pid || !pidExists(held.pid)) return false;
  const reading = await observeProcessInstance(held.pid);
  if (reading.state !== 'observed') return pidExists(held.pid); // unverified: keep visible, never signal
  if (!matchesInstance(reading.instance, held.instance)) return false;
  if (signal) {
    try {
      process.kill(held.pid, signal);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH')
        return false;
      log.warn({
        msg: 'cannot signal session process',
        pid: held.pid,
        signal,
        reason: String(error),
      });
    }
  }
  return true;
}

async function survivors(held: readonly HeldProcess[], signal?: 'SIGTERM' | 'SIGKILL') {
  const alive = await Promise.all(held.map((proc) => inspect(proc, signal)));
  return held.filter((_, index) => alive[index]);
}

async function signalAndWait(
  held: readonly HeldProcess[],
  action: 'SIGTERM' | 'SIGKILL',
  grace: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const initial = await survivors(held, action);
  let remaining = initial;
  const deadline = Date.now() + grace;
  while (remaining.length > 0 && Date.now() < deadline) {
    signal?.throwIfAborted();
    await Bun.sleep(50);
    remaining = await survivors(remaining);
  }
  return { initial, remaining };
}

export async function terminateProcesses(
  held: readonly HeldProcess[],
  signal?: AbortSignal,
) {
  const { initial, remaining: stubborn } = await signalAndWait(
    held,
    'SIGTERM',
    1500,
    signal,
  );
  const { remaining } = stubborn.length
    ? await signalAndWait(stubborn, 'SIGKILL', 500, signal)
    : { remaining: stubborn };
  const remainingPids = remaining.map((proc) => proc.pid);
  const killedPids = initial
    .filter((proc) => !remaining.includes(proc))
    .map((proc) => proc.pid);
  return { killedPids, remainingPids };
}
