import { z } from 'zod';

/*
 * What still runs for a session when its turn is over, and how far it is. A session that ended its
 * turn on "the tests are running" reads `idle` by every other field, which looks like nothing is
 * happening.
 */

/** A command line longer than this is cut, and ends with `…`. */
const COMMAND_LENGTH = 1_000;
export const cutCommand = (command: string) =>
  command.length > COMMAND_LENGTH ? `${command.slice(0, COMMAND_LENGTH - 1)}…` : command;
const STEP_LIMIT = 64;

/** Something the agent left running behind its turn. */
export const BackgroundWorkSchema = z.object({
  id: z.string().min(1).max(256),
  kind: z.enum(['command', 'watch', 'agent', 'workflow']),
  /** What the agent called it, in its own words. */
  title: z.string().min(1).max(200),
  /** The command line, cut; null where there is none. */
  command: z.string().max(COMMAND_LENGTH).nullable(),
  startedAt: z.iso.datetime(),
});
export type BackgroundWork = z.infer<typeof BackgroundWorkSchema>;

/** One step of a run, or one stage of a release, in the order of its plan. */
export const RunStepSchema = z.object({
  name: z.string().min(1).max(256),
  /** `unrecorded`: the release went further and its journal says nothing of this stage. */
  state: z.enum(['pending', 'running', 'passed', 'failed', 'skipped', 'unrecorded']),
  /** Null before it begins, and where its journal says nothing of it. */
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type RunStep = z.infer<typeof RunStepSchema>;

/**
 * A named run on this machine that the session started, a gate or a build, or a release it conducts.
 * Both say how far they are, which a command in the background cannot.
 */
export const SessionRunSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(256),
  kind: z.string().min(1).max(32).nullable(),
  project: z.string().max(256).nullable(),
  /** `waiting` stands in the machine's line for a place; `failed` is told for ten minutes after. */
  state: z.enum(['waiting', 'running', 'failed']),
  /** Its place in the line, from 1; null when it does not wait. */
  place: z.number().int().positive().nullable(),
  /** When it began, or began to wait; for a release, the first moment known of it. */
  startedAt: z.iso.datetime(),
  /** Null while it goes on, and for a release whose publisher was gone without a word. */
  finishedAt: z.iso.datetime().nullable(),
  /** The step it is at or failed at; null between steps and for a run without steps. */
  step: z.string().max(256).nullable(),
  /** Null, like the two after it, for a run that says nothing about its steps. A release has no percent. */
  completedSteps: z.number().int().nonnegative().nullable(),
  totalSteps: z.number().int().nonnegative().nullable(),
  percent: z.number().min(0).max(100).nullable(),
  /** The plan with how far each step is, its first 64; null where the numbers above are. */
  steps: z.array(RunStepSchema).max(STEP_LIMIT).nullable(),
  /** When it should end, from how long its steps took the last time; null for a plan never finished. */
  expectedAt: z.iso.datetime().nullable(),
  /** The background work it runs in, by id; null when nothing proves which one. */
  workId: z.string().max(256).nullable(),
});
export type SessionRun = z.infer<typeof SessionRunSchema>;
export const firstSteps = (steps: RunStep[]) => steps.slice(0, STEP_LIMIT);

export const ONGOING_LIMIT = 16;
export const OngoingWorkSchema = z.object({
  /**
   * Null when it is not known, which is not "none": the conversation is not read to its end yet, or
   * this runtime tells nobody what it leaves running.
   */
  background: z.array(BackgroundWorkSchema).max(ONGOING_LIMIT).nullable(),
  /** Null when the machine's runs could not be read, which is not "none". */
  runs: z.array(SessionRunSchema).max(ONGOING_LIMIT).nullable(),
  /** Releases, of kind `release`; null when the machine's release journal could not be read. */
  releases: z.array(SessionRunSchema).max(ONGOING_LIMIT).nullable(),
});
export type OngoingWork = z.infer<typeof OngoingWorkSchema>;
