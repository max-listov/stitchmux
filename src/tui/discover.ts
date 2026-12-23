import { ExternalInventoryJsonSchema } from '../external/sessionSchema.ts';
import type { ExternalSession } from '../types.ts';
import { SELF_ARGV_NO_ENV_FILE, selfExecEnv } from '../util/env.ts';
import { run } from '../util/spawn.ts';

/** Longer than a pass over a large machine takes; past it the pass is reported as failed. */
const SCAN_TIMEOUT_MS = 120_000;

/** Every session running outside stitchmux, as `stitchmux external --json` answers in a process of
 *  its own. */
export async function scanExternal(signal: AbortSignal): Promise<ExternalSession[]> {
  const result = await run([...SELF_ARGV_NO_ENV_FILE, 'external', '--json'], {
    env: selfExecEnv(),
    timeoutMs: SCAN_TIMEOUT_MS,
    signal,
  });
  if (result.timedOut === true) throw new Error('no answer in time');
  if (result.code !== 0)
    throw new Error(
      result.stderr.trim().split('\n').at(-1) || `exit code ${result.code}`,
    );
  return ExternalInventoryJsonSchema.parse(JSON.parse(result.stdout)).sessions;
}
