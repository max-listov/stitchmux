import type { NodePublication } from 'stitchdevkit/release/run-observation';
import { firstSteps, type SessionRun } from './ongoingSchema.ts';

/*
 * The releases of this machine by the session that conducts them. DevKit writes them into a journal
 * of their own, beside the runs: a release goes on in CI and in a registry, with no process here that
 * measures it.
 */

export function releasesByAddress(
  all: readonly NodePublication[],
): Map<string, SessionRun[]> {
  const byAddress = new Map<string, SessionRun[]>();
  for (const one of all) {
    const address = one.actor?.kind === 'agent' ? one.actor.address : null;
    if (address === null || one.state === 'verified') continue;
    // One that stopped is no news once somebody tried again, with whatever outcome.
    if (one.state !== 'running' && all.some((other) => isLaterAttempt(other, one)))
      continue;
    const known = byAddress.get(address) ?? [];
    byAddress.set(address, known);
    known.push(told(one));
  }
  return byAddress;
}

/** The first moment known of a release: its beginning may be older than the journal read. */
const began = (one: NodePublication) =>
  one.startedAt ?? one.stageStartedAt ?? one.updatedAt;

const isLaterAttempt = (other: NodePublication, one: NodePublication) =>
  other.projectId === one.projectId &&
  other.packageName === one.packageName &&
  other.registry === one.registry &&
  began(other) > began(one);

function steps({ stages, state }: NodePublication) {
  return firstSteps(
    stages.map(({ name, status, startedAt, finishedAt }) => ({
      name: name.slice(0, 256),
      // Its publisher went without a word: the stage it was at goes on no more.
      state: status === 'running' && state !== 'running' ? ('failed' as const) : status,
      startedAt,
      finishedAt,
    })),
  );
}

function told(one: NodePublication): SessionRun {
  const running = one.state === 'running';
  return {
    id: one.invocationId,
    label: `${one.packageName} ${one.version}`.slice(0, 256),
    kind: 'release',
    project: one.projectId.slice(0, 256),
    state: running ? 'running' : 'failed',
    place: null,
    startedAt: began(one),
    finishedAt: one.finishedAt,
    step: one.stage.slice(0, 256),
    completedSteps: one.completedStages,
    totalSteps: one.plannedStages.length,
    // Its stages last from a second to an hour: a share of their number is no share of the time.
    percent: null,
    steps: steps(one),
    expectedAt: running ? one.expectedFinishAt : null,
    workId: null,
  };
}
