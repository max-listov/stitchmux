const ANTIGRAVITY_OAUTH_ORIGIN = 'https://accounts.google.com';
const ANTIGRAVITY_OAUTH_PATHNAME = '/o/oauth2/auth';
const ANTIGRAVITY_CODE_REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const ANTIGRAVITY_CALLBACK_ORIGIN = 'https://antigravity.google';
const ANTIGRAVITY_CALLBACK_PATHNAME = '/oauth-callback';

export const MAX_AUTHORIZATION_URL_LENGTH = 8_192;
const MAX_OAUTH_STATE_LENGTH = 512;
const MAX_CODE_LENGTH = 2_048;
const MAX_CALLBACK_URL_LENGTH = 4_096;

const BARE_CODE_RE = /^[\w./~+=-]{1,2048}$/;
const URL_TOKEN_RE = /https?:\/\/[^\s"'<>]+/g;
const OAUTH_CANDIDATE_RE =
  /^https?:\/\/accounts\.google\.com\/|oauth|redirect_uri=|response_type=/i;

export interface ParsedAntigravityAuthorizationUrl {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}

export type ParseAntigravityAuthorizationUrlResult =
  { ok: true; value: ParsedAntigravityAuthorizationUrl } | { ok: false; error: string };

/**
 * Strictly validate an OAuth authorization URL emitted by `agy acp --login`.
 * Never echoes raw URLs or `state` values in failure diagnostics.
 */
export function parseAntigravityAuthorizationUrl(
  rawUrl: string,
): ParseAntigravityAuthorizationUrlResult {
  const invalid: ParseAntigravityAuthorizationUrlResult = {
    ok: false,
    error: 'Antigravity returned an invalid Google OAuth authorization URL',
  };
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_AUTHORIZATION_URL_LENGTH ||
    /\s/.test(rawUrl)
  ) {
    return invalid;
  }
  const url = URL.parse(rawUrl);
  if (
    url === null ||
    url.origin !== ANTIGRAVITY_OAUTH_ORIGIN ||
    url.pathname !== ANTIGRAVITY_OAUTH_PATHNAME ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== ''
  ) {
    return invalid;
  }
  const responseTypes = url.searchParams.getAll('response_type');
  const redirectUris = url.searchParams.getAll('redirect_uri');
  const states = url.searchParams.getAll('state');
  const state = states[0] ?? '';
  if (
    responseTypes.length !== 1 ||
    responseTypes[0] !== 'code' ||
    redirectUris.length !== 1 ||
    redirectUris[0] !== ANTIGRAVITY_CODE_REDIRECT_URI ||
    states.length !== 1 ||
    state.length === 0 ||
    state.length > MAX_OAUTH_STATE_LENGTH ||
    /\s/.test(state)
  ) {
    return invalid;
  }
  return {
    ok: true,
    value: {
      authorizationUrl: rawUrl,
      redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI,
      state,
    },
  };
}

export type ParseAntigravityCodeOrUrlResult =
  { ok: true; value: string } | { ok: false; error: string };

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validate either a bare authorization code or a full `https://antigravity.google/oauth-callback`
 * redirect URL for `agy acp --login` stdin. Never includes raw `code` or `state` in errors.
 */
export function parseAntigravityCodeOrUrl(
  codeOrUrl: string,
  expectedState?: string,
): ParseAntigravityCodeOrUrlResult {
  if (/[\r\n]/.test(codeOrUrl)) {
    return {
      ok: false,
      error: 'Authorization code or callback URL must not contain line breaks',
    };
  }
  const value = codeOrUrl.trim();
  if (value.length === 0) {
    return { ok: false, error: 'Authorization code or callback URL must not be empty' };
  }
  if (/\s/.test(value)) {
    return {
      ok: false,
      error: 'Authorization code or callback URL must not contain whitespace',
    };
  }

  if (value.includes('://') || /^https?:/i.test(value)) {
    if (value.length > MAX_CALLBACK_URL_LENGTH) {
      return { ok: false, error: 'OAuth callback URL exceeds maximum allowed length' };
    }
    const url = URL.parse(value);
    if (
      url === null ||
      url.origin !== ANTIGRAVITY_CALLBACK_ORIGIN ||
      url.pathname !== ANTIGRAVITY_CALLBACK_PATHNAME ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return {
        ok: false,
        error: `OAuth callback URL must point to ${ANTIGRAVITY_CODE_REDIRECT_URI}`,
      };
    }
    const oauthError = url.searchParams.get('error');
    if (oauthError !== null && oauthError.length > 0) {
      const safeCode = /^[A-Za-z0-9_.-]{1,64}$/.test(oauthError)
        ? oauthError
        : 'oauth_error';
      return {
        ok: false,
        error:
          safeCode === 'access_denied'
            ? 'Google sign-in was cancelled or denied (access_denied)'
            : `Google OAuth callback returned error: ${safeCode}`,
      };
    }
    const states = url.searchParams.getAll('state');
    if (expectedState !== undefined) {
      if (states.length !== 1 || states[0] !== expectedState) {
        return {
          ok: false,
          error: 'OAuth callback state does not match the active sign-in flow',
        };
      }
    } else if (states.length > 1) {
      return {
        ok: false,
        error: 'OAuth callback URL contains multiple state parameters',
      };
    }
    const codes = url.searchParams.getAll('code');
    const code = codes[0] ?? '';
    if (
      codes.length !== 1 ||
      code.length === 0 ||
      code.length > MAX_CODE_LENGTH ||
      /\s/.test(code) ||
      hasControlChar(code)
    ) {
      return {
        ok: false,
        error: 'OAuth callback URL must contain one valid authorization code',
      };
    }
    return { ok: true, value };
  }

  if (value.length > MAX_CODE_LENGTH || !BARE_CODE_RE.test(value)) {
    return { ok: false, error: 'Invalid Antigravity authorization code or callback URL' };
  }
  return { ok: true, value };
}

export type AuthUrlLineInspection =
  | { kind: 'valid'; parsed: ParsedAntigravityAuthorizationUrl }
  | { kind: 'invalid'; error: string }
  | null;

export function inspectLineForAuthUrl(line: string): AuthUrlLineInspection {
  const matches = line.match(URL_TOKEN_RE);
  if (!matches) return null;
  let invalidError: string | null = null;
  for (const raw of matches) {
    const candidate = raw.replace(/[),.;]+$/, '');
    const parsed = parseAntigravityAuthorizationUrl(candidate);
    if (parsed.ok) return { kind: 'valid', parsed: parsed.value };
    if (OAUTH_CANDIDATE_RE.test(candidate)) invalidError = parsed.error;
  }
  return invalidError === null ? null : { kind: 'invalid', error: invalidError };
}
