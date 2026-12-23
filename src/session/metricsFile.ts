import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { STATUS_DIR } from '../config/paths.ts';
import type { RateLimitsReport, RateLimitWindow } from '../runtime/rateLimitsReport.ts';
import { atomicWrite } from '../util/atomic.ts';
import { isRecord } from '../util/record.ts';

/**
 * The status-line metrics file, and nothing else in the module graph.
 *
 * This is the hottest path this tool has: Claude Code runs `statusLine` on every transcript event,
 * per session — measured at 29 renders a minute across seven sessions. What the command does is
 * write six numbers; what it COST was 135 ms of CPU a call, and only 55 ms of that was parsing the
 * bundle. The rest was evaluating the module graph it reached for those six numbers: `zod` alone
 * costs ~39 ms to evaluate, and `session/status.ts` — which imports zod, the agent barrel, chat
 * types and launch stamps — costs ~97 ms before a single line runs.
 *
 * So the file's reader and writer live here, in a leaf that imports two functions from `node:fs`
 * and one path. Validation is by hand for the same reason: a schema library on this path is a
 * dependency evaluated thirty times a minute to check six fields. `session/status.ts` re-exports
 * these under the same names — one implementation, one format, one place that knows the shape.
 */

export interface MetricsStatus {
  ts: number;
  /**
   * What the last response was answered over: the input, cache-written and cache-read tokens of
   * `context_window.current_usage`; null before a session's first response.
   *
   * Not `used_percentage`: Claude counts that against the window it compacts at, which may be
   * narrower than the `context_window_size` beside it, so the two do not multiply into tokens.
   */
  usedTokens: number | null;
  /** context_window.context_window_size */
  contextSizeTokens: number | null;
  /** model.display_name (or model.id fallback when display_name is absent) */
  model: string | null;
  /** model.id as reported by Claude Code statusLine JSON; optional for backwards compatibility with
   *  existing records written before this field existed. */
  modelId?: string | null;
  /** effort.level: what the session is set to; null when the model takes no effort. */
  effort?: string | null;
  costUsd: number | null;
  /** How often the agent asks for this line, counted where it is already writing. */
  renders: number;
  /** Start of the window `renders` covers, rolled forward so the rate describes recent behaviour. */
  rendersSince: number;
  /**
   * The plan windows Claude last reported, with the time of the render that carried them.
   *
   * Claude puts `rate_limits` in the status-line JSON only after the first model response of a
   * session, so a render without them says nothing about the plan — it must not erase what an
   * earlier one reported, and it must not refresh its time either. Null = never reported.
   */
  rateLimits: RateLimitsReport | null;
}

/** How full a window is, as the whole percent a reader sees; a count over the window is 100. */
export const windowPercent = (used: number, limit: number): number =>
  Math.min(100, Math.round((used / limit) * 100));

const safe = (name: string): string => name.replace(/[^\w.-]/g, '_');
export const metricsPath = (name: string): string =>
  `${STATUS_DIR}/${safe(name)}.metrics.json`;

const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const stringOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

function readWindow(value: unknown): RateLimitWindow | null {
  if (!isRecord(value)) return null;
  const pct = numberOrNull(value.pct);
  return pct === null ? null : { pct, resetsAt: numberOrNull(value.resetsAt) };
}

function readRateLimits(value: unknown): RateLimitsReport | null {
  if (!isRecord(value)) return null;
  const at = numberOrNull(value.at);
  if (at === null) return null;
  const fiveHour = readWindow(value.fiveHour);
  const sevenDay = readWindow(value.sevenDay);
  return fiveHour === null && sevenDay === null ? null : { at, fiveHour, sevenDay };
}

/**
 * Read the record, or null when there is not one this reader can trust.
 *
 * The two counters are defaulted rather than required: records written before they existed carry
 * neither, and a missing count must read as "not measured yet" rather than as zero renders.
 */
export function readMetricsFile(name: string): MetricsStatus | null {
  const path = metricsPath(name);
  try {
    if (!existsSync(path)) return null;
    const row: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(row)) return null;
    if (typeof row.ts !== 'number' || !Number.isFinite(row.ts)) return null;
    return {
      ts: row.ts,
      usedTokens: numberOrNull(row.usedTokens),
      contextSizeTokens: numberOrNull(row.contextSizeTokens),
      model: stringOrNull(row.model),
      modelId: stringOrNull(row.modelId),
      effort: stringOrNull(row.effort),
      costUsd: numberOrNull(row.costUsd),
      renders: numberOrNull(row.renders) ?? 0,
      rendersSince: numberOrNull(row.rendersSince) ?? 0,
      rateLimits: readRateLimits(row.rateLimits),
    };
  } catch {
    return null;
  }
}

export async function writeMetricsFile(name: string, data: MetricsStatus): Promise<void> {
  mkdirSync(STATUS_DIR, { recursive: true });
  await atomicWrite(metricsPath(name), JSON.stringify(data));
}
