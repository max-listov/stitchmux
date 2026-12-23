/** Maximum age (ms) for which a sampled external clock remains trusted. */
export const EXTERNAL_CLOCK_MAX_AGE_MS = 60_000;

/** Epoch milliseconds or an ISO-8601 timestamp string. */
export type TimestampInput = number | string;

/**
 * A producer clock sample captured at the end of a request/response round-trip, anchored in both
 * the receiver's wall-clock and monotonic clock domains.
 */
export interface ExternalClockSample {
  /** Producer timestamp (epoch ms) observed in the reply. */
  readonly producerNowMs: number;
  /** Receiver wall-clock time (epoch ms) when the sample was recorded. */
  readonly localWallMs: number;
  /** Receiver monotonic clock reading (ms) when the sample was recorded. */
  readonly localMonoMs: number;
  /** Measured round-trip latency (ms), clamped conservatively to `[0, 60_000]`. */
  readonly roundTripMs: number;
}

/** Optional parameters for projecting a producer deadline into local wall-clock time. */
export interface ProjectValidUntilOptions {
  /** Receiver wall-clock time (epoch ms). Defaults to `Date.now()`. */
  readonly localWallNowMs?: number;
  /** Receiver monotonic clock reading (ms). Defaults to `defaultMonotonicNow()`. */
  readonly localMonoNowMs?: number;
  /** Maximum trusted age (ms) for `sample`. Defaults to `EXTERNAL_CLOCK_MAX_AGE_MS`. */
  readonly maxSampleAgeMs?: number;
  /** Additional conservative safety margin (ms) subtracted from the projected deadline. */
  readonly safetyMarginMs?: number;
  /** Optional producer-domain `observedAt` timestamp to reject future-dated clock skew. */
  readonly producerObservedAt?: TimestampInput | null;
}

function parseTimestampMs(input: TimestampInput): number {
  if (typeof input === 'number') return Number.isFinite(input) ? input : Number.NaN;
  return Date.parse(input);
}

function clampRoundTripMs(roundTripMs: number): number {
  return Math.min(EXTERNAL_CLOCK_MAX_AGE_MS, Math.max(0, roundTripMs));
}

/**
 * Browser-safe monotonic timestamp in milliseconds: uses `globalThis.performance?.now()` when
 * present and falls back to `Date.now()`. Never accesses `process`.
 */
export function defaultMonotonicNow(): number {
  const { performance: clock }: { performance?: { now?: () => number } } = globalThis;
  if (typeof clock?.now === 'function') {
    const value = clock.now();
    if (Number.isFinite(value)) return value;
  }
  return Date.now();
}

/**
 * Capture a conservative external-clock sample from a producer timestamp and measured round-trip
 * latency. Both ISO-8601 strings and epoch-millisecond numbers are accepted.
 */
export function sampleExternalClock(
  producerNow: TimestampInput,
  roundTripMs = 0,
  localWallNowMs = Date.now(),
  localMonoNowMs = defaultMonotonicNow(),
): ExternalClockSample {
  const producerNowMs = parseTimestampMs(producerNow);
  if (
    !Number.isFinite(producerNowMs) ||
    !Number.isFinite(roundTripMs) ||
    !Number.isFinite(localWallNowMs) ||
    !Number.isFinite(localMonoNowMs)
  ) {
    throw new RangeError('Invalid external clock sample');
  }
  return {
    producerNowMs,
    localWallMs: localWallNowMs,
    localMonoMs: localMonoNowMs,
    roundTripMs: clampRoundTripMs(roundTripMs),
  };
}

/**
 * Compute a conservative upper bound on the producer's current epoch time (ms).
 *
 * Advances by `Math.max(0, wallNow - sample.localWallMs, monoNow - sample.localMonoMs)` plus the
 * clamped `roundTripMs`, so producer time is never underestimated across local wall-clock steps or
 * transport latency. Returns `null` once the sample ages past `maxSampleAgeMs` (default 60s).
 */
export function externalClockNow(
  sample: ExternalClockSample,
  localWallNowMs = Date.now(),
  localMonoNowMs = defaultMonotonicNow(),
  maxSampleAgeMs = EXTERNAL_CLOCK_MAX_AGE_MS,
): number | null {
  if (
    !Number.isFinite(sample.producerNowMs) ||
    !Number.isFinite(sample.localWallMs) ||
    !Number.isFinite(sample.localMonoMs) ||
    !Number.isFinite(sample.roundTripMs) ||
    !Number.isFinite(localWallNowMs) ||
    !Number.isFinite(localMonoNowMs) ||
    !Number.isFinite(maxSampleAgeMs) ||
    maxSampleAgeMs <= 0
  ) {
    return null;
  }
  const rtt = clampRoundTripMs(sample.roundTripMs);
  const elapsed = Math.max(
    0,
    localWallNowMs - sample.localWallMs,
    localMonoNowMs - sample.localMonoMs,
  );
  if (elapsed + rtt > maxSampleAgeMs) return null;
  return sample.producerNowMs + elapsed + rtt;
}

/**
 * Project a producer-domain expiration timestamp (`expiresAt`) into the receiver's local
 * wall-clock time (`validUntil` in epoch ms).
 *
 * Uses the conservative producer upper bound (`externalClockNow`), which already accounts for full
 * round-trip latency so stale or delayed snapshots are never falsely marked fresh. Returns `null`
 * when the sample is missing, stale, or invalid, or when `producerObservedAt` is ahead of the
 * estimated producer clock.
 */
export function projectValidUntil(
  producerExpiresAt: TimestampInput | null,
  sample: ExternalClockSample | null,
  options?: ProjectValidUntilOptions,
): number | null {
  if (producerExpiresAt === null || sample === null) return null;
  const expiresAtMs = parseTimestampMs(producerExpiresAt);
  if (!Number.isFinite(expiresAtMs)) return null;

  const localWallNowMs = options?.localWallNowMs ?? Date.now();
  const localMonoNowMs = options?.localMonoNowMs ?? defaultMonotonicNow();
  const maxSampleAgeMs = options?.maxSampleAgeMs ?? EXTERNAL_CLOCK_MAX_AGE_MS;
  const safetyMarginMs = options?.safetyMarginMs ?? 0;
  if (
    !Number.isFinite(localWallNowMs) ||
    !Number.isFinite(safetyMarginMs) ||
    safetyMarginMs < 0
  ) {
    return null;
  }

  const estimatedProducerNow = externalClockNow(
    sample,
    localWallNowMs,
    localMonoNowMs,
    maxSampleAgeMs,
  );
  if (estimatedProducerNow === null) return null;

  if (options?.producerObservedAt !== undefined && options.producerObservedAt !== null) {
    const observedAtMs = parseTimestampMs(options.producerObservedAt);
    if (!Number.isFinite(observedAtMs) || observedAtMs > estimatedProducerNow)
      return null;
  }

  const remainingMs = expiresAtMs - estimatedProducerNow - safetyMarginMs;
  return localWallNowMs + remainingMs;
}
