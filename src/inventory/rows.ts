import { existsSync } from 'node:fs';
import type { PaneScan } from '../agent/index.ts';
import { providerFor, sessionTail } from '../agent/index.ts';
import { envFilePath } from '../agent/launch/launchInputs.ts';
import { localRows } from '../chat/fleetLog.ts';
import { loadLedger } from '../chat/ledger.ts';
import { NO_LETTERS, recordedLetters, type SessionLetters } from '../chat/letters.ts';
import {
  assistantEndedCurrentTurn,
  reportInForce,
  turnState,
} from '../chat/turnState.ts';
import { rcName } from '../config/machine.ts';
import { lastSignOfLife } from '../events/observe.ts';
import { paneWorkingSince } from '../events/paneActivity.ts';
import { loadOutboxAcked } from '../fleet/flush.ts';
import { loadOutbox } from '../fleet/outbox.ts';
import type { ModelReason } from '../monitoring/modelReasonSchema.ts';
import { currentMetrics, resolveSessionModel } from '../monitoring/project.ts';
import {
  type ProfileView,
  profileViews,
  sessionAccount,
  viewsBySession,
} from '../quota/view.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { PlanLimits } from '../runtime/planLimitsSchema.ts';
import type { NativeAccount } from '../runtime/projectionSchema.ts';
import { latestActivityMs, managedRuntimeView } from '../runtime/view.ts';
import { sessionContext } from '../session/contextFill.ts';
import { listDirectSupervisors } from '../session/directHost.ts';
import { hasTmuxHost, usesDirectSessionHost } from '../session/hostKind.ts';
import { readLifecycleBlockForSession } from '../session/lifecycleBlocks.ts';
import { readMetricsFile } from '../session/metricsFile.ts';
import { ongoingWork } from '../session/ongoing.ts';
import { refreshRuns } from '../session/ongoingRuns.ts';
import type { OngoingWork } from '../session/ongoingSchema.ts';
import { sessionProfileDirectory, sessionProfileName } from '../session/profileName.ts';
import { loadSessions } from '../session/registry.ts';
import { showsAsSleeping } from '../session/sleep/store.ts';
import {
  idleBoundaryMs,
  type LifecycleStatus,
  readLifecycle,
  readWaiting,
  resolveLiveState,
} from '../session/status.ts';
import { listAgentLiveness } from '../tmux/agentPane.ts';
import { capturePane, listSessionsCreated } from '../tmux/tmux.ts';
import type {
  ContextInfo,
  ListItem,
  MachineConfig,
  Session,
  SessionState,
  TranscriptMessage,
} from '../types.ts';
import { humanizeDuration } from '../util/duration.ts';
import { restartAnswer } from './restart.ts';

// Last pane scan per session — lets the TUI skip the `tmux capture-pane` FORK for rows that
// aren't visible (off-screen state is invisible anyway; it refreshes the moment it scrolls in).
// Keyed by session name; cleared when a session stops so a restart always re-captures.
const scanCache = new Map<string, PaneScan>();

/** One session's resolved status — the single data shape consumed by both the CLI
 *  (`cmdList`) and the live TUI. */
export interface ListRow {
  session: Session;
  running: boolean;
  sleeping: boolean;
  state: SessionState;
  lifecycleError: string | null;
  model: string | null;
  /** The model id exactly as the runtime reported it. `model` is its display label, and a label
   *  cannot answer who MADE the model: `prettyModel` strips the `claude-` prefix, so a family
   *  nobody has heard of yet ("Mythos 6") would lose its vendor. The raw id keeps it. */
  modelId: string | null;
  /** Why `model` is null, or null whenever `model` is known. Always populated by `buildRow`. */
  modelReason?: ModelReason | null;
  /** The effort a Claude session in a terminal is set to; null when it said nothing of it. */
  effort: string | null;
  /** Which account this session runs on and what it has spent, for the runtimes that report it. */
  account: NativeAccount | null;
  /** The account's plan windows, for the runtimes that report them. Null = never asked. */
  planLimits: PlanLimits | null;
  /** The profile this session runs under, awake or not, with its account and quota. Null for a
   *  session on its own credentials and for one out of service: neither is signed in as a profile. */
  profileView: ProfileView | null;
  /** What that profile is called; null when this machine has no name for its directory. */
  profileName: string | null;
  costUsd: number | null;
  contextLabel: string; // human CTX column
  context: ContextInfo; // structured, for --json
  uptimeText: string;
  uptimeSeconds: number | null;
  createdAt: string | null;
  tmux: ListItem['tmux'];
  lastMessage: TranscriptMessage | null;
  /** How many letters this session has exchanged, over the machine's whole record. */
  letters: SessionLetters;
  lastActivityMs: number | null; // timestamp of the last real conversation message/step (never bare file mtime)
  // What a restart WOULD change for this session ("chat" / "mode" / "modules" / "config").
  // Empty = up to date, or launched before stamping existed (unknown is never shown as stale).
  stale: string[];
  /** Why `stale` could not be computed for this reader (its recipe does not build), or null. */
  staleUnknown: string | null;
  /** When the turn that is running now began (ISO), or null. See `turnStartedAt` in the JSON
   *  contract for why it is an instant rather than an elapsed time. */
  turnStartedAt: string | null;
  /** What runs outside its turn; null when it is not running. */
  ongoing: OngoingWork | null;
  /** What blocking menu this session is sitting at, if any — it cannot act until that is answered. */
  atPrompt: string | null;
  /** The session this one is waiting for, while it waits. */
  waitingFor: string | null;
}

/** Build one row. For a running session: scrape the pane; if it surfaces no context,
 *  fall back to the USED size from the transcript (size is known with or without a
 *  statusline). For a stopped session: everything blank. Mirrors bash `cmd_list`. */
async function buildRow(
  m: MachineConfig,
  s: Session,
  startedAt: number | undefined,
  nowSec: number,
  shouldCapture: boolean,
  letters: ReadonlyMap<string, SessionLetters>,
  agentPane: string | null,
  hasTmux: boolean,
  profile: ProfileView | undefined,
  restartMaxAgeMs: number,
  observation?: { pane: string | null },
): Promise<ListRow> {
  const tail = sessionTail(s, m); // works running or stopped
  const { lastMessage, turnMessage, turnActivityMs } = tail;
  const native = hasNativeRuntime(s)
    ? managedRuntimeView(m, s, nowSec * 1000, startedAt)
    : null;
  const activity = latestActivityMs(tail.activityMs, native?.activity.atMs ?? null);
  const nativeAlive =
    native?.read.status === 'live' ||
    (native?.read.status === 'stale' && native.read.transient === true);
  if (startedAt === undefined && !nativeAlive) {
    scanCache.delete(s.name); // stopped → drop stale scan so a restart re-captures
    const block = readLifecycleBlockForSession(m, s);
    const sleeping = showsAsSleeping(m, s, false);
    const stoppedModel = resolveSessionModel({
      agent: s.agent,
      running: false,
      blocked: block !== null,
      native: native !== null,
      nativeModelId: null,
      transcriptModelId: null,
      turnActivityMs: null,
      metrics: null,
      startedAtSec: undefined,
    });
    return {
      session: s,
      running: false,
      sleeping,
      atPrompt: null, // a stopped session is not sitting at anything
      waitingFor: null, // nor waiting for anyone
      state: block ? 'blocked' : 'stopped',
      lifecycleError: block?.error ?? null,
      model: stoppedModel.displayModel,
      modelId: stoppedModel.modelId,
      modelReason: stoppedModel.modelReason,
      effort: null,
      account: null,
      planLimits: null,
      profileView: profile ?? null,
      profileName: sessionProfileName(m, s),
      costUsd: null,
      contextLabel: '-',
      context: {
        text: null,
        usedTokens: null,
        limitTokens: null,
        percent: null,
        rawLimitTokens: null,
        window: null,
      },
      uptimeText: '—',
      stale: [],
      staleUnknown: null,
      turnStartedAt: null, // a stopped session is not in a turn
      ongoing: null,
      uptimeSeconds: null,
      createdAt: null,
      tmux: null,
      lastMessage,
      letters: letters.get(s.name) ?? NO_LETTERS,
      lastActivityMs: activity,
    };
  }
  const provider = providerFor(s);
  // Capture the live pane only when this row is on screen (or has no scan yet); otherwise reuse the
  // last scan — one fewer fork per off-screen running session, every poll.
  const cached = scanCache.get(s.name);
  let scan: PaneScan;
  if (native !== null) {
    scan = native.scan;
  } else if (observation !== undefined || shouldCapture || !cached) {
    scan = provider.scanPane(
      observation === undefined
        ? hasTmux
          ? await capturePane(m, s.name, 30)
          : ''
        : (observation.pane ?? ''),
    );
    scanCache.set(s.name, scan);
  } else {
    scan = cached;
  }
  // Structured status (Claude hooks + statusLine tee) is authoritative when present; the pane is the
  // cold-start fallback. State: a positive pane "working" (esc to interrupt) always wins — it covers a
  // session already mid-turn when stitchmux (re)started, before a hook fired; else the hook lifecycle file;
  // else the pane. Context: `sessionContext`.
  const lifecycle = readLifecycle(s.name);
  const turnStartedMs = lifecycle?.state === 'working' ? lifecycle.ts : null;
  const paneWorking = scan.state === 'working';
  const aliveMs = lastSignOfLife(
    turnActivityMs,
    paneWorking ? nowSec * 1000 : paneWorkingSince(m, s.name),
    turnStartedMs,
    idleBoundaryMs(lifecycle),
  );
  const reported =
    native === null
      ? reportInForce(provider.reportedTurn?.(s, m) ?? null, lifecycle, nowSec * 1000)
      : null;
  const evidence = turnState({
    paneWorking,
    paneReady: provider.inspectChatPane === undefined ? true : scan.ready,
    atMenu: scan.atPrompt !== null,
    endedOnAssistantText: assistantEndedCurrentTurn(
      turnMessage,
      turnActivityMs,
      turnStartedMs,
    ),
    msSinceActivity: aliveMs === null ? null : nowSec * 1000 - aliveMs,
    reported,
  });
  const state: SessionState =
    native?.state ?? resolveLiveState(scan.state, lifecycle, evidence);
  const metrics = readMetricsFile(s.name);
  const context = sessionContext(s, m, metrics, scan.context);
  const uptimeSeconds = startedAt === undefined ? null : Math.floor(nowSec - startedAt);
  const restart = restartAnswer(m, s, restartMaxAgeMs);
  const plan = sessionAccount(native?.read ?? null, profile);
  const resolvedModel = resolveSessionModel({
    agent: s.agent,
    running: true,
    blocked: state === 'blocked',
    native: native !== null,
    nativeModelId: native?.read.snapshot?.nativeSelection?.model.model ?? null,
    transcriptModelId: tail.modelId,
    turnActivityMs,
    metrics,
    startedAtSec: startedAt,
  });
  return {
    session: s,
    running: true,
    sleeping: false,
    state,
    atPrompt: scan.atPrompt ?? reported?.question ?? null,
    waitingFor: readWaiting(s.name)?.target ?? null,
    lifecycleError: native?.lifecycleError ?? null,
    // Never scraped from a rendered statusline whitelist: see `resolveSessionModel`.
    model: resolvedModel.displayModel,
    modelId: resolvedModel.modelId,
    modelReason: resolvedModel.modelReason,
    effort:
      currentMetrics({
        agent: s.agent,
        native: native !== null,
        metrics,
        startedAtSec: startedAt,
      })?.effort ?? null,
    // Dropping a blocked session's account made a consumer's plan bar read as "no plan".
    account: plan.account,
    planLimits: plan.limits,
    profileView: profile ?? null,
    profileName: sessionProfileName(m, s),
    costUsd: native?.read.snapshot?.spend?.totalCostUsd ?? null,
    contextLabel: context.text ?? '-',
    context,
    uptimeText: uptimeSeconds === null ? '—' : humanizeDuration(uptimeSeconds),
    // A stopped session is never "stale": it will pick everything up whenever it next starts.
    stale: restart.reasons,
    staleUnknown: restart.unknown,
    turnStartedAt:
      native === null ? turnStartedAt(state, lifecycle) : native.turnStartedAt,
    ongoing: ongoingWork(m, s, startedAt, native?.read.snapshot ?? null),
    uptimeSeconds,
    createdAt: startedAt === undefined ? null : new Date(startedAt * 1000).toISOString(),
    // A session running without tmux (e.g., DirectSessionHost) has no tmux target to declare.
    tmux: hasTmux ? { socket: m.tmuxSocket ?? null, session: s.name, agentPane } : null,
    lastMessage,
    letters: letters.get(s.name) ?? NO_LETTERS,
    lastActivityMs: activity,
  };
}

/**
 * When the turn that is running now began — reported only when BOTH signals agree there IS one.
 *
 * The resolved state says whether the session is working; the lifecycle file is the only thing that
 * knows WHEN, and it is only talking about the current turn while it too says `working`. Bounded
 * turn evidence can close a stale working stamp after an interrupt without treating one negative
 * spinner frame as an ending.
 *
 * Null is also the honest answer for a turn nothing recorded the start of: a provider without turn
 * hooks, or a turn already under way when stitchmux started. `state` still says `working`, so "in a
 * turn, start unknown" stays distinguishable from "not in a turn".
 */
export function turnStartedAt(
  state: SessionState,
  lifecycle: LifecycleStatus | null,
): string | null {
  return state === 'working' && lifecycle?.state === 'working'
    ? new Date(lifecycle.ts).toISOString()
    : null;
}

/**
 * Archived (parked) sessions read as "archived" unless they are actually running — the run-state
 * (working/idle) is the more truthful signal then.
 *
 * Exported because the fleet map must reach the same verdict from a peer's JSON. It did not: it
 * printed the raw run-state, so a session someone had deliberately parked appeared as `stopped`,
 * which reads as a live session that is down and wants restarting. Fifty-five parked rows presented
 * that way is the difference between a map and a mess.
 */
export function rowStateLabel(
  state: string,
  running: boolean,
  archived: boolean,
  sleeping = false,
): string {
  if (archived && !running) return 'archived';
  if (sleeping && !running && state === 'stopped') return 'sleeping';
  return state;
}

/**
 * What the state column shows, for `list` and `fleet` alike.
 *
 * A session at a menu reads as `idle` to every other signal — the pane is still, no tool is running,
 * the agent is simply not there. It is the opposite of idle: it cannot proceed at all, so the menu is
 * what the column says. The two commands used to answer this differently (`prompt` in one, the menu
 * in the other) about the same session.
 */
export function stateCell(state: string, atPrompt: string | null): string {
  return atPrompt ?? state;
}

/** A session's declared env file, as the JSON contract reports it. Existence is checked HERE rather
 *  than trusted from the registry: the file is somebody's working file and can appear or vanish
 *  between launches, and "declared but not there" is the state worth seeing. */
export function envFileEntry(s: Session): { path: string; present: boolean } | null {
  const path = envFilePath(s);
  return path === null ? null : { path, present: existsSync(path) };
}

/**
 * The row every answer about a session is made of.
 *
 * Exported because the fleet slice reports the SAME sessions for this machine, and it used to build
 * its own copy with a hand-picked subset of the fields. Every field added since had to be added
 * twice, and until the second edit a peer's sessions read as "nothing to show" rather than "not
 * reported" — `waitingFor`, the context window, the last message and the plan limits each shipped
 * broken that way, and three of the four were found by a consumer rather than here.
 */
export function toListItem(m: MachineConfig, r: ListRow): ListItem {
  return {
    letters: r.letters,
    tmux: r.tmux,
    name: r.session.name,
    agent: r.session.agent,
    dir: r.session.dir,
    uuid: r.session.uuid,
    rc: rcName(m, r.session.name),
    running: r.running,
    archived: r.session.archived,
    sleeping: r.sleeping,
    pinned: r.session.pinned === true,
    state: r.state,
    atPrompt: r.atPrompt,
    waitingFor: r.waitingFor,
    lifecycleError: r.lifecycleError,
    model: r.model,
    modelId: r.modelId,
    modelReason: r.modelReason ?? null,
    ...(r.effort === null ? {} : { effort: r.effort }),
    account: r.account,
    planLimits: r.planLimits,
    costUsd: r.costUsd,
    context: r.context,
    uptime: { text: r.running ? r.uptimeText : null, seconds: r.uptimeSeconds },
    stale: r.stale,
    staleUnknown: r.staleUnknown,
    role: r.session.role ?? null,
    turnStartedAt: r.turnStartedAt,
    ...(r.ongoing === null ? {} : { ongoing: r.ongoing }),
    envFile: envFileEntry(r.session),
    ...(r.profileName === null ? {} : { profile: r.profileName }),
    ...(r.profileView?.label ? { profileLabel: r.profileView.label } : {}),
    createdAt: r.createdAt,
    lastMessage: r.lastMessage,
  };
}

/** The single data source for both the CLI table/JSON and the live TUI. `liveNames` (TUI only) =
 *  the session names whose pane should be freshly captured this tick (visible + selected); others
 *  reuse their cached scan. Omit it (CLI `list`) to capture every running session, as before. */
export async function collectRows(
  m: MachineConfig,
  opts?: {
    liveNames?: Set<string>;
    only?: string;
    /** How old the answer to "what would a restart change" may be; measured now when omitted. */
    restartMaxAgeMs?: number;
    observation?: {
      created: ReadonlyMap<string, number>;
      agentPanes: ReadonlyMap<string, string>;
      tmuxSessions?: ReadonlySet<string>;
      panes: ReadonlyMap<string, string | null>;
    };
  },
): Promise<ListRow[]> {
  let created: ReadonlyMap<string, number>;
  let agentPanes: ReadonlyMap<string, string>;
  let tmuxSessions: ReadonlySet<string> | undefined;
  if (opts?.observation) {
    created = opts.observation.created;
    agentPanes = opts.observation.agentPanes;
    tmuxSessions = opts.observation.tmuxSessions;
  } else {
    const [direct, tmux] = await Promise.all([
      listDirectSupervisors(m),
      hasTmuxHost(m)
        ? Promise.all([listSessionsCreated(m), listAgentLiveness(m)])
        : Promise.resolve([
            new Map<string, number>(),
            { agentPanes: new Map<string, string>() },
          ] as const),
    ]);
    const [tmuxCreated, { agentPanes: tmuxAgentPanes }] = tmux;
    const merged = new Map<string, number>(tmuxCreated);
    for (const [name, at] of direct.startedAt) {
      if (!merged.has(name)) merged.set(name, at);
    }
    created = merged;
    agentPanes = tmuxAgentPanes;
    tmuxSessions = new Set(tmuxCreated.keys());
  }
  await refreshRuns();
  const nowSec = Date.now() / 1000;
  // One session's row is built by the same code as the whole list: a second way to decide a
  // session's state would disagree with the first the day either changed.
  const registered = loadSessions(m);
  const sessions = registered.filter(
    (s) => opts?.only === undefined || s.name === opts.only,
  );
  // The profile each session runs under, built from EVERY registered session: a profile's window is
  // measured by whichever of its sessions spoke last, not by the one asked about.
  const views = profileViews(m, registered);
  const profiles = viewsBySession(views, registered, m);
  // An archived session has no part in what is measured of a profile, and is still called by its name.
  const byDirectory = new Map(
    views.map((view) => [`${view.provider}:${view.home}`, view]),
  );
  const profileOf = (s: Session) =>
    profiles.get(s.name) ??
    (s.archived
      ? byDirectory.get(`${s.agent}:${sessionProfileDirectory(m, s)}`)
      : undefined);
  const liveNames = opts?.liveNames;
  // One pass for the whole machine, from the same two sources `chat log` prints: the ledger for what
  // arrived and the outbox for what was sent. Per row it would be one pass per session.
  const ledger = loadLedger(m);
  const outbox = loadOutbox(m);
  const letters = recordedLetters(m.rcPrefix, [ledger, outbox], () =>
    localRows(m.rcPrefix, ledger, outbox, loadOutboxAcked(m)),
  );
  return Promise.all(
    sessions.map((s) => {
      const startedAt = created.get(s.name);
      const agentPane = agentPanes.get(s.name) ?? null;
      const hasTmux =
        tmuxSessions !== undefined
          ? tmuxSessions.has(s.name)
          : startedAt !== undefined &&
            (agentPane !== null || !usesDirectSessionHost(m, s));
      return buildRow(
        m,
        s,
        startedAt,
        nowSec,
        liveNames === undefined || liveNames.has(s.name),
        letters,
        agentPane,
        hasTmux,
        profileOf(s),
        opts?.restartMaxAgeMs ?? 0,
        opts?.observation === undefined
          ? undefined
          : { pane: opts.observation.panes.get(s.name) ?? null },
      );
    }),
  );
}
