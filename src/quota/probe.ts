import type { MachineConfig } from '../types.ts';
import { probeAntigravity } from './probeAntigravity.ts';
import { probeClaude, profileAuthStatus } from './probeClaude.ts';
import { probeCodex } from './probeCodex.ts';
import type { ProbeOutcome, ProbeTarget } from './probeEnv.ts';

/**
 * One account's quota, asked of the vendor's own program or SDK.
 *
 * No token is read or sent by stitchmux: each vendor authenticates itself for the targeted PROFILE
 * (a Claude config directory, Codex home, or Antigravity data directory), so accounts with zero
 * running sessions remain as visible as active ones. Answers carry `source: 'probe'`.
 */

export type { AuthResult } from './probeClaude.ts';
export type { ProbeOutcome, ProbeTarget } from './probeEnv.ts';
export { probeAntigravity, probeClaude, probeCodex, profileAuthStatus };

export async function probe(
  m: MachineConfig,
  target: ProbeTarget,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  signal?.throwIfAborted();
  try {
    if (target.provider === 'claude') return await probeClaude(m, target, signal);
    if (target.provider === 'codex') return await probeCodex(m, target, signal);
    return await probeAntigravity(m, target, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 160) : 'probe failed',
    };
  }
}
