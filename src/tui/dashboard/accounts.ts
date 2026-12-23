import type { ProfileView } from '../../quota/view.ts';
import {
  humanizeUntil,
  planWindowExpired,
  planWindowLabel,
  planWindowMinutes,
} from '../../runtime/planLimits.ts';
import type { PlanLimits } from '../../runtime/planLimitsSchema.ts';
import { type Line, type Segment, seg, TONE } from '../segments.ts';
import type { Grouping, SessionGroup } from './tree.ts';

/** Who a profile is signed in as and how much of its plan is gone. */

const usageTone = (percent: number): string =>
  percent >= 90 ? TONE.bad : percent >= 75 ? TONE.warn : TONE.good;

/** `██████░░░░  62%`, coloured by how full it is; the same width whatever the number. */
export function usageBar(percent: number, cells = 10): Line {
  const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * cells);
  return [
    seg('█'.repeat(filled), usageTone(percent)),
    seg('░'.repeat(cells - filled), TONE.border),
    seg(`${Math.round(percent)}%`.padStart(5), usageTone(percent), true),
  ];
}

export interface LimitReading {
  readonly label: string;
  readonly percent: number;
  /** `2h10m` until the window starts over, or null when the runtime does not say. */
  readonly resetsIn: string | null;
}

/**
 * The windows that still describe the present, shortest first.
 *
 * One past its own reset is left out: its last percentage answers a question about an interval
 * that has ended, and beside live numbers it would be read as one of them.
 */
export function limitReadings(limits: PlanLimits | null, now: number): LimitReading[] {
  if (limits === null || limits.answer !== 'known') return [];
  return limits.windows
    .filter((window) => !planWindowExpired(window, now))
    .sort(
      (a, b) =>
        (planWindowMinutes(a) ?? Number.MAX_SAFE_INTEGER) -
        (planWindowMinutes(b) ?? Number.MAX_SAFE_INTEGER),
    )
    .map((window) => ({
      label: planWindowLabel(window),
      percent: window.percent,
      resetsIn:
        window.resetsAt === null
          ? null
          : humanizeUntil(Date.parse(window.resetsAt) - now),
    }));
}

/** The one profile every session of the group runs under, or null when they differ. */
export function sharedProfile(group: SessionGroup): ProfileView | null {
  const views = group.items.flatMap((item) =>
    item.row.profileView ? [item.row.profileView] : [],
  );
  const first = views[0];
  return first !== undefined && views.every((view) => view.key === first.key)
    ? first
    : null;
}

/** What a profile's heading says beside its name: the account, its limits, or that it is signed out. */
export function groupNote(group: SessionGroup, grouping: Grouping, now: number): Line {
  if (grouping !== 'profile') return [];
  const view = sharedProfile(group);
  if (view === null) return [];
  const out: Segment[] = [];
  if (view.account?.label) out.push(seg(`  ${view.account.label}`, TONE.muted));
  if (view.signedOutAt !== null) return [...out, seg('  signed out', TONE.bad, true)];
  for (const reading of limitReadings(view.limits, now)) {
    out.push(seg(`  ${reading.label} `, TONE.muted));
    out.push(seg(`${Math.round(reading.percent)}%`, usageTone(reading.percent)));
  }
  return out;
}
