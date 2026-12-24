import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { selectAntigravityProfile } from '../agent/antigravity/namedProfiles.ts';
import { selectClaudeProfile } from '../agent/claude/namedProfiles.ts';
import { providerFor } from '../agent/index.ts';
import { initialMenuSettle } from '../agent/menuSettle.ts';
import { AgentKindSchema, SESSION_NAME_RE } from '../chat/identitySchema.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { routeFor } from '../fleet/address.ts';
import { forwardIfRemote } from '../fleet/forward.ts';
import { hasNativeRuntime, RUNTIME_MODES } from '../runtime/modes.ts';
import { createManagedSession } from '../session/create.ts';
import { readLifecycleBlockForSession } from '../session/lifecycleBlocks.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import { capturePaneScreen } from '../tmux/tmux.ts';
import type { MachineConfig, Session } from '../types.ts';
import { errnoCode } from '../util/errno.ts';
import { log } from '../util/log.ts';
import { isOneOf } from '../util/oneOf.ts';
import { usageLine } from './help.ts';
import { cmdWait } from './wait.ts';

/** How long an interactive Claude session may take to be ready for messages, folder-trust question
 *  included. Longer than the supervisor's own watch for startup menus. */
const READY_TIMEOUT_SEC = 60;
/** A question counts when two looks this far apart see it. */
const QUESTION_LOOK_MS = 1_000;
/** Extra transport headroom over the remote readiness wait so a healthy create is never cut off
 *  as an unknown transport timeout before the remote command reports its own verdict. */
const REMOTE_TIMEOUT_MARGIN_SEC = 30;
/** Wire command timeout ceiling (3600s) minus transport headroom. */
export const MAX_REMOTE_NEW_TIMEOUT_SEC = 3_600 - REMOTE_TIMEOUT_MARGIN_SEC;

export interface NewCommandOpts {
  router?: boolean;
  agent?: string;
  envFile?: string;
  profile?: string;
  runtime?: string;
  timeoutSec?: number;
}

/** Transport deadline for a forwarded `new`. Floors at 90s so small `--timeout` values still cover
 *  native runtime bootstrap (`codexCorrelationTimeoutMs` + preflight + RTT). */
export function remoteNewTimeoutMs(timeoutSec?: number): number {
  return (
    (Math.max(timeoutSec ?? READY_TIMEOUT_SEC, READY_TIMEOUT_SEC) +
      REMOTE_TIMEOUT_MARGIN_SEC) *
    1_000
  );
}

/** Build the forwarded `new` argv tail after `<session>`. Value flags use `--flag=value` so values
 *  beginning with `-` (e.g. `--env-file=--weird`, `--profile=-h`) or empty strings cannot be
 *  misparsed as options, help flags, or empty transport tokens on the target host. */
export function buildRemoteNewArgs(
  dir: string,
  flags: readonly string[],
  opts: NewCommandOpts,
): string[] {
  return [
    dir,
    ...(opts.agent === undefined ? [] : [`--agent=${opts.agent}`]),
    ...(opts.runtime === undefined ? [] : [`--runtime=${opts.runtime}`]),
    ...(opts.profile === undefined ? [] : [`--profile=${opts.profile}`]),
    ...(opts.envFile === undefined ? [] : [`--env-file=${opts.envFile}`]),
    ...(opts.router === true ? ['--router'] : []),
    ...(opts.timeoutSec === undefined ? [] : [`--timeout=${opts.timeoutSec}`]),
    ...(flags.length > 0 ? ['--', ...flags] : []),
  ];
}

/**
 * Register a new managed session and start it (locally, or on another fleet machine when given
 * `<machine>:<name>`). Flags after `--` are stored verbatim as an array (e.g.
 * `stitchmux new cc-x /dir -- --model claude-opus-4-8[1m]`).
 */
export async function cmdNew(
  name: string | undefined,
  dir: string | undefined,
  flags: string[],
  opts: NewCommandOpts = {},
): Promise<number> {
  if (!name || !dir) {
    console.error(usageLine('new'));
    return 1;
  }
  const m = loadMachineConfig();
  const route = routeFor(name, m);
  if (route.kind === 'error') {
    console.error(route.message);
    return 1;
  }
  const sessionName = route.session;
  // Validate before forwarding as well as locally: a leading `-` after stripping `<machine>:` would
  // otherwise arrive on the target host as a CLI flag (`--help`, `-h`, `--router`, `--`).
  if (!SESSION_NAME_RE.test(sessionName) || sessionName.startsWith('-')) {
    console.error(
      `invalid session name '${sessionName}': must not start with '-' or contain '|', whitespace, '#' or ':'`,
    );
    return 1;
  }
  if (route.kind === 'remote') {
    if (!isAbsolute(dir)) {
      console.error(
        `new ${name}: '${dir}' is not an absolute path — pass an absolute directory path on ${route.machine}`,
      );
      return 1;
    }
    if (opts.timeoutSec !== undefined && opts.timeoutSec > MAX_REMOTE_NEW_TIMEOUT_SEC) {
      console.error(
        `new ${name}: --timeout ${opts.timeoutSec}s exceeds the remote transport limit (max ${MAX_REMOTE_NEW_TIMEOUT_SEC}s for 3600s hop budget)`,
      );
      return 1;
    }
    const fwd = await forwardIfRemote(name, 'new', buildRemoteNewArgs(dir, flags, opts), {
      m,
      timeoutMs: remoteNewTimeoutMs(opts.timeoutSec),
    });
    if (fwd.done) return fwd.code;
  }
  const abs = resolve(dir);
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT') {
      console.error(`dir not found on ${m.rcPrefix}: ${abs}`);
    } else if (code === 'ENOTDIR') {
      console.error(`not a directory on ${m.rcPrefix}: ${abs}`);
    } else {
      console.error(
        `cannot access dir on ${m.rcPrefix}: ${abs} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return 1;
  }
  if (!isDir) {
    console.error(`not a directory on ${m.rcPrefix}: ${abs}`);
    return 1;
  }
  try {
    // --router: this session carries the router protocol module and, since it drives stitchmux chat,
    // has chat enabled. Just DATA (a module key + a bool), resolved to live code at launch.
    const router = opts.router === true;
    const agent = AgentKindSchema.parse(opts.agent ?? 'claude');
    const { runtime } = opts;
    if (runtime !== undefined && !isOneOf(RUNTIME_MODES, runtime))
      throw new Error(`${agent} has no ${runtime} runtime`);
    const session = await createManagedSession(m, {
      name: sessionName,
      dir: abs,
      agent,
      flags,
      router,
      ...(runtime === undefined ? {} : { runtime }),
      ...(opts.envFile === undefined ? {} : { envFile: opts.envFile }),
      ...(opts.profile === undefined
        ? {}
        : {
            profile:
              agent === 'antigravity'
                ? selectAntigravityProfile(m, opts.profile)
                : selectClaudeProfile(m, agent, opts.profile),
          }),
    });
    log.info({
      msg: 'session registered',
      name: sessionName,
      dir: abs,
      uuid: session.uuid,
    });
    const display =
      session.profile === undefined
        ? session
        : { ...session, profile: session.profile.name };
    console.log(`added: ${JSON.stringify(display)}`);
    // Registered and started is not ready: a fresh interactive Claude asks whether it may trust the
    // folder before it can take a message. The creator asked for a session to work with, so the
    // command returns when that is true — and says why when it is not, rather than leaving a
    // question nobody is looking at.
    if (agent === 'claude' && !hasNativeRuntime(session))
      return await untilReady(m, sessionName, opts.timeoutSec ?? READY_TIMEOUT_SEC);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  return 0;
}

/**
 * What the session asks before it can work, when the answer is the person's: the supervisor answers
 * only some questions of a starting agent. Null once there is nothing to answer.
 */
async function questionForPerson(
  m: MachineConfig,
  session: Session,
  until: number,
): Promise<string | null> {
  const provider = providerFor(session);
  let seen: string | null = null;
  while (Date.now() < until) {
    const screen = await capturePaneScreen(m, session.name).catch(() => null);
    if (screen === null) return null;
    const { ready, atPrompt } = provider.scanPane(screen);
    if (ready && atPrompt === null) return null;
    const step = provider.settleMenu?.(initialMenuSettle, screen, m);
    const question = step?.action.act === 'press' ? null : atPrompt;
    if (question !== null && question === seen) return question;
    seen = question;
    await Bun.sleep(QUESTION_LOOK_MS);
  }
  return null;
}

/** Wait for the new session to be between turns; exit 2 with the reason when it is not in time. */
async function untilReady(
  m: MachineConfig,
  name: string,
  timeoutSec: number,
): Promise<number> {
  const deadline = Date.now() + timeoutSec * 1_000;
  const created = findSession(loadSessions(m), name);
  const question =
    created === undefined ? null : await questionForPerson(m, created, deadline);
  if (question !== null) {
    console.error(
      `${name} is created and waits for your answer: ${question}. Open it with: stitchmux attach ${name}`,
    );
    return 2;
  }
  const left = Math.max(1, Math.ceil((deadline - Date.now()) / 1_000));
  const code = await cmdWait([name, '--timeout', String(left)]);
  if (code === 0) return 0;
  // `wait` has already said what it saw — which menu the session is at, or that it is not running.
  // 1 is an answer it gave at once; only 2 means the time ran out.
  const session = findSession(loadSessions(m), name);
  // The question the session is stuck on, when it is stuck on one: a person reading this needs the
  // question, not only the fact that time ran out.
  if (session !== undefined) {
    const screen = await capturePaneScreen(m, name).catch(() => '');
    const waitingOn = providerFor(session).scanPane(screen).atPrompt;
    if (waitingOn !== null) console.error(`${name} is waiting on: ${waitingOn}`);
  }
  const block = session === undefined ? null : readLifecycleBlockForSession(m, session);
  console.error(
    block === null
      ? code === 2
        ? `${name} is registered but was not ready within ${timeoutSec}s — see \`stitchmux list\` for what it is waiting on`
        : `${name} is registered but not running — see \`stitchmux list\``
      : `${name} is registered but blocked: ${block.error}`,
  );
  return 2;
}
