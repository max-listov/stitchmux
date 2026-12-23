import { existsSync, statSync } from 'node:fs';
import type { ChatPaneState } from '../chat/holdKind.ts';
import type { ReportedTurn } from '../chat/turnState.ts';
import { rcName } from '../config/machine.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { nativeProvider } from '../runtime/provider.ts';
import { conversationSeen } from '../session/conversationSeen.ts';
import type {
  AgentKind,
  ContextInfo,
  MachineConfig,
  Session,
  TranscriptMessage,
} from '../types.ts';
import { MtimeCache } from '../util/mtimeCache.ts';
import { readFirstLine, readTailUntil } from '../util/readLines.ts';
import { claudeProvider } from './claude/index.ts';
import { subagentFile } from './claude/subagent.ts';
import { contextMark } from './claude/transcript.ts';
import { codexProvider } from './codex/index.ts';
import type { HistorySearch } from './historySearch.ts';
import type { LaunchInput } from './launch/launchInputs.ts';
import type { MenuSettleState, MenuSettleStep } from './menuSettle.ts';
import {
  messageActivityMs,
  readTailActivity,
  type TailActivity,
} from './transcript/activity.ts';
import {
  readTranscriptFile,
  type TranscriptRead,
  unavailableTranscript,
} from './transcript/transcriptRead.ts';
import type { ParseSource, TurnRule } from './transcript/turns.ts';

// Format sniff lives in its own light module (normalize-only deps) so the public library seam can
// re-export it without pulling in the full providers; re-exported here to keep the existing name.

/** Live status scraped from a rendered pane (pure: text → status). The MODEL is NOT here — it's
 *  conversation metadata read from jsonl (source of truth), not a live pane signal. */
export interface PaneScan {
  ready: boolean; // the agent's interactive UI is drawn (booted) — restart waitReady gates on this
  /** What this ONE rendered frame proves. `indeterminate` is a drawn frame with no positive work
   *  marker, but also no structural proof of an idle turn boundary. */
  state: 'working' | 'idle' | 'indeterminate';
  /** Short title of the blocking menu the pane is sitting at, else null. A session at a menu is not
   *  idle: it cannot act until a human (or the machine's policy) answers, and calling that state
   *  "idle" is how six sessions once came back from a restart dead while the fleet read healthy. */
  atPrompt: string | null;
  contextLabel: string; // human, "-" if none
  context: ContextInfo; // structured
}

export interface ChatPaneInspection {
  state: ChatPaneState;
  /** Stable, user-facing reason persisted in the recipient's chat hold. */
  reason: string;
}

/**
 * One agent CLI = one provider. It owns EVERYTHING agent-specific: how to launch
 * (`buildArgv`/`launchEnv`), where the conversation history lives (`historyFile`),
 * how to normalize that history (`parse`/`usedTokens`), and how to read the live pane
 * (`scanPane`). The core (run/list/lifecycle/TUI) only ever talks to this interface,
 * so a 3rd/4th agent is a new folder under src/agent/<id>/ — nothing in core changes.
 */
export interface AgentProvider {
  id: AgentKind;
  /** Deterministic configuration checks performed before any registry/tmux mutation. */
  preflight(m: MachineConfig, profile?: Session['profile']): void | Promise<void>;
  // launch — `cli` is how the injected prompt should tell the agent to invoke stitchmux
  // (bare shim when installed, else absolute; see env.promptInvocation)
  buildArgv(s: Session, m: MachineConfig, cli: string, historyPresent: boolean): string[];
  /** The environment for the spawned agent. Takes the SESSION, not just its name, because the
   *  environment is a declared recipe (`envFile`) rather than whatever the supervisor happened to
   *  inherit — see agent/launch/sessionEnv.ts for why that distinction had to become explicit. */
  launchEnv(m: MachineConfig, session: Session): Record<string, string>;
  /** The stitchmux-controlled environment variable NAMES this launch injects — never their values.
   *  It exists so the launch stamp can see the one part of the recipe that is deliberately NOT in
   *  argv: a secret must not be an argument. Names are enough to answer "would relaunching give this
   *  session something it does not have", which is the only question the stamp asks. */
  launchEnvKeys(m: MachineConfig): readonly string[];
  /**
   * The EXTERNAL files this agent reads at startup and never re-reads — its global rule set, its MCP
   * configuration. They shape the session exactly as argv does, but they live outside it, so the
   * launch stamp could not see them: a fleet-wide rule change once left every session running
   * yesterday's rules behind a clean RESTART column.
   *
   * Provider-owned because the locations are agent-specific and the core must not learn them. The
   * core only asks "what did this launch read, and what is it now".
   */
  launchInputs(s: Session, m: MachineConfig): readonly LaunchInput[];
  // history / resume
  historyFile(s: Session, m: MachineConfig): string | null;
  /** The same conversation found somewhere OTHER than where this session expects it — used only
   *  when the expected file is missing, to tell "the history moved" apart from "first launch".
   *  Optional: an agent whose history location cannot drift does not implement it. */
  findHistoryElsewhere?(s: Session, m: MachineConfig): HistorySearch;
  // Some agents (Claude) silently FORK a conversation to a new uuid (e.g. out-of-context
  // continuation) — this reports where the conversation lives NOW, or null if unmoved.
  // Optional: agents whose session ids are actually stable don't implement it.
  detectFork?(
    s: Session,
    m: MachineConfig,
    rcTitle: string,
    takenUuids: ReadonlySet<string>,
  ): string | null;
  // transcript (raw JSONL → shared contract). endLine bounds the upper edge of the window
  // for backward pagination; omit to parse through the end of the file. `baseLine` is the absolute
  // line number of `lines[0]`: the array may be a WINDOW of the file rather than all of it, and
  // every `seq` this returns is a cursor the caller can hand back to `--cursor`.
  // `source` names the file the lines came from, for what lives BESIDE it — Claude keeps the
  // transcripts of spawned agents next to the session file, and the `Agent` call reads them.
  parse(
    lines: string[],
    startLine: number,
    textLimit?: number,
    endLine?: number,
    baseLine?: number,
    source?: ParseSource,
  ): TranscriptMessage[];
  /** Where this runtime's history says a turn begins. Absent: it says nothing of turns. */
  readonly turns?: TurnRule;
  usedTokens(lines: string[]): number | null;
  // The conversation's CURRENT model, read from history (source of truth), or null if not yet
  // written / undetectable. Raw id (e.g. "claude-fable-5"); display formatting is prettyModel's job.
  lastModel(lines: string[]): string | null;
  // live pane status
  scanPane(paneText: string): PaneScan;
  /** What the live process says of its own turn, for a runtime that says it. Null: it says nothing
   *  that can be trusted now, and the pane, the hooks and the conversation decide. */
  reportedTurn?(s: Session, m: MachineConfig, nowMs?: number): ReportedTurn | null;
  // Claude shows BLOCKING menus at startup (folder trust, and on `--resume` of a large session the
  // "Resume from summary?" picker); an unattended launch strands there. Given the state of the
  // answer so far and the current visible screen, say what the supervisor may do next: wait, press
  // ONE key, or stop. Pure: state + text + config → step. The caller captures, presses and waits for
  // the key to render. Optional: agents without such menus omit it.
  settleMenu?(state: MenuSettleState, paneText: string, m: MachineConfig): MenuSettleStep;
  // Inter-agent chat is a structured provider-owned pane verdict. A bool cannot distinguish a
  // blocking menu from a running turn, an occupied composer or a half-painted/unknown frame; those
  // states have different wait semantics and different hold explanations. Styled capture is kept so
  // providers can distinguish real input from dim placeholders. Missing capability means fail closed.
  inspectChatPane?(styledPaneText: string): ChatPaneInspection;
  /** A program that keeps text typed into a running turn in a queue of its own, and the keys that
   *  make it read that queue now. Absent: it has no such queue, or no way to say so. */
  sendQueued?: { waiting(paneText: string): boolean; readonly keys: readonly string[] };
  /** Codex has no lifecycle hook at turn start, so wait must observe the exact injected user record
   * before an older assistant record can count as this turn's completion. */
  chatPickup?: 'transcript';
}

const native = {
  opencode: nativeProvider('opencode'),
  custom: nativeProvider('custom'),
  antigravity: nativeProvider('antigravity'),
};

/** Chosen when asked, not at load: a provider reads sessions and through them comes back to this module. */
export function getProvider(agent: AgentKind): AgentProvider {
  if (agent === 'claude') return claudeProvider;
  return agent === 'codex' ? codexProvider : native[agent];
}

/**
 * The provider that serves this exact session, which is not decided by agent kind alone.
 *
 * A Claude session in the native execution mode has no pane of its own and no conversation JSONL at
 * its registry uuid. Handing it the interactive provider would arm four things against a session
 * they cannot describe: the pane scanner, the menu answerer, the transcript reader, and — worst —
 * fork detection, which starts from a file that does not exist and would adopt an unrelated
 * conversation, permanently mismatching the session's identity.
 *
 * Only that one pair is redirected. Codex in app-server mode keeps its own provider, because its
 * transcript and pane are real; the other native runtimes were never in this registry's pane path.
 */
export function providerFor(session: Session): AgentProvider {
  if (session.agent === 'claude' && hasNativeRuntime(session))
    return nativeProvider('claude');
  return getProvider(session.agent);
}

export function supportsManagedInput(session: Session): boolean {
  return hasNativeRuntime(session) || providerFor(session).inspectChatPane !== undefined;
}

// ── IO + windowing (shared; adapters stay pure transforms) ───────────────────

/** Resolve managed storage through its runtime provider, then use the shared line reader. */
export function readTranscript(
  session: Session,
  m: MachineConfig,
  opts: {
    tail: number;
    cursor?: number;
    before?: number;
    limit?: number;
    textLimit?: number;
    /** A spawned agent's transcript instead of the session's own, by the id its call carries. */
    agent?: string;
  },
): TranscriptRead {
  const provider = providerFor(session);
  const path = provider.historyFile(session, m);
  if (opts.agent === undefined) return readTranscriptFile(path, provider, opts);
  // Only Claude writes spawned agents beside the session; for any other runtime the answer is
  // "there is no such file", said as such rather than as a missing-file error.
  if (provider.id !== 'claude' || path === null)
    return unavailableTranscript(
      provider.id,
      path ?? '',
      'this runtime keeps no agent transcripts',
    );
  const agentPath = subagentFile(path, opts.agent);
  if (agentPath === null)
    return unavailableTranscript(
      provider.id,
      path,
      'agent id is not one this runtime issues',
    );
  return readTranscriptFile(agentPath, provider, opts);
}

// mtime-keyed caches: skip the tail-read + JSON parse when the transcript hasn't moved, and (just
// as important) return a STABLE message reference so the memo downstream can bail out. An idle
// fleet thus does ZERO transcript reads/parses per poll — only a statSync per file.
const lastTailCache = new MtimeCache<TailActivity>();
const contextMarkCache = new MtimeCache<ContextMark>();

function lastTail(session: Session, m: MachineConfig): TailActivity | null {
  const provider = providerFor(session);
  const path = provider.historyFile(session, m);
  if (!path) return null;
  return lastTailCache.get(path, () =>
    readTailActivity(path, provider.parse, undefined, provider.lastModel),
  );
}

/** What the end of a session's transcript says, as one answer. */
export interface SessionTail {
  readonly lastMessage: TranscriptMessage | null;
  readonly turnMessage: TranscriptMessage | null;
  readonly activityMs: number | null;
  readonly turnActivityMs: number | null;
  readonly modelId: string | null;
}

/** The fields the functions below answer one at a time, for a reader that needs them all: finding
 *  a Codex transcript walks its whole sessions tree, and asked per field it is walked per field. */
export function sessionTail(session: Session, m: MachineConfig): SessionTail {
  const tail = lastTail(session, m);
  return {
    lastMessage: tail?.lastMessage ?? null,
    turnMessage: tail?.lastConversationMessage ?? null,
    activityMs: tail?.lastActivityMs ?? null,
    turnActivityMs: turnActivityOf(tail, session, m),
    modelId: tail?.lastModel ?? null,
  };
}

function turnActivityOf(
  tail: TailActivity | null,
  session: Session,
  m: MachineConfig,
): number | null {
  if (!tail?.lastConversationMessage) return null;
  if (messageActivityMs(tail.lastConversationMessage) === null)
    return transcriptMtimeMs(session, m);
  return tail.lastActivityMs;
}

/** The single most-recent parsed message — for `list --json` lastMessage and monitoring `step`.
 *  Tail-read: seq is window-relative here (display value, not a cursor). */
export function lastTranscriptMessage(
  session: Session,
  m: MachineConfig,
): TranscriptMessage | null {
  return lastTail(session, m)?.lastMessage ?? null;
}

/** The most-recent real conversation message (excluding runtime task-notifications and local
 *  slash-command harness wrappers such as `/clear`) — used for turn-boundary evidence. */
export function lastTurnMessage(
  session: Session,
  m: MachineConfig,
): TranscriptMessage | null {
  return lastTail(session, m)?.lastConversationMessage ?? null;
}

/** When the conversation last had a real message/step (epoch ms from the transcript's own record
 *  timestamp, never bare file mtime). Unaffected by provider bookkeeping lines appended on resume,
 *  reconnect or background sync. null when there is no dated conversation message yet. */
export function lastActivityMs(session: Session, m: MachineConfig): number | null {
  return lastTail(session, m)?.lastActivityMs ?? null;
}

/**
 * Active-turn transcript activity timestamp (epoch ms) for `lastSignOfLife` / `turnState`.
 *
 * Uses the latest real conversation record's own timestamp (`tail.lastActivityMs`), falling back
 * to raw file mtime ONLY when the newest real conversation record carries no timestamp of its own.
 * Background non-turn bookkeeping appends (`data-flow-records`, `file-history-snapshot`,
 * `bridge-session`, `cost-state`, `custom-title`, system records of subtype `local_command`) and local slash-command
 * wrappers (`/clear`) never produce or advance this signal.
 */
export function transcriptTurnActivityMs(
  session: Session,
  m: MachineConfig,
): number | null {
  return turnActivityOf(lastTail(session, m), session, m);
}

/** When the transcript file itself was last modified on disk (epoch ms). Kept separate from
 *  user-facing `lastActivityMs` and turn-liveness `transcriptTurnActivityMs` so raw filesystem
 *  bookkeeping writes cannot impersonate conversation turns. */
export function transcriptMtimeMs(session: Session, m: MachineConfig): number | null {
  const provider = providerFor(session);
  const path = provider.historyFile(session, m);
  if (!path || !existsSync(path)) return null;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** Usage rides every assistant turn, so the newest one is a few records back — the window is a
 *  ceiling for the pathological case, not the expected read. It is bounded in bytes too
 *  (readTailUntil), because a line cap alone bounds nothing on transcripts with huge records. */
const USED_TOKENS_WINDOW = 2000;

/** The tokens of the newest answer; no answer to measure because nothing was answered yet
 *  (`empty`) or a compaction came after it (`compacted`); null when the record does not say. */
export type ContextMark = number | 'empty' | 'compacted' | null;

/** What the conversation file says about the context: the answer where no status line does. */
export function sessionContextMark(session: Session, m: MachineConfig): ContextMark {
  const provider = providerFor(session);
  const path = provider.historyFile(session, m);
  if (!path) return null;
  // Claude writes the file with the first message. One that has been seen and is gone is not that.
  if (session.agent === 'claude' && !existsSync(path))
    return conversationSeen(session.name, session.uuid) ? null : 'empty';
  return contextMarkCache.get(path, () => {
    if (session.agent !== 'claude')
      return provider.usedTokens(
        readTailUntil(
          path,
          USED_TOKENS_WINDOW,
          (lines) => provider.usedTokens(lines) !== null,
        ),
      );
    const lines = readTailUntil(
      path,
      USED_TOKENS_WINDOW,
      (read) => contextMark(read) !== null,
    );
    const mark = contextMark(lines);
    if (mark !== null) return mark;
    // Only a window that reaches the first record can say that there is no answer at all.
    const whole = lines.length < USED_TOKENS_WINDOW && lines[0] === readFirstLine(path);
    return whole && lines.length > 0 ? 'empty' : null;
  });
}

/** The session's current model as a RAW id (from jsonl, the source of truth) — the model banner
 *  no longer comes from the statusline whitelist, so a new family is never dropped. null when the
 *  history has no assistant turn yet. Format for display with prettyModel. */
export function sessionModel(session: Session, m: MachineConfig): string | null {
  // Share the already-cached tail read (`lastTail`) so observation and monitoring never read and
  // decode the same 512 KiB–4 MiB transcript window twice on an mtime change.
  return lastTail(session, m)?.lastModel ?? null;
}

/** Where the session's conversation lives NOW, if the agent forked it away from the
 *  pinned uuid (see AgentProvider.detectFork) — null when unmoved or not detectable.
 *  `all` = every managed session, so another session's pinned uuid is never claimed. */
export function forkedUuid(
  session: Session,
  m: MachineConfig,
  all: Session[],
): string | null {
  const provider = providerFor(session);
  if (!provider.detectFork) return null;
  const taken = new Set(all.filter((x) => x.name !== session.name).map((x) => x.uuid));
  return provider.detectFork(session, m, rcName(m, session.name), taken);
}
