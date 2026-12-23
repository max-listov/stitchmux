import { planLimitsStaleAfterMs, planWindowExpired } from '../runtime/planLimits.ts';
import type { PlanLimits, PlanWindow } from '../runtime/planLimitsSchema.ts';

/**
 * Two-phase, order-independent merging of plan-limit readings across `native`, `probe`, and
 * `statusline` sources for Claude, Codex, and Antigravity.
 *
 * Phase 1 combines authoritative readings (`native` and `probe`) newest-first while enforcing
 * monotonic usage (`max(percent)`) inside any active window bucket regardless of staleness age,
 * advancing cleanly to a strictly later `resetsAt` cycle, and backfilling missing keys (such as
 * per-model windows) while still fresh.
 *
 * Phase 2 applies passive `statusline` readings strictly as an upward or next-cycle live
 * accelerator: a stale or frozen status line with a lower percent in the same bucket never rolls
 * back an authoritative reading or steals `source`/`observedAt`.
 */

const age = (limits: PlanLimits): number => Date.parse(limits.observedAt);

/**
 * On a tie in time the runtime's own answer wins, then a vendor probe, then a passive status line:
 * a status line never overrides an authoritative probe or native reading at the same timestamp.
 */
const SOURCE_RANK: Record<PlanLimits['source'], number> = {
  native: 0,
  probe: 1,
  statusline: 2,
};

const ANSWER_RANK: Record<PlanLimits['answer'], number> = {
  known: 0,
  'no-plan-limit': 1,
  unpublished: 2,
};

/**
 * Reset timestamps for the same quota bucket can drift slightly across sources (`/usage` prints
 * minute precision, the SDK reports ISO microseconds, and `statusLine` sends epoch seconds). The
 * shortest real quota window across all providers is 5 hours (300 minutes), so 5 minutes cleanly
 * identifies the same bucket without ever conflating consecutive cycles.
 */
const WINDOW_BUCKET_TOLERANCE_MS = 5 * 60_000;

const parseReset = (window: PlanWindow): number | null => {
  if (window.resetsAt === null) return null;
  const parsed = Date.parse(window.resetsAt);
  return Number.isNaN(parsed) ? null : parsed;
};

const sameWindowBucket = (a: PlanWindow, b: PlanWindow): boolean => {
  if (a.key !== b.key) return false;
  const aReset = parseReset(a);
  const bReset = parseReset(b);
  return (
    aReset !== null &&
    bReset !== null &&
    Math.abs(aReset - bReset) <= WINDOW_BUCKET_TOLERANCE_MS
  );
};

function withWindowMetadata(winner: PlanWindow, fallback: PlanWindow): PlanWindow {
  if (
    (winner.label !== null || fallback.label === null) &&
    (winner.scope !== null || fallback.scope === null) &&
    (winner.windowMinutes !== null || fallback.windowMinutes === null)
  ) {
    return winner;
  }
  return {
    ...winner,
    label: winner.label ?? fallback.label,
    scope: winner.scope ?? fallback.scope,
    windowMinutes: winner.windowMinutes ?? fallback.windowMinutes,
  };
}

interface MergedWindowEntry {
  window: PlanWindow;
  observedAt: number;
  source: PlanLimits['source'];
  /** Latest timestamp at which a status line confirmed this active bucket. */
  confirmedAt: number | null;
}

const maxWindowPercent = (limits: PlanLimits): number => {
  let max = -1;
  for (const w of limits.windows) if (w.percent > max) max = w.percent;
  return max;
};

const windowsSignature = (limits: PlanLimits): string =>
  [...limits.windows]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(
      (w) =>
        `${w.key}|${w.percent}|${w.resetsAt ?? ''}|${w.windowMinutes ?? ''}|${w.label ?? ''}|${w.scope ?? ''}`,
    )
    .join(';');

/** Total deterministic tie-breaker so merging is strictly commutative on any equal-timestamp input. */
function compareTie(a: PlanLimits, b: PlanLimits): number {
  return (
    ANSWER_RANK[a.answer] - ANSWER_RANK[b.answer] ||
    (a.error === null ? 0 : 1) - (b.error === null ? 0 : 1) ||
    maxWindowPercent(b) - maxWindowPercent(a) ||
    (b.plan ?? '').localeCompare(a.plan ?? '') ||
    b.windows.length - a.windows.length ||
    windowsSignature(a).localeCompare(windowsSignature(b)) ||
    a.observedAt.localeCompare(b.observedAt) ||
    (a.error ?? '').localeCompare(b.error ?? '')
  );
}

const compareNewestFirst = (a: PlanLimits, b: PlanLimits): number =>
  age(b) - age(a) || SOURCE_RANK[a.source] - SOURCE_RANK[b.source] || compareTie(a, b);

const compareOldestFirst = (a: PlanLimits, b: PlanLimits): number =>
  age(a) - age(b) || -compareTie(a, b);

interface StatuslineWindowDecision {
  advance: boolean;
  sameActiveBucket: boolean;
}

function evaluateStatuslineWindow(
  cur: PlanWindow,
  curObservedAt: number,
  curSource: PlanLimits['source'],
  slW: PlanWindow,
  slAt: number,
): StatuslineWindowDecision {
  const curReset = parseReset(cur);
  const slReset = parseReset(slW);
  if (curReset !== null && slReset !== null) {
    if (sameWindowBucket(cur, slW)) {
      return { advance: slW.percent > cur.percent, sameActiveBucket: true };
    }
    return {
      advance: slReset > curReset + WINDOW_BUCKET_TOLERANCE_MS,
      sameActiveBucket: false,
    };
  }
  if (curReset !== null && slReset === null) {
    // A status line can only witness a post-reset null window if it was itself observed after `cur` ended.
    return { advance: planWindowExpired(cur, slAt), sameActiveBucket: false };
  }
  if (curReset === null && slReset !== null) {
    return {
      advance:
        slW.percent >= cur.percent ||
        slAt - curObservedAt > planLimitsStaleAfterMs(curSource),
      sameActiveBucket: false,
    };
  }
  return {
    advance:
      slW.percent > cur.percent ||
      (slAt - curObservedAt > planLimitsStaleAfterMs(curSource) &&
        slW.percent >= cur.percent),
    sameActiveBucket: false,
  };
}

function mergeAuthoritative(pool: readonly PlanLimits[]): {
  base: PlanLimits;
  at: number;
  plan: string | null;
  entries: Map<string, MergedWindowEntry>;
} {
  const sorted = [...pool].sort(compareNewestFirst);
  const [base] = sorted;
  if (base === undefined) throw new Error('nothing to merge');
  const at = age(base);
  let plan = base.plan;
  const entries = new Map<string, MergedWindowEntry>();
  for (const window of base.windows) {
    entries.set(window.key, {
      window,
      observedAt: at,
      source: base.source,
      confirmedAt: null,
    });
  }
  for (const other of sorted.slice(1)) {
    plan ??= other.plan;
    const otherAt = age(other);
    const withinStale = at - otherAt <= planLimitsStaleAfterMs(other.source);
    for (const cand of other.windows) {
      const existing = entries.get(cand.key);
      if (existing === undefined) {
        if (withinStale && !planWindowExpired(cand, at)) {
          entries.set(cand.key, {
            window: cand,
            observedAt: otherAt,
            source: other.source,
            confirmedAt: null,
          });
        }
        continue;
      }
      const cur = existing.window;
      const curReset = parseReset(cur);
      const candReset = parseReset(cand);
      if (curReset !== null && candReset !== null) {
        if (sameWindowBucket(cur, cand)) {
          // Preserve `cur.resetsAt`, so check whether `cur` itself is still active at `at`.
          if (!planWindowExpired(cur, at) && cand.percent > cur.percent) {
            existing.window = withWindowMetadata({ ...cur, percent: cand.percent }, cand);
          } else {
            existing.window = withWindowMetadata(cur, cand);
          }
        } else if (candReset > curReset + WINDOW_BUCKET_TOLERANCE_MS) {
          existing.window = withWindowMetadata(cand, cur);
          existing.observedAt = otherAt;
          existing.source = other.source;
        } else {
          existing.window = withWindowMetadata(cur, cand);
        }
      } else if (curReset !== null && candReset === null) {
        // If `other` observed a post-reset null window after `cur` already ended, accept the reset.
        if (planWindowExpired(cur, otherAt)) {
          existing.window = withWindowMetadata(cand, cur);
          existing.observedAt = otherAt;
          existing.source = other.source;
        } else {
          existing.window = withWindowMetadata(cur, cand);
        }
      } else if (curReset === null && candReset !== null) {
        if (!planWindowExpired(cand, at) && cand.percent > cur.percent) {
          existing.window = withWindowMetadata(cand, cur);
          existing.observedAt = otherAt;
          existing.source = other.source;
        } else {
          existing.window = withWindowMetadata(cur, cand);
        }
      } else if (otherAt === existing.observedAt && cand.percent > cur.percent) {
        existing.window = withWindowMetadata({ ...cur, percent: cand.percent }, cand);
      } else {
        existing.window = withWindowMetadata(cur, cand);
      }
    }
  }
  return { base, at, plan, entries };
}

function pruneCarryoverEntries(
  entries: Map<string, MergedWindowEntry>,
  finalAt: number,
  promoted: boolean,
): PlanWindow[] {
  const windows: PlanWindow[] = [];
  for (const entry of entries.values()) {
    if (promoted && entry.observedAt < finalAt) {
      const stillConfirmed =
        entry.confirmedAt !== null &&
        finalAt - entry.confirmedAt <= planLimitsStaleAfterMs('statusline');
      const withinOwnStale =
        finalAt - entry.observedAt <= planLimitsStaleAfterMs(entry.source);
      if (
        (!withinOwnStale && !stillConfirmed) ||
        planWindowExpired(entry.window, finalAt)
      ) {
        continue;
      }
    }
    windows.push(entry.window);
  }
  return windows.slice(0, 32);
}

function mergeStatuslineOnly(pool: readonly PlanLimits[]): PlanLimits {
  const sorted = [...pool].sort(compareOldestFirst);
  const [first] = sorted;
  if (first === undefined) throw new Error('nothing to merge');
  const firstAt = age(first);
  let observedAt = first.observedAt;
  let observedMs = firstAt;
  let plan = first.plan;
  const entries = new Map<string, MergedWindowEntry>();
  for (const w of first.windows) {
    entries.set(w.key, {
      window: w,
      observedAt: firstAt,
      source: 'statusline',
      confirmedAt: firstAt,
    });
  }
  for (const sl of sorted.slice(1)) {
    plan ??= sl.plan;
    const slAt = age(sl);
    const refNow = Math.max(observedMs, slAt);
    let advanced = false;
    for (const slW of sl.windows) {
      if (planWindowExpired(slW, refNow)) continue;
      const existing = entries.get(slW.key);
      if (existing === undefined) {
        entries.set(slW.key, {
          window: slW,
          observedAt: slAt,
          source: 'statusline',
          confirmedAt: slAt,
        });
        advanced = true;
        continue;
      }
      const decision = evaluateStatuslineWindow(
        existing.window,
        existing.observedAt,
        existing.source,
        slW,
        slAt,
      );
      if (decision.sameActiveBucket) {
        existing.confirmedAt = Math.max(existing.confirmedAt ?? -Infinity, slAt);
      }
      if (decision.advance) {
        existing.window = withWindowMetadata(slW, existing.window);
        existing.observedAt = slAt;
        existing.confirmedAt = slAt;
        advanced = true;
      }
    }
    if (advanced && slAt > observedMs) {
      observedMs = slAt;
      observedAt = sl.observedAt;
    }
  }
  return {
    ...first,
    plan,
    observedAt,
    source: 'statusline',
    windows: pruneCarryoverEntries(entries, observedMs, observedMs > firstAt),
  };
}

function applyStatuslines(
  auth: {
    base: PlanLimits;
    at: number;
    plan: string | null;
    entries: Map<string, MergedWindowEntry>;
  },
  statuslines: readonly PlanLimits[],
): PlanLimits {
  const sorted = [...statuslines].sort(compareOldestFirst);
  let plan = auth.plan;
  let maxAdvancedAt = -Infinity;
  let maxAdvancedIso: string | null = null;
  let currentMaxAt = auth.at;

  for (const sl of sorted) {
    plan ??= sl.plan;
    const slAt = age(sl);
    const refNow = Math.max(currentMaxAt, slAt);
    let advancedThis = false;
    for (const slW of sl.windows) {
      if (planWindowExpired(slW, refNow)) continue;
      const existing = auth.entries.get(slW.key);
      if (existing === undefined) {
        if (slAt >= auth.at || auth.at - slAt <= planLimitsStaleAfterMs('statusline')) {
          auth.entries.set(slW.key, {
            window: slW,
            observedAt: slAt,
            source: 'statusline',
            confirmedAt: slAt,
          });
          if (slAt > auth.at) advancedThis = true;
        }
        continue;
      }
      const decision = evaluateStatuslineWindow(
        existing.window,
        existing.observedAt,
        existing.source,
        slW,
        slAt,
      );
      if (decision.sameActiveBucket) {
        existing.confirmedAt = Math.max(existing.confirmedAt ?? -Infinity, slAt);
      }
      if (decision.advance) {
        existing.window = withWindowMetadata(slW, existing.window);
        existing.observedAt = slAt;
        existing.source = 'statusline';
        existing.confirmedAt = slAt;
        advancedThis = true;
      }
    }
    if (advancedThis && slAt > auth.at && slAt >= maxAdvancedAt) {
      maxAdvancedAt = slAt;
      maxAdvancedIso = sl.observedAt;
      currentMaxAt = Math.max(currentMaxAt, slAt);
    }
  }

  const promoted = maxAdvancedIso !== null;
  const finalAt = promoted ? maxAdvancedAt : auth.at;
  return {
    ...auth.base,
    plan,
    source: promoted ? 'statusline' : auth.base.source,
    observedAt: maxAdvancedIso ?? auth.base.observedAt,
    error: promoted ? null : auth.base.error,
    windows: pruneCarryoverEntries(auth.entries, finalAt, promoted),
  };
}

/**
 * The freshest measurement across all sources, preserving monotonic quota usage within an active
 * window bucket.
 */
export function freshestLimits(
  ...candidates: (PlanLimits | null | undefined)[]
): PlanLimits | null {
  const present = candidates.filter(
    (c): c is PlanLimits => c !== null && c !== undefined,
  );
  if (present.length === 0) return null;
  const known = present.filter((c) => c.answer === 'known');
  if (known.length === 0) {
    return [...present].sort(compareNewestFirst)[0] ?? null;
  }
  const authPool = known.filter((c) => c.source !== 'statusline');
  const slPool = known.filter((c) => c.source === 'statusline');
  if (authPool.length === 0) return mergeStatuslineOnly(slPool);
  const auth = mergeAuthoritative(authPool);
  if (slPool.length === 0) {
    return {
      ...auth.base,
      plan: auth.plan,
      windows: [...auth.entries.values()].map((e) => e.window).slice(0, 32),
    };
  }
  return applyStatuslines(auth, slPool);
}
