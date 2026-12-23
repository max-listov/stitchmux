import { launchStaleReasons } from '../agent/launch/launchStamp.ts';
import { readLaunchStamp } from '../session/status.ts';
import type { MachineConfig, Session } from '../types.ts';
import { promptInvocation } from '../util/env.ts';

/** What a restart would change, per session, for the launch it was measured on. */
const restartCache = new Map<
  string,
  {
    readonly launch: number | null;
    readonly atMs: number;
    readonly answer: RestartAnswer;
  }
>();
type RestartAnswer = ReturnType<typeof launchStaleReasons>;

/**
 * What a restart would change, measured again once the last answer is older than `maxAgeMs`.
 *
 * It takes building the whole launch and reading everything it reads, and it changes when somebody
 * edits a rule or a setting. A caller that asks once gets it measured; a screen that asks every
 * second and a half says how late it may be. Another launch is always another answer.
 */
export function restartAnswer(
  m: MachineConfig,
  s: Session,
  maxAgeMs: number,
): RestartAnswer {
  const stamp = readLaunchStamp(s.name);
  const launch = stamp?.ts ?? null;
  const known = restartCache.get(s.name);
  const atMs = Date.now();
  if (known?.launch === launch && atMs - known.atMs < maxAgeMs) return known.answer;
  const answer = launchStaleReasons(stamp, s, m, promptInvocation());
  restartCache.set(s.name, { launch, atMs, answer });
  return answer;
}
