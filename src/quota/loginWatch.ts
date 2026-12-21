import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { z } from 'zod';
import { namedClaudeProfiles } from '../agent/claude/namedProfiles.ts';
import { claudeProfile } from '../agent/claude/profileRoot.ts';
import { buildEnvelope } from '../chat/compose.ts';
import { cliPrincipal, ownerTarget } from '../chat/identity.ts';
import { appendMessage } from '../chat/ledger.ts';
import { STATE_DIR } from '../config/paths.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { humanizeDuration } from '../util/duration.ts';
import { log } from '../util/log.ts';
import { discoverTargets, type QuotaTarget } from './discover.ts';
import { LOGIN_WARN_MS } from './loginFiles.ts';
import { readQuotaRecord } from './store.ts';

/**
 * What the owner is told about the logins sessions run on, and what happens when one comes back.
 *
 * A profile whose login ended stops every session under it with "Please run /login"; nothing else
 * says so, and sessions with mail waiting sat four days that way. The probe already learns it, so
 * this pass turns that knowledge into one letter per event — signed out, about to end, signed in
 * again — and, when the login is back, restarts the sessions that are still running on the dead
 * one: a running Claude process does not read the new login.
 *
 * Only profiles with sessions of this machine are watched: a sign-in nobody uses stops nothing.
 */

const NoticeSchema = z.object({
  /** The signed-out episode the owner was told about; null when none is open. */
  signedOutAt: z.string().nullable(),
  /** The login end the owner was warned about. */
  expiryWarnedFor: z.string().nullable(),
});
const NoticesSchema = z.record(z.string(), NoticeSchema);
type Notices = z.infer<typeof NoticesSchema>;

const NOTICES = `${STATE_DIR}/login-notices.json`;

function readNotices(): Notices {
  try {
    if (!existsSync(NOTICES)) return {};
    return NoticesSchema.parse(JSON.parse(readFileSync(NOTICES, 'utf8')));
  } catch {
    return {};
  }
}

async function writeNotices(notices: Notices): Promise<void> {
  mkdirSync(STATE_DIR, { recursive: true });
  await atomicWrite(NOTICES, JSON.stringify(notices));
}

/** A session as the restart decision sees it. */
export interface SessionRun {
  running: boolean;
  /** The resolved run-state (`working`, `idle`, `blocked` …). */
  state: string;
  sleeping: boolean;
}

export interface LoginWatchDeps {
  now?: number;
  /** Writes a letter to the owner. */
  tell?: (body: string) => void;
  /** How each session of the machine runs right now; asked only when a login comes back. */
  runs?: () => Promise<Map<string, SessionRun>>;
  restart?: (session: Session) => Promise<void>;
}

function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** The command that signs this profile in, on the machine it lives on. */
export function loginCommand(m: MachineConfig, home: string | null): string {
  if (home === null) return 'stitchmux profiles login --profile default';
  let named: string | undefined;
  try {
    named = namedClaudeProfiles(m).find(
      (p) => p.configDir !== null && samePath(p.configDir, home),
    )?.name;
  } catch {
    named = undefined; // an unreadable profile registry still leaves the vendor's own command
  }
  return named === undefined
    ? `CLAUDE_CONFIG_DIR=${home} claude auth login`
    : `stitchmux profiles login --profile ${named}`;
}

function describe(m: MachineConfig, target: QuotaTarget, label: string | null): string {
  const who = label === null ? '' : ` (${label})`;
  return `${m.rcPrefix}: Claude profile ${target.home ?? 'default'}${who}`;
}

/** The sessions of the profile that run on its own login (a token or a cloud key is not it). */
function profileSessions(m: MachineConfig, target: QuotaTarget, sessions: readonly Session[]) {
  const byName = new Map(sessions.map((s) => [s.name, s]));
  return target.sessions
    .map((name) => byName.get(name))
    .filter((s): s is Session => s !== undefined && !s.archived)
    .filter((s) => !claudeProfile(s, m).ownCredentials);
}

export async function watchLogins(
  m: MachineConfig,
  sessions: readonly Session[],
  deps: LoginWatchDeps = {},
): Promise<void> {
  const now = deps.now ?? Date.now();
  const tell =
    deps.tell ??
    ((body: string) =>
      appendMessage(m, buildEnvelope(cliPrincipal(m.rcPrefix), ownerTarget(), body)));
  const notices = readNotices();
  let changed = false;
  for (const target of discoverTargets(m, sessions, { scan: false })) {
    if (target.provider !== 'claude') continue;
    const affected = profileSessions(m, target, sessions);
    if (affected.length === 0) continue;
    const record = readQuotaRecord(target.key);
    if (record === null) continue;
    const notice = notices[target.key] ?? { signedOutAt: null, expiryWarnedFor: null };
    const names = affected.map((s) => s.name).join(', ');
    const what = describe(m, target, record.label);
    const command = loginCommand(m, target.home);

    if (record.signedOutAt !== null) {
      if (notice.signedOutAt !== record.signedOutAt) {
        tell(
          `${what} is signed out (${record.error ?? 'not signed in'}, since ${record.signedOutAt}) — ${affected.length} session(s) under it cannot work: ${names}. Sign in on ${m.rcPrefix}: ${command}. Its sessions are restarted once the login is back.`,
        );
        log.warn({ msg: 'login lost — owner told', profile: target.key, sessions: names });
        notices[target.key] = { ...notice, signedOutAt: record.signedOutAt };
        changed = true;
      }
      continue;
    }

    if (record.error === null && notice.signedOutAt !== null) {
      // Signed in again: the sessions still running were started on the login that ended.
      const runs = deps.runs === undefined ? new Map<string, SessionRun>() : await deps.runs();
      const restarted: string[] = [];
      const busy: string[] = [];
      for (const session of affected) {
        const run = runs.get(session.name);
        if (run === undefined || !run.running || run.sleeping) continue; // starts fresh when woken
        if (run.state === 'working') {
          busy.push(session.name);
          continue;
        }
        try {
          await deps.restart?.(session);
          restarted.push(session.name);
        } catch (error) {
          busy.push(session.name);
          log.warn({ msg: 'login back — restart failed', name: session.name, err: String(error) });
        }
      }
      const parts = [
        restarted.length === 0
          ? 'no running session needed a restart'
          : `restarted: ${restarted.join(', ')}`,
        ...(busy.length === 0
          ? []
          : [`not restarted, still working: ${busy.join(', ')} — restart them when they finish`]),
      ];
      tell(`${what} is signed in again; ${parts.join('; ')}.`);
      log.info({ msg: 'login back', profile: target.key, restarted, busy });
      notices[target.key] = { signedOutAt: null, expiryWarnedFor: null };
      changed = true;
      continue;
    }

    if (record.error === null && record.loginExpiresAt !== null) {
      const left = Date.parse(record.loginExpiresAt) - now;
      if (left <= LOGIN_WARN_MS && notice.expiryWarnedFor !== record.loginExpiresAt) {
        tell(
          `${what}: the login ends in ${humanizeDuration(left / 1000)} (${record.loginExpiresAt}); then its ${affected.length} session(s) stop working: ${names}. Sign in again before that on ${m.rcPrefix}: ${command}.`,
        );
        log.info({
          msg: 'login ending — owner told',
          profile: target.key,
          at: record.loginExpiresAt,
        });
        notices[target.key] = { ...notice, expiryWarnedFor: record.loginExpiresAt };
        changed = true;
      }
    }
  }
  if (changed) await writeNotices(notices);
}
