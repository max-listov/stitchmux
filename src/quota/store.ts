import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { STATE_DIR } from '../config/paths.ts';
import { PlanLimitsSchema } from '../runtime/planLimitsSchema.ts';
import {
  AccountProviderValueSchema,
  normalizeAccountProvider,
} from '../runtime/projectionSchema.ts';
import { atomicWrite } from '../util/atomic.ts';

/**
 * The last thing a probe learned about one profile, kept so a read never has to ask again.
 *
 * Keyed by the PROFILE (`claude:<dir>`, `codex:<home>`), not by the account in it: who is signed in
 * is one of the things a probe finds out, and an account that changes under the same profile must
 * not inherit the previous one's windows. A failure is recorded beside the last good answer rather
 * than replacing it — the old windows still stand (with their own age), and the reason the newest
 * attempt did not refresh them is what tells "nobody spent since" from "we could not ask".
 */
export const QuotaProviderSchema = z.enum(['claude', 'codex', 'antigravity']);
export type QuotaProvider = z.infer<typeof QuotaProviderSchema>;

export const QuotaRecordSchema = z.object({
  key: z.string().min(1).max(512),
  provider: QuotaProviderSchema,
  /** Who was signed in at the last good answer. */
  label: z.string().min(1).max(256).nullable(),
  plan: z.string().min(1).max(64).nullable(),
  /** Vendor or serving name of the account (`claude`, `chatgpt`, `antigravity`). */
  accountProvider: z.string().min(1).max(64).nullable().default(null),
  limits: PlanLimitsSchema.nullable(),
  /** Why the newest attempt failed; null when it succeeded. */
  error: z.string().max(200).nullable(),
  attemptedAt: z.iso.datetime(),
  /** Consecutive failed attempts, which sets how long to leave the profile alone. */
  failures: z.number().int().min(0),
  /** When the vendor says the current login ends, from the last good answer; null when unsaid. */
  loginExpiresAt: z.iso.datetime().nullable().default(null),
  /** The first attempt of the current run of "nobody is signed in" answers; null while signed in
   *  or not known. Kept across other failures, so a timeout does not end a signed-out episode. */
  signedOutAt: z.iso.datetime().nullable().default(null),
});
export type QuotaRecord = z.infer<typeof QuotaRecordSchema>;
/** A record as written: the login fields may be left out and are then unknown (null). */
export type QuotaRecordInput = z.input<typeof QuotaRecordSchema>;

const QuotaRecordWriteSchema = QuotaRecordSchema.extend({
  accountProvider: AccountProviderValueSchema.nullable(),
});

const DIR = `${STATE_DIR}/quota`;
const safe = (key: string): string => key.replace(/[^\w.-]/g, '_');
const pathOf = (key: string): string => `${DIR}/${safe(key)}.json`;

export function readQuotaRecord(key: string): QuotaRecord | null {
  try {
    const path = pathOf(key);
    if (!existsSync(path)) return null;
    const parsed = QuotaRecordSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success || parsed.data.key !== key) return null;
    // One-release rolling window: normalize legacy `firstParty` quota files on read.
    const accountProvider = normalizeAccountProvider(parsed.data.accountProvider);
    return accountProvider === parsed.data.accountProvider
      ? parsed.data
      : { ...parsed.data, accountProvider };
  } catch {
    return null;
  }
}

export async function writeQuotaRecord(record: QuotaRecordInput): Promise<void> {
  mkdirSync(DIR, { recursive: true });
  await atomicWrite(
    pathOf(record.key),
    JSON.stringify(QuotaRecordWriteSchema.parse(record)),
  );
}
