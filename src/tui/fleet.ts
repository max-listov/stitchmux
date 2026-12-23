import { basename } from 'node:path';
import { NO_LETTERS } from '../chat/letters.ts';
import { externalSessionKey, managedSessionKey } from '../external/keys.ts';
import { prettyModel } from '../inventory/modelName.ts';
import type { ListRow } from '../inventory/rows.ts';
import type { ExternalSession } from '../types.ts';
import { HOME } from '../util/home.ts';
import { fmtAge, fmtTokens } from './format.ts';
import { ongoingLabel } from './ongoing.ts';
import type { AgentStatus } from './status.ts';
import { deriveStatus } from './status.ts';

/** The project of a session's directory: declared by a repository, or the directory standing in. */
export interface ItemProject {
  label: string;
  declared: boolean;
}

export interface FleetItem {
  /** Stable UI identity. Metadata such as cwd, path, origin and activity never participates. */
  key: string;
  row: ListRow;
  project: ItemProject;
  /** The profile as `stitchmux profiles list` names it. */
  profileName: string;
  /** How the profile is shown; its name when nothing better is known. */
  profileLabel: string;
  external: boolean;
  ext: ExternalSession | null;
  status: AgentStatus;
  /** "5m ago", or null when nothing has been said yet. */
  activityText: string | null;
}

/** What the view knows about its own data, as opposed to what the data says. An empty list is
 *  not a fact until something has answered; the external section is absent by choice, not by
 *  emptiness. */
export type FleetLoad = {
  /** The managed fleet has answered at least once. */
  loaded: boolean;
  /** The external inventory is switched on for this run. */
  externalOn: boolean;
  /** A discovery pass is in flight right now. */
  externalScanning: boolean;
  /** The last pass gave no answer, so the external rows are those of the pass before it. */
  externalFailed: boolean;
};

/** Header text for the external side: off, working, failed, or a count. Never a bare "0" while a scan
 *  is still running — that reads as an answer and it is not one. */
export function inventoryLabel(load: FleetLoad, externalCount: number): string {
  if (!load.externalOn) return 'external off';
  if (load.externalScanning && externalCount === 0) return 'external scanning…';
  if (load.externalFailed)
    return externalCount === 0
      ? 'external scan failed'
      : `${externalCount} external, scan failed`;
  return `${externalCount} external`;
}

/** Text for an empty list. Before the first answer this says so — the view used to assert
 *  "no sessions" on a machine whose fleet simply had not been delivered yet. */
export function emptyListText(load: FleetLoad, hint: string): string {
  return load.loaded ? `no sessions — ${hint}` : 'loading sessions…';
}

const RECENT_ACTIVITY_MS = 30_000;

/** Directory → the project its repository declares; null when nothing declares one. */
export type ProjectNames = ReadonlyMap<string, string | null>;

export const shortDir = (dir: string): string =>
  dir === HOME ? '~' : dir.startsWith(`${HOME}/`) ? `~${dir.slice(HOME.length)}` : dir;

function projectOfDir(dir: string, projects: ProjectNames): ItemProject {
  const declared = projects.get(dir) ?? null;
  return declared === null
    ? { label: shortDir(dir), declared: false }
    : { label: declared, declared: true };
}

/** The name of the profile a session runs under. */
function profileNameOf(row: ListRow): string {
  return row.profileName ?? row.profileView?.name ?? 'default';
}

export function externalSelectionKey(ext: ExternalSession): string {
  return externalSessionKey(ext.provider, ext.host, ext.threadId);
}

const mark = (enabled: boolean): string => (enabled ? '+' : '-');

/** Inspect, adopt, fork, take over, release: what may be done with a thread, in one glance. */
export function capabilityMarks(ext: ExternalSession): string {
  const cap = ext.capabilities;
  return `I${mark(cap.inspect)} A${mark(cap.attemptAdopt)} F${mark(cap.fork)} T${mark(cap.terminateAndAdopt)} R${mark(cap.releaseAtSource)}`;
}

export function capabilityReasons(ext: ExternalSession): string {
  return ext.capabilities.reasons.length > 0
    ? ext.capabilities.reasons.join(' · ')
    : 'no capability blocks';
}

export function externalActionHint(ext: ExternalSession): string {
  if (ext.capabilities.attemptAdopt) return 'a attempt adopt';
  if (
    ext.capabilities.fork ||
    ext.capabilities.terminateAndAdopt ||
    ext.capabilities.releaseAtSource
  )
    return 'a ownership options';
  return `no ownership action: ${capabilityReasons(ext)}`;
}

export function writerSummary(ext: ExternalSession): string {
  const runtime = ext.writerRuntime;
  const evidence = ext.writerEvidence;
  if (runtime === null) return `${evidence} · no runtime classified`;
  const pid = runtime.pid === null ? '' : ` pid ${runtime.pid}`;
  return `${evidence} · ${runtime.kind}${pid} · ${runtime.reason}`;
}

/** Present a discovered provider-neutral thread as a read-only ListRow for shared rendering. */
export function externalToRow(ext: ExternalSession): ListRow {
  const tokens =
    ext.usedTokens !== null && ext.usedTokens > 0 ? fmtTokens(ext.usedTokens) : '-';
  const dirLabel = ext.dir ?? 'cwd unknown';
  const nameBase = basename(ext.dir ?? '') || ext.provider;
  const running = ext.writerEvidence === 'observed';
  return {
    session: {
      name: `${nameBase}·${ext.threadId.slice(0, 6)}`,
      dir: dirLabel,
      uuid: ext.threadId,
      flags: [],
      archived: false,
      resumeText: 'continue',
      agent: ext.provider,
      chatEnabled: false,
      promptModules: [],
    },
    running,
    sleeping: false,
    atPrompt: null,
    waitingFor: null, // external sessions are observed, never driven — we do not read their menus
    state: 'external',
    lifecycleError: null,
    // Not launched by this machine: there is no recipe to compare, so nothing is unmeasured either.
    staleUnknown: null,
    model: prettyModel(ext.lastModel),
    modelId: ext.lastModel,
    effort: null,
    // A discovered thread is observed, not driven: nobody asked its runtime which account it is on.
    account: null,
    planLimits: null,
    profileView: null,
    profileName: ext.profile ?? null,
    costUsd: null,
    contextLabel: tokens,
    context: {
      text: tokens === '-' ? null : tokens,
      usedTokens: ext.usedTokens,
      limitTokens: null,
      percent: null,
      rawLimitTokens: null,
      window: null,
    },
    uptimeText: '—',
    uptimeSeconds: null,
    createdAt: null,
    tmux: null, // observed, not stitchmux's: no tmux target of ours to declare
    lastMessage: ext.lastMessage,
    // A discovered session is read-only: nothing here hooks its turns, so when its current one
    // began is simply not knowable. Null is that answer, and `state` keeps saying whether it is
    // working.
    turnStartedAt: null,
    ongoing: null,
    stale: [],
    // A thread stitchmux does not manage exchanges no letters through it, which is a fact rather
    // than a gap: zero here means none, and it is the same shape a managed row carries.
    letters: NO_LETTERS,
    lastActivityMs: ext.lastActivityMs,
  };
}

const recentlyActive = (ms: number | null): boolean =>
  ms !== null && Date.now() - ms < RECENT_ACTIVITY_MS;

/** Every session as the dashboard shows it. Unordered: the order belongs to the tree. */
export function buildItems(
  managed: readonly ListRow[],
  discovered: readonly ExternalSession[],
  host: string,
  projects: ProjectNames = new Map(),
): FleetItem[] {
  const managedItems = managed.map(
    (row): FleetItem => ({
      key: managedSessionKey(row.session, host),
      row,
      project: projectOfDir(row.session.dir, projects),
      profileName: profileNameOf(row),
      profileLabel: row.profileView?.label ?? profileNameOf(row),
      external: false,
      ext: null,
      status: deriveStatus({
        running: row.running,
        isWorking:
          row.state === 'working' ||
          row.state === 'compacting' ||
          recentlyActive(row.lastActivityMs),
        lastMessage: row.lastMessage,
        blocked: row.state === 'blocked',
        archived: row.session.archived,
        sleeping: row.sleeping,
        atPrompt: row.atPrompt,
        ongoing: ongoingLabel(row.ongoing),
      }),
      activityText: row.lastActivityMs !== null ? fmtAge(row.lastActivityMs) : null,
    }),
  );
  const externalItems = discovered.map(
    (ext): FleetItem => ({
      key: externalSelectionKey(ext),
      row: externalToRow(ext),
      project: projectOfDir(ext.dir ?? 'directory unknown', projects),
      profileName: ext.profile ?? 'default',
      profileLabel: ext.profile ?? 'default',
      external: true,
      ext,
      status: deriveStatus({
        running: ext.writerEvidence === 'observed',
        isWorking:
          ext.writerEvidence === 'observed' && recentlyActive(ext.lastActivityMs),
        lastMessage: ext.lastMessage,
      }),
      activityText: ext.lastActivityMs === null ? null : fmtAge(ext.lastActivityMs),
    }),
  );
  return [...managedItems, ...externalItems];
}
