import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { NativeAccount } from '../../runtime/projectionSchema.ts';

/**
 * Who a Claude profile is signed in as, read from the profile's own global config file.
 *
 * Only the sign-in address, the plan's display name and the day the subscription began are read and
 * kept: the file also holds tokens-adjacent state, organisation ids and a great deal else, none of
 * which belongs in a status projection, a log or an error. A file that cannot be read or parsed right
 * now (Claude rewrites it as it works) leaves the last good answer standing instead of reporting the
 * account gone, and its parse error is never reported — the runtime quotes a fragment of the input in
 * it.
 *
 * Cached by modification time and size, so the fleet's per-poll projection costs a stat per profile.
 * The file does not say when the next payment is, so nothing here answers that.
 */
const LoginFileSchema = z.object({
  oauthAccount: z
    .object({
      emailAddress: z.string().optional(),
      planDisplayName: z.string().nullish().catch(null),
      subscriptionCreatedAt: z.iso.datetime({ offset: true }).nullish().catch(null),
    })
    .optional(),
});

export interface ClaudeLogin {
  email: string;
  /** The plan as Claude names it to a person. */
  plan: string | null;
  /** When the subscription began. */
  subscribedAt: string | null;
}

const cache = new Map<string, { stamp: string; login: ClaudeLogin | null }>();

export function claudeLogin(globalConfigFile: string): ClaudeLogin | null {
  let stamp: string;
  try {
    const stat = statSync(globalConfigFile);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
  const cached = cache.get(globalConfigFile);
  if (cached === undefined || cached.stamp !== stamp) {
    try {
      const account = LoginFileSchema.safeParse(
        JSON.parse(readFileSync(globalConfigFile, 'utf8')),
      ).data?.oauthAccount;
      const email = account?.emailAddress?.trim().slice(0, 256) ?? '';
      cache.set(globalConfigFile, {
        stamp,
        login:
          email === ''
            ? null
            : {
                email,
                plan: account?.planDisplayName?.trim().slice(0, 128) || null,
                subscribedAt: account?.subscriptionCreatedAt ?? null,
              },
      });
    } catch {
      // Keep the previous answer (if any) under its old stamp, so the next call tries again.
    }
  }
  return cache.get(globalConfigFile)?.login ?? null;
}

export function profileAccount(globalConfigFile: string): NativeAccount | null {
  const login = claudeLogin(globalConfigFile);
  return login === null
    ? null
    : {
        label: login.email,
        organization: null,
        subscription: login.plan,
        provider: 'claude',
      };
}
