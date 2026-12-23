import { HARNESS_MARKS } from '../../inventory/harness.ts';
import { vendorMark } from '../../inventory/vendor.ts';
import type { FleetItem } from '../fleet.ts';
import { capabilityMarks, capabilityReasons, shortDir, writerSummary } from '../fleet.ts';
import { fmtAge, sanitize, wrapText } from '../format.ts';
import { ongoingLines } from '../ongoing.ts';
import { clipLine, type Line, markSeg, type Segment, seg, TONE } from '../segments.ts';
import { limitReadings, sharedProfile, usageBar } from './accounts.ts';
import { presenceLine } from './columns.ts';
import { PRESENCE_LABEL, type SessionGroup } from './tree.ts';

/** The upper part of the inspector: everything about a session that is not its conversation. */

const field = (name: string, value: Line): Line => [
  seg(name.padEnd(9), TONE.muted),
  ...value,
];

const joined = (parts: readonly (string | null | undefined)[]): string =>
  parts.filter((part) => part !== null && part !== undefined && part !== '').join(' · ');

function limitLines(item: FleetItem, now: number): Line[] {
  const readings = limitReadings(
    item.row.profileView?.limits ?? item.row.planLimits,
    now,
  );
  return readings.map((reading, index) =>
    field(index === 0 ? 'limits' : '', [
      ...usageBar(reading.percent),
      seg(`  ${reading.label}`, TONE.soft),
      ...(reading.resetsIn === null
        ? []
        : [seg(` · resets in ${reading.resetsIn}`, TONE.muted)]),
    ]),
  );
}

function profileLine(item: FleetItem): Line {
  const view = item.row.profileView;
  const account = view?.account?.label ?? item.row.account?.label ?? null;
  return field('profile', [
    seg(item.profileLabel, TONE.bright, true),
    ...(account === null ? [] : [seg(`  ${account}`, TONE.muted)]),
    ...(view?.signedOutAt ? [seg('  signed out', TONE.bad, true)] : []),
  ]);
}

function contextLine(item: FleetItem): Line[] {
  const { percent } = item.row.context;
  if (percent !== null)
    return [
      field('context', [
        ...usageBar(percent),
        seg(`  ${item.row.contextLabel.replace(/\s*\d+%$/, '')}`, TONE.muted),
      ]),
    ];
  const { fresh } = item.row.context;
  if (fresh !== undefined)
    return [
      field('context', [
        seg(
          fresh === 'empty'
            ? 'empty: nothing answered yet'
            : 'compacted: the next answer measures it',
          TONE.soft,
        ),
      ]),
    ];
  return item.row.context.usedTokens === null
    ? []
    : [field('context', [seg(`${item.row.contextLabel} tokens`, TONE.soft)])];
}

/** What the session is waiting for a person to do, in full: the table has room for one word. */
function attention(item: FleetItem, width: number): Line[] {
  const { row, status } = item;
  const text =
    status.presence === 'asks'
      ? `asks: ${row.atPrompt ?? ''}`
      : status.presence === 'blocked'
        ? `blocked: ${row.lifecycleError ?? 'no reason recorded'}`
        : null;
  if (text === null) return [];
  const tone = status.presence === 'asks' ? TONE.warn : TONE.bad;
  return wrapText(sanitize(text), width)
    .slice(0, 3)
    .map((line) => [seg(line, tone, true)]);
}

function externalLines(item: FleetItem): Line[] {
  const { ext } = item;
  if (ext === null) return [];
  return [
    field('source', [
      seg(`${ext.provider}@${ext.host}`, 'magenta'),
      seg(ext.profile ? ` (${ext.profile})` : '', TONE.muted),
    ]),
    field('thread', [seg(ext.threadId, TONE.soft)]),
    field('dir', [seg(ext.dir === null ? 'unknown' : shortDir(ext.dir), TONE.soft)]),
    field('writer', [seg(writerSummary(ext), TONE.soft)]),
    field('origin', [seg(`${ext.origin} · storage ${ext.storage}`, TONE.soft)]),
    field('access', [
      seg(`${capabilityMarks(ext)} · ${capabilityReasons(ext)}`, TONE.muted),
    ]),
  ];
}

export function sessionDetails(item: FleetItem, width: number, now: number): Line[] {
  const { row, status } = item;
  const s = row.session;
  const model = vendorMark(row.modelId ?? row.model);
  const headline: Line = [
    seg(`${status.icon} `, status.color),
    seg(sanitize(s.name), item.external ? 'magenta' : TONE.bright, true),
    seg(
      `  ${PRESENCE_LABEL[status.presence]}`,
      status.color === 'gray' ? TONE.muted : status.color,
    ),
    ...(s.pinned === true ? [seg('  ◆ pinned', TONE.accent)] : []),
  ];
  if (item.external)
    return [headline, ...externalLines(item)].map((line) => clipLine(line, width));
  const times = joined([
    row.running && row.uptimeText !== '' ? `up ${row.uptimeText}` : null,
    item.activityText === null ? null : `last message ${item.activityText}`,
    row.letters.total === 0 ? null : `${row.letters.total} letters`,
  ]);
  const lines: Line[] = [
    headline,
    ...attention(item, width),
    field('project', [
      ...(item.project.declared
        ? [seg(item.project.label, TONE.bright, true), seg('  ')]
        : []),
      seg(shortDir(s.dir), TONE.muted),
    ]),
    field('harness', [
      markSeg(HARNESS_MARKS[s.agent]),
      seg(s.agent, HARNESS_MARKS[s.agent].color),
      ...(row.model === null
        ? []
        : [
            seg('  '),
            ...(model === null ? [] : [markSeg(model)]),
            seg(row.model, TONE.soft),
          ]),
    ]),
    profileLine(item),
    ...contextLine(item),
    ...limitLines(item, now),
    ...(times === '' ? [] : [field('activity', [seg(times, TONE.soft)])]),
    ...ongoingLines(row.ongoing).map((line, index) =>
      field(index === 0 ? 'runs' : '', [
        seg(sanitize(line.title), TONE.soft),
        ...(line.figures === ''
          ? []
          : [seg(`  ${line.figures}`, line.failed ? TONE.bad : TONE.accent)]),
        seg(`  ${fmtAge(Date.parse(line.since)).replace(/ ago$/, '')}`, TONE.muted),
      ]),
    ),
    ...(row.waitingFor === null
      ? []
      : [field('waits for', [seg(row.waitingFor, TONE.warn)])]),
    ...(row.stale.length === 0
      ? []
      : [field('restart', [seg(`↻ picks up: ${row.stale.join(', ')}`, TONE.warn)])]),
    ...(status.presence === 'archived'
      ? []
      : [field('command', [seg(`stitchmux attach ${s.name}`, TONE.accent)])]),
  ];
  return lines.map((line) => clipLine(line, width));
}

/** A heading selected in the table: what it adds up to, and whose account it runs on. */
export function groupDetails(group: SessionGroup, width: number, now: number): Line[] {
  const view = sharedProfile(group);
  const projects = new Set(group.items.map((item) => item.project.label));
  const profiles = new Set(
    group.items.map((item) => `${item.row.session.agent} · ${item.profileLabel}`),
  );
  const list = (names: ReadonlySet<string>): Segment =>
    seg([...names].sort((a, b) => a.localeCompare(b)).join(', '), TONE.soft);
  const first = group.items[0];
  const lines: Line[] = [
    [
      ...(group.agent === null ? [] : [markSeg(HARNESS_MARKS[group.agent])]),
      seg(sanitize(group.label), group.external ? 'magenta' : TONE.bright, true),
      seg(
        `  ${group.items.length} session${group.items.length === 1 ? '' : 's'}`,
        TONE.muted,
      ),
    ],
    presenceLine(group.items, PRESENCE_LABEL),
    [],
    field('projects', [list(projects)]),
    field('profiles', [list(profiles)]),
    ...(view?.account?.label
      ? [field('account', [seg(view.account.label, TONE.soft)])]
      : []),
    ...(view?.signedOutAt ? [field('', [seg('signed out', TONE.bad, true)])] : []),
    ...(view === null || first === undefined ? [] : limitLines(first, now)),
  ];
  return lines.map((line) => clipLine(line, width));
}
