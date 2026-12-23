import type { Writer } from '../agent/claude/writers.ts';
import { providerFor } from '../agent/index.ts';
import {
  adoptCodexExternal,
  adoptSession,
  forkAdopt,
  forkCodexExternal,
  LiveWritersError,
  takeoverAdopt,
  takeoverCodexExternal,
} from '../session/adopt.ts';
import {
  type AdoptAntigravityResult,
  adoptAntigravityExternal,
  takeoverAntigravityExternal,
} from '../session/adoptAntigravity.ts';
import { stopSessionHost } from '../session/host.ts';
import { usesDirectSessionHost } from '../session/hostKind.ts';
import { removeRegisteredSession } from '../session/lifecycle.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import { capturePane, sendKeysLiteral, sendKeysNamed } from '../tmux/tmux.ts';
import type { AgentKind, ExternalSession, MachineConfig, Session } from '../types.ts';
import { stripAnsi } from '../util/ansi.ts';
import { SELF_ARGV, SELF_ARGV_NO_ENV_FILE, selfExecEnv } from '../util/env.ts';
import { run, runDetached } from '../util/spawn.ts';

/** Poll the pane until the agent's interactive UI is drawn, or the time is up: what is attached to is
 *  a session that is ready, not a blank pane that is still starting. */
async function waitReady(
  m: MachineConfig,
  session: Session,
  timeoutMs = 6000,
): Promise<void> {
  const provider = providerFor(session);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const scan = provider.scanPane(await capturePane(m, session.name, 30));
      if (scan.ready) return; // UI drawn (ready covers both idle-booted and working)
    } catch {
      // session not up yet — keep polling
    }
    await Bun.sleep(200);
  }
}

// Silent fleet actions for the TUI — the same low-level ops the CLI commands wrap, but
// WITHOUT console output (which would corrupt the Ink render). The TUI refreshes via the
// poll after calling these.

/** Longer than a cold start takes; past it the reader is told instead of left with a spinner. */
const COMMAND_TIMEOUT_MS = 180_000;

/** How an action ended, in a line for the reader. */
export interface Outcome {
  readonly ok: boolean;
  readonly text: string;
}

/**
 * Run one of stitchmux's own commands and answer with the line it ended on.
 *
 * As a process of its own rather than a call: these commands print their progress, which would land
 * in the middle of the drawn screen, and a wake or a start keeps the thread busy enough to freeze it.
 */
export async function runCommand(
  verb: 'new' | 'start' | 'sleep' | 'pin' | 'unpin',
  name: string,
  ...rest: readonly string[]
): Promise<Outcome> {
  const result = await run([...SELF_ARGV_NO_ENV_FILE, verb, name, ...rest], {
    env: selfExecEnv(),
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const last = (text: string): string | undefined =>
    stripAnsi(text).trim().split('\n').at(-1)?.trim() || undefined;
  if (result.timedOut === true)
    return { ok: false, text: `${verb} ${name}: no answer in time` };
  return result.code === 0
    ? { ok: true, text: last(result.stdout) ?? `${verb} ${name}: done` }
    : {
        ok: false,
        text: last(result.stderr) ?? last(result.stdout) ?? `${verb} ${name} failed`,
      };
}

/** Run the command that brings a session up, and wait until there is something drawn to open. */
async function untilDrawn(m: MachineConfig, name: string, command: Promise<Outcome>) {
  const outcome = await command;
  if (!outcome.ok) return outcome;
  const session = findSession(loadSessions(m), name);
  if (session !== undefined && !usesDirectSessionHost(m, session))
    await waitReady(m, session);
  return outcome;
}

/** Wake a sleeping session or start a stopped one, up to the point where it can be opened. */
export const bringUpSession = (m: MachineConfig, name: string): Promise<Outcome> =>
  untilDrawn(m, name, runCommand('start', name));

/** Register a new session and start it, up to the point where it can be opened. */
export const createSession = (
  m: MachineConfig,
  name: string,
  dir: string,
  agent: AgentKind,
): Promise<Outcome> =>
  untilDrawn(m, name, runCommand('new', name, dir, '--agent', agent));

export async function stopSession(m: MachineConfig, name: string): Promise<void> {
  await stopSessionHost(m, name);
}

/** Restart EVERY session on this machine (TUI `R`). Hands the sweep to the same detached driver the
 *  CLI uses, so it survives this TUI exiting and never blocks the render loop; the fleet poll shows
 *  the wave of stopped → idle transitions as it walks the list. */
export function restartAllSessions(): void {
  runDetached([...SELF_ARGV, '_restart-all-worker']);
}

export async function restartSession(m: MachineConfig, name: string): Promise<void> {
  await stopSessionHost(m, name);
  // detached worker outlives the kill, waits, relaunches (same path as `stitchmux restart`)
  runDetached([...SELF_ARGV, '_restart-worker', name]);
}

/** The same removal as `stitchmux rm`; the provider's history stays on disk. */
export async function removeSessionFully(m: MachineConfig, name: string): Promise<void> {
  await removeRegisteredSession(m, name);
}

/** Send a chat message into a running session's pane — type the literal text, let readline
 *  drain it, then a separate Enter to submit (the same flow as `stitchmux send`). Agent-neutral:
 *  Claude/Codex receive it as if typed (slash-commands work, queued if the agent is busy).
 *  Returns false when the pane isn't live (e.g. a stopped or external session). */
export async function sendMessage(
  m: MachineConfig,
  name: string,
  text: string,
): Promise<boolean> {
  const body = text.trim();
  if (body === '') return false;
  const ok = await sendKeysLiteral(m, name, body);
  if (!ok) return false;
  await Bun.sleep(150); // let the agent's readline drain the literal text before Enter (race)
  await sendKeysNamed(m, name, 'Enter');
  return true;
}

/** Outcome of an adopt attempt from the TUI: adopted cleanly, or blocked by live writers
 *  (the caller then offers fork/takeover), or failed. */
export type OwnershipResult =
  { ok: true; name: string } | { ok: false; writers: Writer[] | null; error: string };

export interface ExternalActionDependencies {
  adoptAntigravity?: typeof adoptAntigravityExternal;
  takeoverAntigravity?: typeof takeoverAntigravityExternal;
  adoptCodex?: typeof adoptCodexExternal;
  forkCodex?: typeof forkCodexExternal;
  takeoverCodex?: typeof takeoverCodexExternal;
  adoptClaude?: typeof adoptSession;
  forkClaude?: typeof forkAdopt;
  takeoverClaude?: typeof takeoverAdopt;
}

function mapAntigravityWriters(
  writers: AdoptAntigravityResult['writers'],
): Writer[] | null {
  if (!writers || writers.length === 0) return null;
  return writers.map((w) => ({
    pid: w.pid ?? 0,
    kind: w.kind === 'desktop' ? 'desktop' : w.kind === 'self' ? 'self' : 'cli',
    command: w.command ?? w.kind,
  }));
}

/** Try a COLD adopt of an external (discovered) session. Live writers → no side effects,
 *  returns them so the UI can ask fork-or-takeover. Silent (TUI refreshes via poll). */
export async function adoptExternal(
  m: MachineConfig,
  ext: ExternalSession,
  deps: ExternalActionDependencies = {},
): Promise<OwnershipResult> {
  try {
    if (!ext.dir)
      return { ok: false, writers: null, error: 'external session has no persisted cwd' };
    switch (ext.provider) {
      case 'antigravity': {
        const result = await (deps.adoptAntigravity ?? adoptAntigravityExternal)(
          m,
          ext.threadId,
          undefined,
          {
            ...(ext.profile === undefined ? {} : { profile: ext.profile }),
            chatEnabled: true,
            allowAutoRename: true,
          },
        );
        if (result.ok && result.session) return { ok: true, name: result.session.name };
        return {
          ok: false,
          writers: mapAntigravityWriters(result.writers),
          error: result.error ?? result.code ?? 'Antigravity adoption failed',
        };
      }
      case 'codex':
        return {
          ok: true,
          name: await (deps.adoptCodex ?? adoptCodexExternal)(m, ext.threadId),
        };
      case 'claude':
        return {
          ok: true,
          name: await (deps.adoptClaude ?? adoptSession)(m, ext.dir, ext.threadId),
        };
      default:
        return {
          ok: false,
          writers: null,
          error: `external adoption is unsupported for provider '${ext.provider}'`,
        };
    }
  } catch (e) {
    if (e instanceof LiveWritersError)
      return { ok: false, writers: e.writers, error: e.message };
    return {
      ok: false,
      writers: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Provider-native fork into a new managed identity. */
export async function forkAdoptExternal(
  m: MachineConfig,
  ext: ExternalSession,
  deps: ExternalActionDependencies = {},
): Promise<OwnershipResult> {
  try {
    switch (ext.provider) {
      case 'antigravity':
        return {
          ok: false,
          writers: null,
          error: 'Antigravity does not support non-conflicting conversation fork',
        };
      case 'codex':
        return {
          ok: true,
          name: await (deps.forkCodex ?? forkCodexExternal)(m, ext.threadId),
        };
      case 'claude':
        return {
          ok: true,
          name: await (deps.forkClaude ?? forkAdopt)(m, ext.threadId),
        };
      default:
        return {
          ok: false,
          writers: null,
          error: `external fork is unsupported for provider '${ext.provider}'`,
        };
    }
  } catch (error) {
    return {
      ok: false,
      writers: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Takeover-adopt a freshly revalidated dedicated writer. */
export async function takeoverExternal(
  m: MachineConfig,
  ext: ExternalSession,
  deps: ExternalActionDependencies = {},
): Promise<OwnershipResult> {
  try {
    if (!ext.dir)
      return { ok: false, writers: null, error: 'external session has no persisted cwd' };
    switch (ext.provider) {
      case 'antigravity': {
        const pid = ext.writerRuntime?.pid;
        const startTime = ext.writerRuntime?.startTime;
        if (pid === null || pid === undefined || pid <= 1) {
          return {
            ok: false,
            writers: null,
            error: 'Antigravity writer PID is not positively identified',
          };
        }
        if (startTime === null || startTime === undefined || startTime === '') {
          return {
            ok: false,
            writers: null,
            error: 'Antigravity writer startTime is not positively identified',
          };
        }
        const result = await (deps.takeoverAntigravity ?? takeoverAntigravityExternal)(
          m,
          ext.threadId,
          pid,
          undefined,
          {
            ...(ext.profile === undefined ? {} : { profile: ext.profile }),
            chatEnabled: true,
            allowAutoRename: true,
            confirmWriterStartTime: startTime,
            requireStartTimeMatch: true,
          },
        );
        if (result.ok && result.session) return { ok: true, name: result.session.name };
        return {
          ok: false,
          writers: mapAntigravityWriters(result.writers),
          error: result.error ?? result.code ?? 'Antigravity takeover failed',
        };
      }
      case 'codex': {
        const pid = ext.writerRuntime?.pid;
        if (pid === null || pid === undefined) {
          return {
            ok: false,
            writers: null,
            error: 'Codex writer PID is not positively identified',
          };
        }
        return {
          ok: true,
          name: await (deps.takeoverCodex ?? takeoverCodexExternal)(m, ext.threadId, pid),
        };
      }
      case 'claude':
        return {
          ok: true,
          name: await (deps.takeoverClaude ?? takeoverAdopt)(m, ext.dir, ext.threadId),
        };
      default:
        return {
          ok: false,
          writers: null,
          error: `external takeover is unsupported for provider '${ext.provider}'`,
        };
    }
  } catch (error) {
    return {
      ok: false,
      writers: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
