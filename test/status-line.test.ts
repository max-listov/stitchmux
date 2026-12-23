import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  countRender,
  extractMetrics,
  minimalStatusline,
  originalCommand,
  RENDER_WINDOW_MS,
} from '../src/commands/statusLine.ts';
import { renderRate } from '../src/session/status.ts';

const L = (o: unknown): string => JSON.stringify(o);

test("extractMetrics reads Claude's OWN context fields (no regex over rendered text)", () => {
  const m = extractMetrics(
    L({
      model: { display_name: 'Opus 5' },
      // The percentage is of the window Claude compacts at, 400k here, and is not read.
      context_window: {
        current_usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 19_998,
          cache_read_input_tokens: 100_000,
          output_tokens: 900,
        },
        used_percentage: 30,
        context_window_size: 1_000_000,
      },
      cost: { total_cost_usd: 1.24 },
    }),
    7,
  );
  expect(m).toEqual({
    ts: 7,
    usedTokens: 120_000,
    contextSizeTokens: 1_000_000,
    model: 'Opus 5',
    modelId: null,
    effort: null,
    costUsd: 1.24,
    renders: 1,
    rendersSince: 7,
    rateLimits: null,
  });
});

test('extractMetrics tolerates trivial/missing usage — null tokens, never invented', () => {
  const m = extractMetrics(
    L({
      model: { id: 'claude-opus-5' },
      context_window: { context_window_size: 1_000_000 },
    }),
    7,
  );
  expect(m).toEqual({
    ts: 7,
    usedTokens: null,
    contextSizeTokens: 1_000_000,
    model: 'claude-opus-5',
    modelId: 'claude-opus-5',
    effort: null,
    costUsd: null,
    renders: 1,
    rendersSince: 7,
    rateLimits: null,
  });
  expect(extractMetrics('garbage', 7)).toBeNull();
});

test('extractMetrics persists modelId beside display_name and normalizes blank strings to null', () => {
  const fable = extractMetrics(
    L({
      model: { id: 'claude-fable-5-2', display_name: 'Fable 5.2' },
      context_window: { current_usage: null, context_window_size: 1_000_000 },
    }),
    42,
  );
  expect(fable).toEqual({
    ts: 42,
    usedTokens: null,
    contextSizeTokens: 1_000_000,
    model: 'Fable 5.2',
    modelId: 'claude-fable-5-2',
    effort: null,
    costUsd: null,
    renders: 1,
    rendersSince: 42,
    rateLimits: null,
  });
  const blankId = extractMetrics(
    L({ model: { id: '   ', display_name: 'Opus 5.5' } }),
    42,
  );
  expect(blankId?.model).toBe('Opus 5.5');
  expect(blankId?.modelId).toBeNull();
  const blankDisplay = extractMetrics(
    L({ model: { id: 'claude-opus-5-5', display_name: '' } }),
    42,
  );
  expect(blankDisplay?.model).toBe('claude-opus-5-5');
  expect(blankDisplay?.modelId).toBe('claude-opus-5-5');
});

test("originalCommand resolves project → user precedence (so a project statusline isn't dropped)", () => {
  const home = mkdtempSync(join(tmpdir(), 'sl-home-'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    L({ statusLine: { type: 'command', command: 'USER_SL' } }),
  );
  const proj = mkdtempSync(join(tmpdir(), 'sl-proj-'));
  expect(originalCommand(proj, home)).toBe('USER_SL'); // no project statusline → falls to user
  mkdirSync(join(proj, '.claude'), { recursive: true });
  writeFileSync(
    join(proj, '.claude', 'settings.json'),
    L({ statusLine: { type: 'command', command: 'PROJECT_SL' } }),
  );
  expect(originalCommand(proj, home)).toBe('PROJECT_SL'); // project overrides user (the C2 fix)
});

test('originalCommand: project settings.local.json overrides settings.json (Claude precedence)', () => {
  const home = mkdtempSync(join(tmpdir(), 'sl-h3-'));
  const proj = mkdtempSync(join(tmpdir(), 'sl-p3-'));
  mkdirSync(join(proj, '.claude'), { recursive: true });
  writeFileSync(
    join(proj, '.claude', 'settings.json'),
    L({ statusLine: { command: 'BASE' } }),
  );
  writeFileSync(
    join(proj, '.claude', 'settings.local.json'),
    L({ statusLine: { command: 'LOCAL' } }),
  );
  expect(originalCommand(proj, home)).toBe('LOCAL');
});

test("originalCommand skips our OWN injected command but keeps a user script containing 'status-line'", () => {
  const home = mkdtempSync(join(tmpdir(), 'sl-h2-'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    L({ statusLine: { command: 'stitchmux status-line' } }),
  );
  expect(originalCommand(home, home)).toBeNull(); // our own standalone `status-line` subcommand → skipped
  // a real user statusline whose path merely CONTAINS the substring must NOT be skipped (guard is word-precise)
  const u = mkdtempSync(join(tmpdir(), 'sl-u-'));
  mkdirSync(join(u, '.claude'), { recursive: true });
  writeFileSync(
    join(u, '.claude', 'settings.json'),
    L({ statusLine: { command: '~/bin/status-line-pretty.sh' } }),
  );
  expect(originalCommand(u, u)).toBe('~/bin/status-line-pretty.sh');
  const empty = mkdtempSync(join(tmpdir(), 'sl-empty-'));
  expect(originalCommand(empty, empty)).toBeNull();
});

test('minimalStatusline: a useful default (model + context%) when the user has no statusline — never a blank bar', () => {
  expect(
    minimalStatusline({
      ts: 1,
      usedTokens: 120_000,
      contextSizeTokens: 1_000_000,
      model: 'Opus 5',
      costUsd: 0,
      renders: 1,
      rendersSince: 7,
      rateLimits: null,
    }),
  ).toBe('✳ Opus 5 · 120k/1.0M 12%'); // the vendor mark travels with the model
  expect(
    minimalStatusline({
      ts: 1,
      usedTokens: null,
      contextSizeTokens: null,
      model: 'Opus 5',
      costUsd: null,
      renders: 1,
      rendersSince: 7,
      rateLimits: null,
    }),
  ).toBe('✳ Opus 5');
  expect(
    minimalStatusline({
      ts: 1,
      usedTokens: null,
      contextSizeTokens: null,
      model: 'Mythos 6',
      modelId: 'claude-mythos-6',
      costUsd: null,
      renders: 1,
      rendersSince: 7,
      rateLimits: null,
    }),
  ).toBe('✳ Mythos 6');
  expect(
    minimalStatusline({
      ts: 1,
      usedTokens: null,
      contextSizeTokens: null,
      model: null,
      costUsd: null,
      renders: 1,
      rendersSince: 1,
      rateLimits: null,
    }),
  ).toBe('');
});

const metrics = (ts: number, renders = 1, rendersSince = ts) => ({
  ts,
  usedTokens: null,
  contextSizeTokens: null,
  model: null,
  costUsd: null,
  renders,
  rendersSince,
  rateLimits: null,
});

test('the render count carries forward and keeps the window it counts', () => {
  const first = countRender(null, metrics(1_000));
  expect(first.renders).toBe(1);
  const second = countRender(first, metrics(2_000));
  expect(second.renders).toBe(2);
  // The window must not move with the count: a window that restarted at every render would divide
  // by the gap between the last two and report a rate that is always about one event.
  expect(second.rendersSince).toBe(first.rendersSince);
});

test('a count older than its window starts a new one instead of averaging two days away', () => {
  const old = metrics(1_000, 400, 1_000);
  const next = countRender(old, metrics(1_000 + RENDER_WINDOW_MS + 1));
  expect(next.renders).toBe(1);
  // From the previous write, not from now: the session was rendering until then, and starting the
  // window at `now` would claim it had been idle for the whole gap.
  expect(next.rendersSince).toBe(old.ts);
});

test('a record written before the counter existed reads as unmeasured, not as zero', () => {
  // The schema defaults both fields, so an old file parses — and it must not be counted, or the
  // fleet rate would be diluted by sessions that never reported one.
  expect(renderRate([metrics(1_000, 0, 0)], 61_000)).toBeNull();
  expect(renderRate([null, null], 61_000)).toBeNull();
});

test('the rate is per minute over each window, and a quiet session decays', () => {
  // Sixty renders over the minute that just ended.
  expect(renderRate([metrics(60_000, 60, 0)], 60_000)?.perMinute).toBeCloseTo(60, 5);
  // The same record read a minute later: nothing new arrived, so the same sixty now spread over two
  // minutes. Closing the window at the last write instead of at `now` would still claim sixty.
  expect(renderRate([metrics(60_000, 60, 0)], 120_000)?.perMinute).toBeCloseTo(30, 5);
  const both = renderRate([metrics(60_000, 60, 0), metrics(60_000, 30, 0)], 60_000);
  expect(both).toEqual({ perMinute: 90, sessions: 2 });
});

test('carryLimits does not forge fresh timestamps on repeated, idle, or expired status-line renders', () => {
  const baseTs = Date.parse('2026-10-17T10:00:00.000Z');
  const futureFive = Math.floor(Date.parse('2026-10-17T15:00:00.000Z') / 1000);
  const futureSeven = Math.floor(Date.parse('2026-10-24T10:00:00.000Z') / 1000);
  const expiredFive = Math.floor(Date.parse('2026-10-17T09:50:00.000Z') / 1000);
  const mk = (over: Record<string, unknown>, ts: number) => {
    const parsed = extractMetrics(
      L({
        model: { display_name: 'Opus 5' },
        context_window: {
          current_usage: { input_tokens: 200_000 },
          context_window_size: 1_000_000,
        },
        cost: { total_cost_usd: 1.5 },
        rate_limits: {
          five_hour: { used_percentage: 40, resets_at: futureFive },
          seven_day: { used_percentage: 34, resets_at: futureSeven },
        },
        ...over,
      }),
      ts,
    );
    if (parsed === null) throw new Error('expected metrics');
    return parsed;
  };

  // Negative control 1: idle/cleared render (`usedTokens: null, costUsd: 0`) never injects stale rate_limits.
  const coldIdle = countRender(
    null,
    mk(
      { context_window: { context_window_size: 1_000_000 }, cost: { total_cost_usd: 0 } },
      baseTs,
    ),
  );
  expect(coldIdle.rateLimits).toBeNull();

  // Negative control 2: an already-expired window spoils the whole frozen snapshot, even if seven_day is future.
  const expiredSnapshot = countRender(
    null,
    mk(
      {
        rate_limits: {
          five_hour: { used_percentage: 40, resets_at: expiredFive },
          seven_day: { used_percentage: 34, resets_at: futureSeven },
        },
      },
      baseTs,
    ),
  );
  expect(expiredSnapshot.rateLimits).toBeNull();

  // Establish a real active measurement at baseTs.
  const active = countRender(null, mk({}, baseTs));
  expect(active.rateLimits?.at).toBe(baseTs);

  // Negative control 3: repeated identical rate_limits without costUsd growth (even if pct changes
  // on /clear or --resume) must NOT advance rateLimits.at.
  const redrawLater = countRender(
    active,
    mk(
      {
        context_window: {
          current_usage: { input_tokens: 450_000 },
          context_window_size: 1_000_000,
        },
      },
      baseTs + 120_000,
    ),
  );
  expect(redrawLater.rateLimits?.at).toBe(baseTs);
  expect(redrawLater.ts).toBe(baseTs + 120_000);

  // Negative control 4: idle redraw after /clear preserves previous rateLimits without moving `at`.
  const clearedLater = countRender(
    redrawLater,
    mk(
      { context_window: { context_window_size: 1_000_000 }, cost: { total_cost_usd: 0 } },
      baseTs + 240_000,
    ),
  );
  expect(clearedLater.rateLimits?.at).toBe(baseTs);

  // Positive control 1: strict costUsd growth on a real turn refreshes `at` even if percentages stayed equal.
  const afterBillableTurn = countRender(
    active,
    mk({ cost: { total_cost_usd: 1.75 } }, baseTs + 300_000),
  );
  expect(afterBillableTurn.rateLimits?.at).toBe(baseTs + 300_000);

  // Positive control 2: changed rate_limits percentages/resets on an active render refresh `at`.
  const afterQuotaMoved = countRender(
    afterBillableTurn,
    mk(
      {
        cost: { total_cost_usd: 1.75 },
        rate_limits: {
          five_hour: { used_percentage: 45, resets_at: futureFive },
          seven_day: { used_percentage: 35, resets_at: futureSeven },
        },
      },
      baseTs + 360_000,
    ),
  );
  expect(afterQuotaMoved.rateLimits?.at).toBe(baseTs + 360_000);
  expect(afterQuotaMoved.rateLimits?.fiveHour?.pct).toBe(45);

  // Edge controls: grace boundary (30s past reset accepted, 61s past rejected), ms resetsAt,
  // resetsAt: 0, sevenDay-only expiry, idle with costUsd: null, cost drop on restart, and
  // unknown previous.costUsd (null) never collapsing to 0.
  const graceAccepted = countRender(
    null,
    mk(
      {
        rate_limits: {
          five_hour: {
            used_percentage: 40,
            resets_at: Math.floor((baseTs - 30_000) / 1000),
          },
          seven_day: { used_percentage: 34, resets_at: futureSeven },
        },
      },
      baseTs,
    ),
  );
  expect(graceAccepted.rateLimits?.at).toBe(baseTs);

  const graceRejected = countRender(
    null,
    mk(
      {
        rate_limits: {
          five_hour: {
            used_percentage: 40,
            resets_at: Math.floor((baseTs - 61_000) / 1000),
          },
          seven_day: { used_percentage: 34, resets_at: futureSeven },
        },
      },
      baseTs,
    ),
  );
  expect(graceRejected.rateLimits).toBeNull();

  const expiredMs = countRender(
    null,
    mk(
      {
        rate_limits: {
          seven_day: { used_percentage: 34, resets_at: baseTs - 90_000 },
        },
      },
      baseTs,
    ),
  );
  expect(expiredMs.rateLimits).toBeNull();

  const zeroReset = countRender(
    null,
    mk({ rate_limits: { five_hour: { used_percentage: 0, resets_at: 0 } } }, baseTs),
  );
  expect(zeroReset.rateLimits?.fiveHour?.pct).toBe(0);

  const idleNullCost = countRender(
    null,
    mk({ context_window: { context_window_size: 1_000_000 }, cost: {} }, baseTs),
  );
  expect(idleNullCost.rateLimits).toBeNull();

  const restartedLowerCost = countRender(
    active,
    mk({ cost: { total_cost_usd: 0.5 } }, baseTs + 400_000),
  );
  expect(restartedLowerCost.rateLimits?.at).toBe(baseTs);

  const unknownPrevCost = countRender(null, mk({ cost: {} }, baseTs));
  const laterKnownSameLimits = countRender(
    unknownPrevCost,
    mk({ cost: { total_cost_usd: 1.5 } }, baseTs + 420_000),
  );
  expect(laterKnownSameLimits.rateLimits?.at).toBe(baseTs);
});
