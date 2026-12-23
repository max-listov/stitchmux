import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * Until when the ChatGPT subscription of a Codex home is paid, from the claims of its own identity
 * token. Only the date leaves this file; the token is neither kept nor reported.
 */
const AuthFileSchema = z.object({ tokens: z.object({ id_token: z.string() }) });
const ClaimsSchema = z.object({
  'https://api.openai.com/auth': z.object({
    chatgpt_subscription_active_until: z.iso
      .datetime({ offset: true })
      .nullish()
      .catch(null),
  }),
});

const cache = new Map<string, { stamp: string; until: string | null }>();

/** Null when the token does not say, and when what it says has passed: a renewed plan keeps the old
 *  date in the token until the vendor writes a new one. */
export function codexPaidUntil(codexHome: string, now = Date.now()): string | null {
  const file = join(codexHome, 'auth.json');
  let stamp: string;
  try {
    const stat = statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
  let known = cache.get(file);
  if (known?.stamp !== stamp) {
    known = { stamp, until: readUntil(file) };
    cache.set(file, known);
  }
  return known.until !== null && Date.parse(known.until) > now ? known.until : null;
}

function readUntil(file: string): string | null {
  try {
    const { tokens } = AuthFileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    const claims = ClaimsSchema.parse(
      JSON.parse(
        Buffer.from(tokens.id_token.split('.')[1] ?? '', 'base64url').toString('utf8'),
      ),
    );
    return (
      claims['https://api.openai.com/auth'].chatgpt_subscription_active_until ?? null
    );
  } catch {
    return null; // a parse error quotes its input, so it is not reported
  }
}
