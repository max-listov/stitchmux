import type { MachineConfig } from '../types.ts';
import { probeAntigravity } from './probeAntigravity.ts';
import { probeClaude } from './probeClaude.ts';
import { probeCodex } from './probeCodex.ts';
import type { ProbeOutcome, ProbeTarget } from './probeEnv.ts';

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
