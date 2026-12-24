import { AppError } from 'stitchkit/contract';
import { refusals } from '../../control/schema/refusals.ts';
import { delegationStopped } from '../../delegation/stopRecord.ts';
import { recordRuntimeDiagnostic } from '../../runtime/diagnostics.ts';
import { ManagedRuntimeExit } from '../../runtime/exit.ts';
import { registrationVerdict } from '../../runtime/registrationGuard.ts';
import { managedRuntimeRoot, nativeOwnerLockPath } from '../../runtime/status.ts';
import { privateRuntimeDirectory } from '../../runtime/store.ts';
import { nativeRuntimeWake } from '../../runtime/wake.ts';
import { loadSessions } from '../../session/registry.ts';
import { ownerShouldSleep } from '../../session/sleep/store.ts';
import { writeLaunchStamp } from '../../session/status.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { promptInvocation } from '../../util/env.ts';
import { withLock } from '../../util/lock.ts';
import { log } from '../../util/log.ts';
import { clipUtf8, sanitizeRuntimeErrorMessage } from '../../util/redactText.ts';
import { verifySessionProfile } from '../claude/namedProfiles.ts';
import { computeStamp } from '../launch/launchStamp.ts';
import { AntigravityOwner, isRetryableAntigravityResumeTimeout } from './owner.ts';

const ANTIGRAVITY_FATAL_CAUSES: readonly [RegExp, string][] = [
  [
    /\bAF_INET6\b|enforce_kernel_ipv6_support/i,
    'host kernel IPv6 support is unavailable (AF_INET6)',
  ],
  [
    /page-size\.cc/i,
    'unsupported host page size (arm64 >4KiB pages are unsupported by agy)',
  ],
  [
    /python-socks is required/i,
    'SOCKS proxy configured but python-socks is missing (check proxy environment)',
  ],
  [/\bSUBSCRIPTION_REQUIRED\b/i, 'Antigravity subscription is required for this account'],
  [
    /No browser is available here/i,
    'no browser available for interactive OAuth; sign in before launching',
  ],
];

function collectErrorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
    if (current instanceof Error) {
      if (current.message) parts.push(current.message);
      current = current.cause;
    } else if (typeof current === 'string') {
      parts.push(current);
      break;
    } else {
      break;
    }
  }
  return parts.join('\n');
}

/**
 * Recognize well-known fatal `agy` startup/runtime failures and return a concise, secret-free
 * operator diagnostic, or `null` when the error does not match a known failure signature.
 */
export function classifyAntigravityRuntimeCause(error: unknown): string | null {
  const text = collectErrorText(error);
  if (text.length === 0) return null;
  for (const [pattern, cause] of ANTIGRAVITY_FATAL_CAUSES) {
    if (pattern.test(text)) return cause;
  }
  return null;
}

const ANTIGRAVITY_TRANSIENT_OPEN_RE =
  /The ACP agent offers no model option\b|\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\b|no such host|i\/o timeout/i;

/**
 * Whether an `AntigravityOwner.open()` failure while resuming an already-admitted session reflects
 * a transient offline/bootstrap condition rather than a permanent configuration or auth refusal.
 *
 * When the host starts or restarts offline, `agy acp` cannot fetch its cloud model catalog and
 * omits the ACP `model` config option (`The ACP agent offers no model option`). Treating that as a
 * retryable `ManagedRuntimeExit` lets the supervisor back off and recover automatically once
 * connectivity returns instead of writing a permanent terminal lifecycle block.
 */
export function isTransientAntigravityOpenFailure(error: unknown): boolean {
  if (AppError.is(error) && error.code in refusals.definitions) return false;
  if (classifyAntigravityRuntimeCause(error) !== null) return false;
  if (isRetryableAntigravityResumeTimeout(error)) return true;
  const text = collectErrorText(error);
  if (text.length === 0) return false;
  return ANTIGRAVITY_TRANSIENT_OPEN_RE.test(text);
}

const SIGN_IN_REFUSED_RE = /\bAuthentication required\b/i;
/** How long a resumed session goes on asking before a missing sign-in is taken as final. */
export const SIGN_IN_GRACE_MS = 180_000;
const signInRefusedSince = new Map<string, number>();
const signInKey = (session: Pick<Session, 'name' | 'registrationGeneration'>) =>
  `${session.name}/${session.registrationGeneration ?? ''}`;

/**
 * Whether a resume that was refused for want of a sign-in is worth another try.
 *
 * After a restart of the machine `agy` starts before the network and the keychain are there, cannot
 * renew the sign-in it has, and answers with the words of a person who never signed in. The two are
 * told apart by time: a sign-in that is there works again within the grace.
 */
export function signInMayYetReturn(
  session: Pick<Session, 'name' | 'registrationGeneration'>,
  error: unknown,
  now = Date.now(),
): boolean {
  if (!SIGN_IN_REFUSED_RE.test(collectErrorText(error))) return false;
  const key = signInKey(session);
  const since = signInRefusedSince.get(key) ?? now;
  signInRefusedSince.set(key, since);
  if (now - since < SIGN_IN_GRACE_MS) return true;
  signInRefusedSince.delete(key);
  return false;
}

/**
 * Build a concise, secret-scrubbed operator-facing lifecycle error message for an Antigravity
 * runtime crash while preserving the `stitchmux logs <name>` pointer for full diagnostics.
 */
export function formatAntigravityRuntimeFailure(
  sessionName: string,
  error: unknown,
): string {
  if (AppError.is(error) && error.code in refusals.definitions) {
    return `Antigravity runtime refused: ${error.message}`;
  }
  const classified = classifyAntigravityRuntimeCause(error);
  const brief = clipUtf8(
    classified ?? sanitizeRuntimeErrorMessage(error, ''),
    160,
    true,
  ).text;
  if (brief.length > 0) {
    return `Antigravity runtime failed: ${brief} (run \`stitchmux logs ${sessionName}\` for details)`;
  }
  return `Antigravity runtime failed; run \`stitchmux logs ${sessionName}\` for the cause`;
}

/**
 * The pane process that owns one Antigravity ACP conversation.
 *
 * Mirrors the other native owners (`runClaudeNativeProcess`, `runCustomProcess`): holds
 * `owner.lock`, promotes the real provider `nativeSession.id` on first admission, writes the
 * launch stamp, and exits non-zero if the ACP worker dies so the supervisor can heal and resume it.
 */
export async function runAntigravityProcess(
  m: MachineConfig,
  initial: Session,
  promote?: (session: Session) => Promise<Session>,
): Promise<void> {
  if (delegationStopped(m, initial)) throw new Error('Delegated work has ended');
  verifySessionProfile(m, initial);
  const root = managedRuntimeRoot(m, initial);
  privateRuntimeDirectory(root);
  await withLock(
    nativeOwnerLockPath(m, initial),
    async () => {
      if (!initial.registrationGeneration)
        throw new Error('Antigravity runtime requires a managed registration');
      if (initial.nativeSession && initial.nativeSession.runtime !== 'antigravity')
        throw new Error('Antigravity continuation identity differs');
      const abort = new AbortController();
      const wake = nativeRuntimeWake(m, initial, abort.signal);
      const stop = () => abort.abort();
      const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
      for (const signal of signals) process.once(signal, stop);
      const owner = new AntigravityOwner(m, initial, (error) =>
        recordRuntimeDiagnostic(m, initial.name, 'antigravity-runtime', error),
      );
      let admitted = false;
      try {
        await owner.open(abort.signal);
        if (abort.signal.aborted) return;
        const session = promote ? await promote(owner.identity) : owner.identity;
        admitted = true;
        signInRefusedSince.delete(signInKey(initial));
        writeLaunchStamp(session.name, computeStamp(session, m, promptInvocation()));
        while (!abort.signal.aborted) {
          if (ownerShouldSleep(m, owner.identity) || delegationStopped(m, owner.identity))
            break;
          if (wake.changed()) {
            const current = loadSessions(m).find((row) => row.name === session.name);
            const verdict = registrationVerdict(current, owner.identity);
            if (verdict === 'ended') break;
            if (verdict === 'changed')
              throw new Error(
                'Antigravity registration changed while its writer was alive',
              );
          }
          const failure = owner.failed;
          if (failure !== null) throw failure;
          await owner.tick();
          await wake.wait();
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        await recordRuntimeDiagnostic(m, initial.name, 'antigravity-runtime', error);
        const formatted = formatAntigravityRuntimeFailure(initial.name, error);
        if (
          !admitted &&
          promote === undefined &&
          initial.nativeSession?.runtime === 'antigravity' &&
          (isTransientAntigravityOpenFailure(error) || signInMayYetReturn(initial, error))
        ) {
          log.warn({
            msg: 'managed Antigravity runtime temporarily unavailable on resume; retrying with backoff',
            name: initial.name,
            err: formatted,
          });
          throw new ManagedRuntimeExit(formatted, { cause: error });
        }
        log.error({ msg: 'managed Antigravity runtime failed', name: initial.name });
        // A StitchMux refusal is written for the operator and carries the action; native errors
        // surface a concise, secret-scrubbed summary alongside the full log pointer.
        throw new Error(formatted, { cause: error });
      } finally {
        wake.close();
        try {
          await owner.close();
        } finally {
          for (const signal of signals) process.removeListener(signal, stop);
        }
      }
    },
    'native runtime owner',
  );
}
