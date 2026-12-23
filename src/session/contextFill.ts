import { sessionContextMark } from '../agent/index.ts';
import { fmtTokens } from '../tui/format.ts';
import type { ContextInfo, MachineConfig, Session } from '../types.ts';
import { type MetricsStatus, windowPercent } from './metricsFile.ts';

/**
 * How full a terminal session's context is: the tokens of its last response, as its status line or
 * its transcript records them, of the model's whole window.
 *
 * `pane` is what the screen says, and the answer only where neither records any. A Claude screen
 * shows the user's own status line, and the percentage Claude gives it is of the window it compacts
 * at — a session of 188k tokens in a 1M window reads there as 47% when it compacts at 400k.
 */
export function sessionContext(
  s: Session,
  m: MachineConfig,
  metrics: MetricsStatus | null,
  pane: ContextInfo,
): ContextInfo {
  // A status line says 0 or nothing between a compaction or a /clear and the next answer.
  const stated = metrics?.usedTokens ?? 0;
  const used =
    stated > 0
      ? stated
      : s.agent === 'claude' || pane.text === null
        ? sessionContextMark(s, m)
        : null;
  if (used === null || used === 0) return pane;
  const limit = metrics?.contextSizeTokens ?? pane.limitTokens;
  if (typeof used === 'string')
    return {
      text: used,
      usedTokens: null,
      limitTokens: limit,
      percent: null,
      rawLimitTokens: null,
      window: null,
      fresh: used,
    };
  const percent = limit === null ? null : windowPercent(used, limit);
  return {
    text:
      limit === null
        ? fmtTokens(used)
        : `${fmtTokens(used)}/${fmtTokens(limit)} ${percent}%`,
    usedTokens: used,
    limitTokens: limit,
    percent,
    // Which ceiling a compaction policy sets is said by neither source: unknown, not guessed.
    rawLimitTokens: null,
    window: null,
  };
}
