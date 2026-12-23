const encoder = new TextEncoder();
const decoder = new TextDecoder();

const REDACTED = '[REDACTED]';

const INLINE_SECRET_PATTERNS: readonly [RegExp, string][] = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED,
  ],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTED],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/(Authorization|X-Api-Key|Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, `$1: ${REDACTED}`],
  [
    /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*)=([^\s'"`;|&]{4,}|'[^']*'|"[^"]*")/gi,
    `$1=${REDACTED}`,
  ],
  [/(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, `$1${REDACTED}:${REDACTED}@`],
];

const LOCAL_PATH_RE =
  /(^|[\s'"(=,;[{])(?:\/(?:Users|home|private|var|tmp|opt|etc|srv)\/|[A-Za-z]:\\)[^\s'",;)}\]]+/g;

/** UTF-8 byte length of a string (browser-safe, no Node Buffer dependency). */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Scrub inline credential patterns from any text before public projection. */
export function redactInlineSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Clip a string strictly to `maxBytes` UTF-8 bytes without splitting multi-byte code points. */
export function clipUtf8(
  text: string,
  maxBytes: number,
  ellipsis = false,
): { text: string; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  const suffix = ellipsis && maxBytes >= 4 ? '…' : '';
  const suffixBytes = suffix === '' ? 0 : encoder.encode(suffix).byteLength;
  let end = Math.max(0, maxBytes - suffixBytes);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: `${decoder.decode(bytes.subarray(0, end))}${suffix}`, truncated: true };
}

/**
 * Convert an internal runtime exception into a single-line public-safe failure message: drops
 * stack lines, scrubs inline credentials, and replaces local host filesystem paths.
 */
export function sanitizeRuntimeErrorMessage(
  error: unknown,
  fallback = 'Turn failed',
): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  const sanitized = redactInlineSecrets(firstLine)
    .replace(LOCAL_PATH_RE, '$1[path]')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitized.length > 0 ? sanitized : fallback;
}
