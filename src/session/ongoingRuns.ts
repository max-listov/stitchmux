import type {
  NodeQueueSnapshot,
  NodeRunFailure,
  NodeRunProgress,
} from 'stitchdevkit/release/run-observation';
import { loadOnDemand } from '../util/loadOnDemand.ts';
import { run as spawn } from '../util/spawn.ts';
import { releasesByAddress } from './ongoingReleases.ts';
import { firstSteps, type SessionRun } from './ongoingSchema.ts';

/*
 * The machine's named runs by the session that started them, as DevKit records them: those that go
 * on, those that wait in the line for a place, and those that failed a moment ago.
 */

/** A run, and the commands of the processes it runs in, by which its background work is known. */
export type NamedRun = Omit<SessionRun, 'workId'> & {
  readonly within: readonly string[];
};
type Observed = readonly NodeRunProgress[];
type Failures = readonly NodeRunFailure[];
type Queue = Extract<NodeQueueSnapshot, { status: 'ok' }>;
type Summarize =
  typeof import('stitchdevkit/release/run-observation').summarizeRunProgress;

/** How long one reading answers for: every session is asked about in one pass. */
const RUNS_MS = 3_000;
/** A failure is told for as long as somebody may come to look, then it is history. */
const FAILED_MS = 10 * 60_000;
interface Reading {
  readonly at: number;
  readonly byAddress: ReadonlyMap<string, readonly NamedRun[]> | null;
  readonly releases: ReadonlyMap<string, readonly SessionRun[]> | null;
}
let read: Reading | null = null;
let reading: Promise<void> | null = null;
/** What each run was started within, by its process. A run does not change it. */
const lineage = new Map<number, readonly string[]>();

/** The last reading; null when there was none or it failed. */
export const namedRuns = () => read?.byAddress ?? null;
export const conductedReleases = () => read?.releases ?? null;

/** Read the machine's named runs again, when the last reading is no longer fresh. */
export async function refreshRuns(now = Date.now()): Promise<void> {
  if (read !== null && now - read.at < RUNS_MS) return;
  reading ??= readRuns().finally(() => {
    reading = null;
  });
  await reading;
}

async function readRuns(): Promise<void> {
  // load-on-demand: it costs 100 ms, and most commands ask about no run.
  const devkit = await loadOnDemand(() => import('stitchdevkit/release/run-observation'));
  const [progress, line, published] = await Promise.all([
    devkit.readNodeRunProgress(),
    devkit.readNodeQueue(),
    devkit.readNodePublications(),
  ]);
  const at = Date.now();
  const releases =
    published.status === 'ok' ? releasesByAddress(published.publications) : null;
  if (progress.status !== 'ok') {
    read = { at, byAddress: null, releases };
    return;
  }
  const queue = line.status === 'ok' ? line : null;
  await readLineage([
    ...progress.runs.filter((run) => run.status === 'running').map((run) => run.pid),
    ...(queue === null ? [] : [...queue.holders, ...queue.waiters].map((run) => run.pid)),
  ]);
  const failures = progress.unplannedFailures;
  const summarize = devkit.summarizeRunProgress;
  const byAddress = runsByAddress(progress.runs, failures, queue, summarize, lineage, at);
  read = { at, byAddress, releases };
}

export function runsByAddress(
  all: Observed,
  unplanned: Failures,
  queue: Pick<Queue, 'holders' | 'waiters'> | null,
  summarize: Summarize,
  within: ReadonlyMap<number, readonly string[]>,
  now: number,
): Map<string, NamedRun[]> {
  const byAddress = new Map<string, NamedRun[]>();
  const add = (
    actor: NodeRunProgress['actor'],
    pid: number,
    run: Omit<NamedRun, 'within'>,
  ) => {
    const address = actor?.kind === 'agent' ? actor.address : null;
    if (address === null) return;
    const known = byAddress.get(address) ?? [];
    byAddress.set(address, known);
    known.push({ ...run, within: within.get(pid) ?? [] });
  };
  const going = all.filter((run) => run.status === 'running');
  const ids = new Set(going.map((run) => run.id));
  for (const run of going) {
    // A run inside another is a step of it.
    if (run.parentId !== null && ids.has(run.parentId)) continue;
    const summary = summarize(run, new Date(now), all);
    const left = summary.estimatedRemainingMs;
    add(run.actor, run.pid, {
      ...named(run, 'running'),
      step: summary.activeChildStep?.stepName ?? summary.activeStepName,
      completedSteps: summary.completedSteps,
      totalSteps: summary.totalSteps,
      percent: summary.percent,
      steps: planOf(run),
      expectedAt: left === null ? null : new Date(now + left).toISOString(),
    });
  }
  // One that has a place and measures nothing still runs.
  const measured = new Set(going.flatMap((run) => run.admissionId ?? []));
  for (const holder of queue?.holders ?? [])
    if (!measured.has(holder.id))
      add(
        holder.actor,
        holder.pid,
        named({ ...holder, startedAt: holder.admittedAt }, 'running'),
      );
  for (const waiter of queue?.waiters ?? [])
    add(waiter.actor, waiter.pid, {
      ...named(
        { ...waiter, id: `waits-${waiter.pid}`, startedAt: waiter.waitingSince },
        'waiting',
      ),
      place: waiter.position,
    });
  const failed = [
    ...all.filter((run) => run.status === 'failed' && run.parentId === null),
    // Without a plan there is no step to name.
    ...unplanned.map((run) => ({
      ...run,
      ...{
        pid: 0,
        failedStep: null,
        completedSteps: null,
        totalSteps: null,
        steps: null,
      },
    })),
  ];
  for (const run of failed) {
    const ended = run.finishedAt === null ? Number.NaN : Date.parse(run.finishedAt);
    if (!(now - ended < FAILED_MS)) continue;
    // Run again since, by whatever outcome, it is no longer news.
    const address = run.actor?.kind === 'agent' ? run.actor.address : null;
    const again =
      byAddress
        .get(address ?? '')
        ?.some((other) => other.label === run.label && other.state !== 'failed') ||
      [...all, ...unplanned].some(
        (other) =>
          other.label === run.label &&
          other.actor?.kind === 'agent' &&
          other.actor.address === address &&
          other.startedAt > run.startedAt,
      );
    if (again) continue;
    add(run.actor, run.pid, {
      ...named(run, 'failed'),
      finishedAt: run.finishedAt,
      step: run.failedStep,
      completedSteps: run.completedSteps,
      totalSteps: run.totalSteps,
      steps: run.steps === null ? null : planOf(run),
    });
  }
  return byAddress;
}

function named(
  run: Pick<SessionRun, 'id' | 'label' | 'kind' | 'project' | 'startedAt'>,
  state: SessionRun['state'],
): Omit<NamedRun, 'within'> {
  const { id, label, kind, project, startedAt } = run;
  return {
    ...{ id, label, kind, project, startedAt, state },
    ...{
      place: null,
      finishedAt: null,
      step: null,
      completedSteps: null,
      totalSteps: null,
    },
    ...{ percent: null, steps: null, expectedAt: null },
  };
}

const planOf = ({ steps }: Pick<NodeRunProgress, 'steps'>) =>
  firstSteps(
    steps.map(({ name, status: state, startedAt, finishedAt }) => ({
      ...{ name, state, startedAt, finishedAt },
    })),
  );

/** A command as only its letters and digits: a shell quotes it, and `ps` writes a line end as `\012`. */
export const plainWords = (command: string) =>
  command.replace(/\\\d{3}/g, '').replace(/[^A-Za-z0-9]/g, '');

async function readLineage(pids: readonly number[]): Promise<void> {
  const present = new Set(pids);
  for (const pid of lineage.keys()) if (!present.has(pid)) lineage.delete(pid);
  if (pids.every((pid) => lineage.has(pid))) return;
  const { stdout } = await spawn(['ps', '-axww', '-o', 'pid=,ppid=,args='], {
    timeoutMs: 5_000,
  });
  const processes = new Map<number, { parent: number; args: string }>();
  for (const line of stdout.split('\n')) {
    const found = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (found)
      processes.set(Number(found[1]), { parent: Number(found[2]), args: found[3] ?? '' });
  }
  // Nothing read says nothing: the next pass asks again.
  if (processes.size === 0) return;
  for (const pid of present)
    if (!lineage.has(pid)) lineage.set(pid, commandsAbove(pid, processes));
}

export function commandsAbove(
  pid: number,
  processes: ReadonlyMap<number, { readonly parent: number; readonly args: string }>,
): string[] {
  const commands: string[] = [];
  for (let at = processes.get(pid); at !== undefined && commands.length < 32; ) {
    commands.push(plainWords(at.args));
    at = processes.get(at.parent);
  }
  return commands;
}
