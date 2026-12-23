import { z } from 'zod';

/** Maximum encoded JSON byte budget for `usage.summary` responses (fail-closed with `truncated`). */
export const USAGE_SUMMARY_MAX_BYTES = 768 * 1024;
export const USAGE_SUMMARY_DEFAULT_DAY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const USAGE_SUMMARY_DEFAULT_HOUR_WINDOW_MS = 24 * 60 * 60 * 1000;
export const USAGE_SUMMARY_MAX_DAY_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;
export const USAGE_SUMMARY_MAX_HOUR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const NonNegativeInt = z.int().nonnegative();
const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Expected 64-char hex SHA-256');
const IsoDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
const UtcHourStartSchema = z.iso
  .datetime()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/,
    'hourStart must be an exact UTC hour start',
  );

/** Validated `Intl.DateTimeFormat` timezone identifier (IANA names, e.g. `UTC`, `Europe/Berlin`). */
export const IanaTimezoneSchema = z
  .string()
  .max(128)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'Invalid IANA timezone');

export const UsageProviderSchema = z.enum([
  'claude',
  'codex',
  'antigravity',
  'opencode',
  'custom',
]);
export type UsageProvider = z.infer<typeof UsageProviderSchema>;

export const UsageResolutionSchema = z.enum(['day', 'hour']);
export type UsageResolution = z.infer<typeof UsageResolutionSchema>;

export const UsageSpeedSchema = z.enum(['standard', 'fast', 'ultrafast']);
export type UsageSpeed = z.infer<typeof UsageSpeedSchema>;

/**
 * Prompt-size pricing tier classified per individual request record before bucketing so downstream
 * pricing engines can apply long-context surcharges accurately without raw per-message transfer.
 */
export const UsagePromptTierSchema = z.enum([
  'base',
  'above_128k',
  'above_200k',
  'above_272k',
  'above_1000k',
]);
export type UsagePromptTier = z.infer<typeof UsagePromptTierSchema>;

/**
 * Distinguishes buckets where every aggregated record carried an explicit provider-reported USD
 * charge (including `0` for free/gateway tiers) from buckets requiring downstream rate estimation.
 */
export const UsageCostBasisSchema = z.enum(['provider-reported', 'unreported']);
export type UsageCostBasis = z.infer<typeof UsageCostBasisSchema>;

export const UsageSourceStatusSchema = z.enum(['ok', 'partial', 'missing', 'failed']);
export type UsageSourceStatus = z.infer<typeof UsageSourceStatusSchema>;

/** Closed machine-readable failure/degradation reason enum; raw OS paths/errors never cross IPC. */
export const UsageSourceReasonSchema = z.enum([
  'missing',
  'permission-denied',
  'unreadable',
  'too-large',
  'corrupt-database',
  'partial-malformed',
  'scan-error',
  'unsupported',
]);
export type UsageSourceReason = z.infer<typeof UsageSourceReasonSchema>;

/**
 * Six-channel normalized token totals.
 *
 * Accounting invariants enforced at parse time:
 * - `uncachedInputTokens`, `cachedInputTokens`, `cacheCreationTokens`, and `outputTokens` are
 *   mutually disjoint additive channels (`totalTokensOf(t)` sums exactly these four).
 * - `cacheCreation1hTokens` is the 1-hour-TTL subset of `cacheCreationTokens` (`<=`).
 * - `reasoningTokens` is the thinking/reasoning subset of `outputTokens` (`<=`).
 */
export const MachineUsageTokenTotalsSchema = z
  .object({
    uncachedInputTokens: NonNegativeInt,
    cachedInputTokens: NonNegativeInt,
    cacheCreationTokens: NonNegativeInt,
    cacheCreation1hTokens: NonNegativeInt,
    outputTokens: NonNegativeInt,
    reasoningTokens: NonNegativeInt,
  })
  .refine(
    (t) => t.cacheCreation1hTokens <= t.cacheCreationTokens,
    'cacheCreation1hTokens must not exceed cacheCreationTokens',
  )
  .refine(
    (t) => t.reasoningTokens <= t.outputTokens,
    'reasoningTokens must not exceed outputTokens',
  );
export type MachineUsageTokenTotals = z.infer<typeof MachineUsageTokenTotalsSchema>;

/** Classify total prompt input tokens into the canonical tiered pricing bracket. */
export function classifyPromptTier(promptTokens: number): UsagePromptTier {
  if (promptTokens > 1_000_000) return 'above_1000k';
  if (promptTokens > 272_000) return 'above_272k';
  if (promptTokens > 200_000) return 'above_200k';
  if (promptTokens > 128_000) return 'above_128k';
  return 'base';
}

/** Total prompt tokens entering one request (`uncached + cached + cacheCreation`). */
export function promptTokensOf(totals: MachineUsageTokenTotals): number {
  return (
    totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens
  );
}

/** Additive total tokens without double-counting `cacheCreation1hTokens` or `reasoningTokens`. */
export function totalTokensOf(totals: MachineUsageTokenTotals): number {
  return promptTokensOf(totals) + totals.outputTokens;
}

const BaseUsageSliceSchema = z.object({
  /** Opaque SHA-256 fingerprint of the owning `sources[]` entry on this machine. */
  sourceFingerprint: Sha256HexSchema,
  provider: UsageProviderSchema,
  model: z.string().min(1).max(256),
  /** Optional normalized pricing-lookup model identifier when distinct from raw `model`. */
  rateModel: z.string().min(1).max(256).nullable(),
  speed: UsageSpeedSchema,
  promptTier: UsagePromptTierSchema,
  costBasis: UsageCostBasisSchema,
  totals: MachineUsageTokenTotalsSchema,
  /** Exact sum of provider-reported USD when `costBasis === 'provider-reported'`; `null` otherwise. */
  reportedCostUsd: z.number().nonnegative().nullable(),
  /**
   * What these requests cost at the provider's published API prices: the runtime's own report where
   * it made one, otherwise each request priced on its own. It is not a bill: work under a
   * subscription costs what the subscription costs. Null: nobody publishes a price for this model.
   */
  costUsd: z.number().nonnegative().nullable().optional(),
  /** `costUsd` by kind of token, where it was priced here; null where it was reported or unknown. */
  cost: z
    .object({
      inputUsd: z.number().nonnegative(),
      cacheReadUsd: z.number().nonnegative(),
      cacheWriteUsd: z.number().nonnegative(),
      outputUsd: z.number().nonnegative(),
    })
    .nullable()
    .optional(),
  /** How much more the same tokens would have cost without a cache, where priced here. */
  cacheSavedUsd: z.number().nullable().optional(),
  records: NonNegativeInt,
  sessions: NonNegativeInt,
});

function hasConsistentCostBasis(slice: {
  costBasis: UsageCostBasis;
  reportedCostUsd: number | null;
}): boolean {
  return (
    (slice.costBasis === 'provider-reported' && slice.reportedCostUsd !== null) ||
    (slice.costBasis === 'unreported' && slice.reportedCostUsd === null)
  );
}

const COST_BASIS_MESSAGE =
  'reportedCostUsd must be non-null iff costBasis is provider-reported';

/** One aggregated usage bucket keyed by source, time slot, provider, model, speed, tier & costBasis. */
export const MachineUsageBucketSchema = BaseUsageSliceSchema.extend({
  /** Calendar day (`YYYY-MM-DD`) in the requested IANA `timezone`. */
  day: IsoDaySchema,
  /** UTC hour boundary (`YYYY-MM-DDTHH:00:00.000Z`) when `resolution === 'hour'`; `null` for `day`. */
  hourStart: UtcHourStartSchema.nullable(),
  coverage: z.enum(['full', 'partial']),
}).refine(hasConsistentCostBasis, COST_BASIS_MESSAGE);
export type MachineUsageBucket = z.infer<typeof MachineUsageBucketSchema>;

/** Records whose source carried no event timestamp; never fabricated onto a calendar day. */
export const MachineUsageUnattributedSchema = BaseUsageSliceSchema.refine(
  hasConsistentCostBasis,
  COST_BASIS_MESSAGE,
);
export type MachineUsageUnattributed = z.infer<typeof MachineUsageUnattributedSchema>;

/** One scanned provider root on this machine, carrying opaque hashes instead of filesystem paths. */
export const MachineUsageSourceSchema = z.object({
  fingerprint: Sha256HexSchema,
  /** Opaque same-host physical directory identity `(dev, ino)` for alias detection, null if missing. */
  physicalSourceId: Sha256HexSchema.nullable(),
  provider: UsageProviderSchema,
  /** Declared profile name (`default` or named profile slug), never a raw filesystem path. */
  profileLabel: z.string().min(1).max(128),
  status: UsageSourceStatusSchema,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  malformedRecords: NonNegativeInt,
  /** Distinct sessions observed inside this source for the requested window. */
  distinctSessions: NonNegativeInt,
  refreshing: z.boolean(),
  reason: UsageSourceReasonSchema.nullable(),
});
export type MachineUsageSource = z.infer<typeof MachineUsageSourceSchema>;

/** Per-provider summary deduplicated across all roots/profiles of that provider on this machine. */
export const MachineUsageProviderSummarySchema = z.object({
  provider: UsageProviderSchema,
  status: UsageSourceStatusSchema,
  distinctSessions: NonNegativeInt,
  records: NonNegativeInt,
  malformedRecords: NonNegativeInt,
});
export type MachineUsageProviderSummary = z.infer<
  typeof MachineUsageProviderSummarySchema
>;

export const MachineUsageSummaryInputSchema = z
  .strictObject({
    since: z.iso
      .datetime()
      .transform((value) => new Date(value).toISOString())
      .optional(),
    until: z.iso
      .datetime()
      .transform((value) => new Date(value).toISOString())
      .optional(),
    timezone: IanaTimezoneSchema.default('UTC'),
    resolution: UsageResolutionSchema.default('day'),
    providers: z.array(UsageProviderSchema).min(1).max(5).optional(),
    models: z.array(z.string().min(1).max(256)).min(1).max(64).optional(),
    /** Another machine of the fleet, by its name there; this one when absent. */
    machine: z.string().min(1).max(128).optional(),
    awaitRefresh: z.boolean().default(false),
    includeUnattributed: z.boolean().default(false),
  })
  .refine((q) => !q.since || !q.until || q.since < q.until, 'Expected since < until')
  .refine((q) => {
    if (!q.since || !q.until) return true;
    const spanMs = Date.parse(q.until) - Date.parse(q.since);
    const maxMs =
      q.resolution === 'hour'
        ? USAGE_SUMMARY_MAX_HOUR_WINDOW_MS
        : USAGE_SUMMARY_MAX_DAY_WINDOW_MS;
    return spanMs <= maxMs;
  }, 'Requested window exceeds resolution limit (7 days for hour, 366 days for day)');
export type MachineUsageSummaryInput = z.input<typeof MachineUsageSummaryInputSchema>;
export type MachineUsageSummaryQuery = z.output<typeof MachineUsageSummaryInputSchema>;

export const MachineUsageSummarySchema = z
  .object({
    contractVersion: z.literal(1),
    machine: z.string().min(1).max(128),
    readAt: z.iso.datetime(),
    timezone: z.string().min(1).max(128),
    resolution: UsageResolutionSchema,
    since: z.iso.datetime(),
    until: z.iso.datetime(),
    /** True when served from cached scan state while a refresh is still running or pending. */
    provisional: z.boolean(),
    refreshing: z.boolean(),
    retryAfterMs: z.int().positive().nullable(),
    scanDurationMs: NonNegativeInt,
    /** True when response byte budget forced truncating trailing buckets/unattributed slices. */
    truncated: z.boolean(),
    omittedBuckets: NonNegativeInt,
    /** Distinct sessions across all providers and roots on this machine for the window. */
    distinctSessions: NonNegativeInt,
    /** The price table `costUsd` was reckoned with; `bundled` came with the build. Absent from a
     *  machine whose build does not price. */
    prices: z
      .object({ source: z.enum(['live', 'bundled']), asOf: z.iso.datetime() })
      .optional(),
    buckets: z.array(MachineUsageBucketSchema),
    unattributed: z.array(MachineUsageUnattributedSchema),
    providers: z.array(MachineUsageProviderSummarySchema),
    sources: z.array(MachineUsageSourceSchema),
  })
  .refine((s) => Date.parse(s.since) < Date.parse(s.until), 'Expected since < until')
  .refine(
    (s) => s.truncated === s.omittedBuckets > 0,
    'truncated must be true iff omittedBuckets > 0',
  )
  .refine(
    (s) =>
      s.resolution === 'hour'
        ? s.buckets.every((b) => b.hourStart !== null)
        : s.buckets.every((b) => b.hourStart === null),
    'buckets[].hourStart must be non-null iff resolution is hour',
  );
export type MachineUsageSummary = z.infer<typeof MachineUsageSummarySchema>;
