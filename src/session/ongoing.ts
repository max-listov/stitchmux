import { claudeBackgroundWork } from '../agent/claude/background.ts';
import { readClaudeBackground } from '../agent/claude/backgroundFile.ts';
import { conversationFile } from '../context/conversationSource.ts';
import { selfAddress } from '../fleet/address.ts';
import type { NativeSnapshot } from '../runtime/projectionSchema.ts';
import type { MachineConfig, Session } from '../types.ts';
import {
  conductedReleases,
  type NamedRun,
  namedRuns,
  plainWords,
} from './ongoingRuns.ts';
import {
  type BackgroundWork,
  cutCommand,
  ONGOING_LIMIT,
  type OngoingWork,
  type SessionRun,
} from './ongoingSchema.ts';

/** What a running session still has going. Runs are as of the last `refreshRuns`. */
export function ongoingWork(
  m: MachineConfig,
  session: Session,
  startedAtSec: number | undefined,
  snapshot: NativeSnapshot | null,
): OngoingWork {
  const left =
    background(m, session, startedAtSec, snapshot)?.slice(-ONGOING_LIMIT) ?? null;
  const address = selfAddress(m, session.name);
  const releases = conductedReleases();
  return {
    background: left,
    runs: runsOf(namedRuns(), address, left ?? []),
    releases: releases && (releases.get(address) ?? []).slice(0, ONGOING_LIMIT),
  };
}

/** The runs of one session, each with the command it runs in. Null when no run was read, which is not "none". */
export function runsOf(
  read: ReadonlyMap<string, readonly NamedRun[]> | null,
  address: string,
  left: readonly BackgroundWork[],
): SessionRun[] | null {
  if (read === null) return null;
  return (read.get(address) ?? []).slice(0, ONGOING_LIMIT).map(({ within, ...run }) => ({
    ...run,
    workId:
      left.findLast((work) => {
        const words = work.command === null ? '' : plainWords(work.command);
        return words.length > 5 && within.some((command) => command.includes(words));
      })?.id ?? null,
  }));
}

function background(
  m: MachineConfig,
  session: Session,
  startedAtSec: number | undefined,
  snapshot: NativeSnapshot | null,
): BackgroundWork[] | null {
  // A runtime that follows its own background commands knows better than its conversation.
  if (snapshot?.backgroundTasks !== undefined)
    return snapshot.backgroundTasks
      .filter((task) => task.state === 'running')
      .map((task) => ({
        id: task.callId,
        kind: 'command',
        title: task.command.slice(0, 200),
        command: cutCommand(task.command),
        startedAt: task.startedAt,
      }));
  if (session.agent !== 'claude' || startedAtSec === undefined) return null;
  const path = conversationFile(m, session);
  const followed = path === null ? null : readClaudeBackground(path);
  return followed === null ? null : claudeBackgroundWork(followed, startedAtSec * 1000);
}
