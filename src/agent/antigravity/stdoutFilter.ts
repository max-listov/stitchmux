// Strip ANSI SGR/CSI escape sequences before inspecting non-JSON stdout banners.
const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

// Interactive OAuth login prompts printed by `agy` when a profile is not authenticated.
// In a non-login ACP session these block `initialize` until timeout unless rejected immediately.
const OAUTH_PROMPT_PATTERNS: readonly RegExp[] = [
  /open\s+the\s+following\s+link\s+to\s+authenticate/i,
  /open\s+this\s+link\s+in\s+a\s+browser\s+to\s+log\s+in/i,
  /https:\/\/accounts\.google\.com\/o\/oauth2\/auth(?:\b|[/?#])/i,
];

// Known safe diagnostic/banner lines `agy` (Go/Node/CLI wrappers) may emit before or between
// JSON-RPC frames on stdout. Unknown non-JSON lines still pass through so the JSON-RPC parser
// fails closed rather than silently swallowing unexpected errors.
const DIAGNOSTIC_BANNER_PATTERNS: readonly RegExp[] = [
  /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}/,
  /^\[(?:antigravity|agy|acp|info|warn|warning|debug)\]/i,
  /^(?:antigravity|agy)(?:\s+cli)?(?:\s+v?\d|[:\s])/i,
  /^(?:Warning|WARNING|INFO|DEBUG|DeprecationWarning|ExperimentalWarning):/,
  /^\(node:\d+\)\s+/,
];

export class AntigravityInteractiveAuthError extends Error {
  readonly code = 'ANTIGRAVITY_INTERACTIVE_AUTH_REQUIRED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AntigravityInteractiveAuthError';
  }
}

/**
 * StitchKit `AcpDriverConfig.stdoutLineFilter` for Antigravity ACP (`agy acp`).
 *
 * - Passes (`true`) any JSON-RPC object frame (starts with `{` after optional BOM/whitespace),
 *   without inspecting its contents so ordinary assistant text mentioning OAuth URLs is untouched.
 * - Throws {@link AntigravityInteractiveAuthError} on unexpected interactive OAuth login prompts so
 *   `initialize` fails fast with an actionable message instead of hanging for 60 s.
 * - Drops (`false`) empty lines and known safe diagnostic non-JSON banners.
 */
export function antigravityStdoutLineFilter(line: string): boolean {
  const withoutBom = line.startsWith('\uFEFF') ? line.slice(1) : line;
  const trimmedStart = withoutBom.trimStart();
  if (trimmedStart.length === 0) return false;
  if (trimmedStart.startsWith('{')) return true;

  const plain = trimmedStart.replace(ANSI_CSI_RE, '').trim();
  if (plain.length === 0) return false;

  for (const pattern of OAUTH_PROMPT_PATTERNS) {
    if (pattern.test(plain)) {
      throw new AntigravityInteractiveAuthError(
        'Antigravity ACP emitted an interactive OAuth login prompt on stdout; sign the profile in before starting an ACP session.',
      );
    }
  }

  for (const pattern of DIAGNOSTIC_BANNER_PATTERNS) {
    if (pattern.test(plain)) return false;
  }

  return true;
}
