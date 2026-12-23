import type { AgentKind } from '../../types.ts';
import type { FleetItem } from '../fleet.ts';
import type { Presence } from '../status.ts';

/**
 * What the dashboard lists: sessions, put into groups by one question at a time.
 *
 * The order is a property of the sessions, never of the moment: groups go by name, and inside a
 * group the awake come before the sleeping, each by name. A list that follows the last activity
 * moves under the reader's cursor, and a place that keeps changing cannot be remembered.
 */

export const GROUPINGS = ['project', 'profile', 'harness', 'state', 'flat'] as const;
export type Grouping = (typeof GROUPINGS)[number];

export const GROUPING_LABEL: Record<Grouping, string> = {
  project: 'Project',
  profile: 'Profile',
  harness: 'Harness',
  state: 'State',
  flat: 'Flat',
};

export interface SessionGroup {
  readonly key: string;
  readonly label: string;
  readonly items: readonly FleetItem[];
  /** Threads observed outside stitchmux: always one group of their own, after everything managed. */
  readonly external: boolean;
  /** The harness the grouping puts them together by; null when it groups by something else. */
  readonly agent: AgentKind | null;
}

export type TreeRow =
  | {
      readonly kind: 'group';
      readonly key: string;
      readonly group: SessionGroup;
      readonly folded: boolean;
    }
  | {
      readonly kind: 'session';
      readonly key: string;
      readonly item: FleetItem;
      readonly groupKey: string | null;
      readonly last: boolean;
    };

const PRESENCE_ORDER: readonly Presence[] = [
  'asks',
  'blocked',
  'working',
  'idle',
  'sleeping',
  'stopped',
  'archived',
];

export const PRESENCE_LABEL: Record<Presence, string> = {
  asks: 'needs an answer',
  blocked: 'blocked',
  working: 'working',
  idle: 'idle',
  sleeping: 'sleeping',
  stopped: 'stopped',
  archived: 'archived',
};

/** Everything awake shares one rank: a session that starts a turn must not jump up the list. */
const RANK: Record<Presence, number> = {
  asks: 0,
  blocked: 0,
  working: 0,
  idle: 0,
  sleeping: 1,
  stopped: 2,
  archived: 3,
};

const byName = (a: string, b: string): number =>
  a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

const byPlace = (a: FleetItem, b: FleetItem): number =>
  RANK[a.status.presence] - RANK[b.status.presence] ||
  byName(a.row.session.name, b.row.session.name) ||
  a.key.localeCompare(b.key);

export function presenceCounts(items: readonly FleetItem[]): Record<Presence, number> {
  const counts: Record<Presence, number> = {
    asks: 0,
    blocked: 0,
    working: 0,
    idle: 0,
    sleeping: 0,
    stopped: 0,
    archived: 0,
  };
  for (const item of items) counts[item.status.presence] += 1;
  return counts;
}

/** The words a search is matched against. `@name` is a profile, so `@2` cannot mean a version. */
function haystack(item: FleetItem): string {
  const { row, status } = item;
  const s = row.session;
  return [
    s.name,
    item.project.label,
    s.dir,
    s.agent,
    `@${item.profileName}`,
    `@${item.profileLabel}`,
    `${s.agent}-${item.profileName}`,
    row.profileView?.account?.label ?? row.account?.label ?? '',
    row.model ?? '',
    PRESENCE_LABEL[status.presence],
    status.label,
    item.external ? 'external' : '',
  ]
    .join('\n')
    .toLowerCase();
}

/** Every word has to be found somewhere; their order does not matter. */
function matchesQuery(item: FleetItem, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = haystack(item);
  return words.every((word) => text.includes(word));
}

interface Bucket {
  readonly id: string;
  readonly label: string;
  /** Sorts before the label: what a group IS decides first, how it is called second. */
  readonly order: number;
  readonly agent?: AgentKind;
}

function bucketOf(item: FleetItem, grouping: Exclude<Grouping, 'flat'>): Bucket {
  const agent = item.row.session.agent;
  switch (grouping) {
    case 'project':
      // A directory nobody declared a project for is named by its path, after the real projects.
      return {
        id: item.project.label,
        label: item.project.label,
        order: item.project.declared ? 0 : 1,
      };
    case 'profile': {
      return {
        id: `${agent} · ${item.profileName}`,
        label: `${agent} · ${item.profileLabel}`,
        order: 0,
        agent,
      };
    }
    case 'harness':
      return { id: agent, label: agent, order: 0, agent };
    case 'state': {
      const presence = item.status.presence;
      return {
        id: presence,
        label: PRESENCE_LABEL[presence],
        order: PRESENCE_ORDER.indexOf(presence),
      };
    }
  }
}

const EXTERNAL_KEY = 'group:external';

export function groupItems(
  items: readonly FleetItem[],
  grouping: Grouping,
): SessionGroup[] {
  const managed = items.filter((item) => !item.external);
  const external = items.filter((item) => item.external);
  const buckets = new Map<string, Bucket & { items: FleetItem[] }>();
  if (grouping !== 'flat') {
    for (const item of managed) {
      const bucket = bucketOf(item, grouping);
      const known = buckets.get(bucket.id);
      if (known === undefined) buckets.set(bucket.id, { ...bucket, items: [item] });
      else known.items.push(item);
    }
  }
  const groups = [...buckets.values()]
    .sort((a, b) => a.order - b.order || byName(a.label, b.label))
    .map(
      (bucket): SessionGroup => ({
        key: `group:${grouping}:${bucket.id}`,
        label: bucket.label,
        items: bucket.items.sort(byPlace),
        external: false,
        agent: bucket.agent ?? null,
      }),
    );
  if (external.length > 0)
    groups.push({
      key: EXTERNAL_KEY,
      label: 'outside stitchmux',
      items: external.sort(byPlace),
      external: true,
      agent: null,
    });
  return groups;
}

export interface TreeOptions {
  readonly grouping: Grouping;
  readonly query: string;
  readonly showArchived: boolean;
  readonly folded: ReadonlySet<string>;
}

export interface Tree {
  readonly rows: readonly TreeRow[];
  /** Sessions the rows stand for, folded ones included. */
  readonly matched: readonly FleetItem[];
  /** Managed sessions the list would hold without the search. */
  readonly total: number;
  /** Out of service and left out of the rows, so their absence can be said. */
  readonly hiddenArchived: number;
}

/** The rows of the table. A search opens every fold: a match nobody can see is not an answer. */
export function buildTree(items: readonly FleetItem[], options: TreeOptions): Tree {
  const { grouping, query, showArchived, folded } = options;
  const isHidden = (item: FleetItem): boolean =>
    !showArchived && item.status.presence === 'archived';
  const found = items.filter((item) => matchesQuery(item, query));
  const matched = found.filter((item) => !isHidden(item));
  const groups = groupItems(matched, grouping);
  const searching = query.trim() !== '';
  const rows: TreeRow[] = [];
  if (grouping === 'flat')
    for (const item of matched.filter((row) => !row.external).sort(byPlace))
      rows.push({ kind: 'session', key: item.key, item, groupKey: null, last: false });
  for (const group of groups) {
    const isFolded = !searching && folded.has(group.key);
    rows.push({ kind: 'group', key: group.key, group, folded: isFolded });
    if (isFolded) continue;
    group.items.forEach((item, index) => {
      rows.push({
        kind: 'session',
        key: item.key,
        item,
        groupKey: group.key,
        last: index === group.items.length - 1,
      });
    });
  }
  return {
    rows,
    matched,
    total: items.filter((item) => !item.external && !isHidden(item)).length,
    hiddenArchived: found.length - matched.length,
  };
}

/** Where the cursor starts: the most awake session of the directory the command was typed in,
 *  else the top. */
export function initialRowKey(rows: readonly TreeRow[], cwd: string): string | null {
  const here = rows
    .flatMap((row) =>
      row.kind === 'session' && row.item.row.session.dir === cwd ? [row.item] : [],
    )
    .sort(byPlace)[0];
  return here?.key ?? rows[0]?.key ?? null;
}
