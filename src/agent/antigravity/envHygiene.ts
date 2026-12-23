import { existsSync } from 'node:fs';
import { processEnv } from '../../env.ts';
import { PLATFORM } from '../../util/home.ts';

/**
 * Ambient environment variables stripped before spawning any `agy` subprocess so host-level
 * Google/Gemini/Chrome settings never silently override profile auth, project routing, or
 * auto-update behavior. Explicit per-session env overlays applied afterwards remain honored.
 */
const ANTIGRAVITY_STRIPPED_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'BROWSER',
  'CHROME_CRASHPAD_PIPE_NAME',
] as const;

const ANTIGRAVITY_STRIPPED_LOWER = new Set(
  ANTIGRAVITY_STRIPPED_ENV_KEYS.map((key) => key.toLowerCase()),
);

/**
 * Whether an ambient environment variable key must be stripped before launching any `agy`
 * subprocess (explicit strip list plus any `GEMINI_*`, `GOOGLE_*`, or `GCLOUD_*` variable).
 */
export function isAntigravityStrippedEnvKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    ANTIGRAVITY_STRIPPED_LOWER.has(lower) ||
    lower.startsWith('gemini_') ||
    lower.startsWith('google_') ||
    lower.startsWith('gcloud_')
  );
}

const LINUX_CA_BUNDLE_PATHS = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/pki/tls/cacert.pem',
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
  '/etc/ssl/cert.pem',
] as const;

/**
 * Resolve a system CA bundle path on Linux when neither `SSL_CERT_FILE` nor `SSL_CERT_DIR` is set
 * in `env`. Returns `null` on non-Linux hosts or when TLS roots are already configured.
 */
export function resolveAntigravityLinuxCaBundle(
  env: Readonly<Record<string, string | undefined>> = processEnv,
  platform: NodeJS.Platform = PLATFORM,
  fileExists: (path: string) => boolean = existsSync,
): string | null {
  if (platform !== 'linux') return null;
  if (env.SSL_CERT_FILE || env.SSL_CERT_DIR) return null;
  for (const candidate of LINUX_CA_BUNDLE_PATHS) {
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

/**
 * Extra environment entries injected into every `agy` launch (`profile.env` for ACP drivers and
 * explicit `env` overlays for direct CLI invocations). Uses `"true"` for
 * `AGY_CLI_DISABLE_AUTO_UPDATE` (matching `agy`'s interactive CLI check).
 */
export function antigravityManagedExtraEnv(opts: {
  readonly forceFileStorage?: boolean | undefined;
  readonly ambient?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
}): Record<string, string> {
  const extra: Record<string, string> = {
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
  if (opts.forceFileStorage === true) {
    extra.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  const ambient = opts.ambient ?? processEnv;
  const platform = opts.platform ?? PLATFORM;
  if (platform === 'linux') {
    const sslCertFile = ambient.SSL_CERT_FILE;
    const sslCertDir = ambient.SSL_CERT_DIR;
    if (sslCertFile || sslCertDir) {
      // Forward host TLS root overrides explicitly because StitchKit's `engineEnvironment` strips
      // `SSL_CERT_FILE` / `SSL_CERT_DIR` from ambient when constructing ACP subprocess env.
      if (sslCertFile) extra.SSL_CERT_FILE = sslCertFile;
      if (sslCertDir) extra.SSL_CERT_DIR = sslCertDir;
    } else {
      const caBundle = resolveAntigravityLinuxCaBundle(
        ambient,
        platform,
        opts.fileExists ?? existsSync,
      );
      if (caBundle !== null) {
        extra.SSL_CERT_FILE = caBundle;
      }
    }
  }
  return extra;
}

/**
 * Build a sanitized environment for direct `agy` subprocesses (`--version`, `usage --json`,
 * `acp --login`, `acp` logout): strips ambient Google/Gemini/Chrome overrides first, then applies
 * StitchMux's managed `agy` variables, then applies any explicit caller overlay last.
 */
export function buildAntigravityProcessEnv(
  opts: {
    readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
    readonly forceFileStorage?: boolean | undefined;
    readonly overlay?: Readonly<Record<string, string | undefined>> | undefined;
    readonly stripDisplay?: boolean | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly fileExists?: ((path: string) => boolean) | undefined;
  } = {},
): Record<string, string | undefined> {
  const base = opts.baseEnv ?? processEnv;
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (isAntigravityStrippedEnvKey(key)) continue;
    if (opts.stripDisplay === true && (key === 'DISPLAY' || key === 'WAYLAND_DISPLAY'))
      continue;
    out[key] = value;
  }
  Object.assign(
    out,
    antigravityManagedExtraEnv({
      forceFileStorage: opts.forceFileStorage,
      ambient: out,
      platform: opts.platform,
      fileExists: opts.fileExists,
    }),
  );
  if (opts.overlay) {
    for (const [key, value] of Object.entries(opts.overlay)) {
      if (value === undefined) delete out[key];
      else out[key] = value;
    }
  }
  return out;
}
