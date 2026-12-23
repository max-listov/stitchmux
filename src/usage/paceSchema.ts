import { z } from 'zod';
import { UsageProviderSchema } from './summarySchema.ts';

/** How far back the pace of a machine is read. */
export const USAGE_PACE_MINUTES = 60;
/** Who spent the most is named, this many of them. */
export const USAGE_PACE_SPENDERS = 40;

export const MachineUsagePaceInputSchema = z.strictObject({
  /** Another machine of the fleet, by its name there; this one when absent. */
  machine: z.string().min(1).max(128).optional(),
});
export type MachineUsagePaceInput = z.input<typeof MachineUsagePaceInputSchema>;

const SpentSchema = z.object({
  /** At published API prices, as `costUsd` of the summary: a sum of the requests with a known price. */
  costUsd: z.number().nonnegative(),
  tokens: z.int().nonnegative(),
  /** Tokens of requests whose price nobody publishes; not in `costUsd`, and not free. */
  unpricedTokens: z.int().nonnegative(),
});

export const UsageSpenderSchema = SpentSchema.extend({
  provider: UsageProviderSchema,
  /** The managed session; null gathers the conversations of this provider that belong to none. */
  session: z.string().min(1).max(128).nullable(),
  /** The model that cost the most in this hour. */
  model: z.string().min(1).max(256),
  /** The latest request. */
  lastAt: z.iso.datetime(),
});
export type UsageSpender = z.infer<typeof UsageSpenderSchema>;

/** What a machine spent in the last hour, by the minute and by who spent it. */
export const MachineUsagePaceSchema = z.object({
  machine: z.string().min(1).max(128),
  since: z.iso.datetime(),
  until: z.iso.datetime(),
  /** Some of the history is still being read: the numbers may grow without new work. */
  refreshing: z.boolean(),
  /** Exactly one for each minute of the hour, oldest first; the last one ends at `until`. */
  minutes: z.array(SpentSchema).length(USAGE_PACE_MINUTES),
  /** The most expensive first. */
  spenders: z.array(UsageSpenderSchema).max(USAGE_PACE_SPENDERS),
  omittedSpenders: z.int().nonnegative(),
});
export type MachineUsagePace = z.infer<typeof MachineUsagePaceSchema>;
