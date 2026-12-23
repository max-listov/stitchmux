import type { OngoingWork, SessionRun } from '../session/ongoingSchema.ts';
import { clipWidth, sanitize } from './format.ts';

/** A name in the state column gives way to the figures after it; `release 1.12.0` fits. */
const NAME = 15;

/**
 * What the state column says of a session that waits for what it started: the most telling of it, and
 * how much more there is. A release comes first, for its runs are parts of it, then a run that measures
 * itself, one that does not, one in line, and what was left in the background. Null when nothing goes on.
 */
export function ongoingLabel(work: OngoingWork | null | undefined): string | null {
  const runs = [...(work?.releases ?? []), ...(work?.runs ?? [])].filter(
    (run) => run.state !== 'failed',
  );
  const left = (work?.background ?? []).filter(
    (item) => !runs.some((r) => r.workId === item.id),
  );
  const running = runs.filter((run) => run.state === 'running');
  const run =
    running.find((item) => item.kind === 'release' || item.percent !== null) ??
    running[0] ??
    runs[0];
  const name = run ? shortLabel(run) : left[0]?.title;
  if (name === undefined) return null;
  const more = runs.length + left.length - 1;
  return [
    run?.state === 'waiting'
      ? `waits, no. ${run.place}`
      : clipWidth(sanitize(name), NAME),
    run ? share(run) : null,
    more > 0 ? `+${more}` : null,
  ]
    .filter((part) => part !== null)
    .join(' ');
}

/** `78%`, or `3/10` of a release, which has only its stages; null when nothing is measured. */
function share(run: SessionRun): string | null {
  if (run.percent !== null) return `${Math.floor(run.percent)}%`;
  return run.kind === 'release' ? steps(run) : null;
}

/** The steps of a run that are done; the stages of a release go one after another, so the one it is at. */
function steps({
  kind,
  completedSteps: done,
  totalSteps: all,
}: SessionRun): string | null {
  if (done === null || all === null || all < 2) return null;
  return `${kind === 'release' ? Math.min(done + 1, all) : done}/${all}`;
}

/** `gate` of `shop-gate`, `release 1.2.0` of `shop 1.2.0`: the session stands beside its project already. */
function shortLabel({ kind, label, project }: SessionRun): string {
  const own = `${project}${kind === 'release' ? ' ' : '-'}`;
  const short =
    project !== null && label.startsWith(own) && label.length > own.length
      ? label.slice(own.length)
      : label;
  return kind === 'release' ? `release ${short}` : short;
}

export interface OngoingLine {
  readonly title: string;
  /** `test · 11/15 · 78%`, `no. 2 in line`, `failed at lint`; empty when there is only its time. */
  readonly figures: string;
  readonly failed: boolean;
  readonly since: string;
}

/** Everything that goes on, a run in the line of the command it runs in. */
export function ongoingLines(work: OngoingWork | null | undefined): OngoingLine[] {
  if (!work) return [];
  const releases = work.releases ?? [];
  const runs = work.runs ?? [];
  const left = work.background ?? [];
  const alone = runs.filter((run) => !left.some((item) => item.id === run.workId));
  return [
    ...releases.map((run) => ({
      title: `Release ${run.label}`,
      ...figures(run),
      since: run.startedAt,
    })),
    ...alone.map((run) => ({ title: run.label, ...figures(run), since: run.startedAt })),
    ...left.map((item) => {
      const run = runs.find((candidate) => candidate.workId === item.id);
      const said = run ? figures(run) : { figures: '', failed: false };
      return { title: item.title, ...said, since: item.startedAt };
    }),
  ];
}

function figures(run: SessionRun): { figures: string; failed: boolean } {
  if (run.state === 'waiting')
    return { figures: `no. ${run.place} in line`, failed: false };
  if (run.state === 'failed')
    return {
      figures: run.step === null ? 'failed' : `failed at ${run.step}`,
      failed: true,
    };
  const parts = [
    run.step,
    steps(run),
    run.percent === null ? null : `${Math.floor(run.percent)}%`,
  ];
  return { figures: parts.filter((part) => part !== null).join(' · '), failed: false };
}
