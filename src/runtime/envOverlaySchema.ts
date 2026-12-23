import { z } from 'zod';

/**
 * Browser-safe schemas for per-session secret environment overlays.
 *
 * Kept strictly pure-Zod with zero Node/Bun imports because `ControlCreateSchema`,
 * `WakeRequestSchema`, and `AppGrantPublicSchema` are re-exported from `@stitchmux/client`.
 */

export const ENV_OVERLAY_LIMITS = {
  entries: 64,
  name: 128,
  value: 8_192,
} as const;

/** Matches `stitchkit/agent-executor`'s `EXECUTOR_ENV_KEY_PATTERN` so every native runtime accepts every validated key. */
export const SESSION_ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

const RESERVED_SESSION_ENV_PREFIXES = [
  'STITCHMUX_',
  'XDG_',
  'LD_',
  'DYLD_',
  'OPENCODE_SERVER_',
  'BASH_FUNC_',
] as const;

const RESERVED_SESSION_ENV_NAMES = new Set<string>([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'IFS',
  'ENV',
  'BASH_ENV',
  'CDPATH',
  'GLOBIGNORE',
  'PROMPT_COMMAND',
  'ZDOTDIR',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'FTP_PROXY',
  'BUN_OPTIONS',
  'BUN_CONFIG_REGISTRY',
  'BUN_INSTALL',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'RUBYOPT',
  'PERL5OPT',
  'PERL5LIB',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_DATA_DIR',
  'OPENCODE_PERMISSION',
  'CLAUDE_CONFIG_DIR',
  'IS_SANDBOX',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_HOME',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'ANTIGRAVITY_APP_DATA_DIR',
]);

/** Whether an environment variable name is reserved by POSIX, sandboxes, providers, or StitchMux. */
export function isReservedSessionEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (RESERVED_SESSION_ENV_NAMES.has(upper)) return true;
  return RESERVED_SESSION_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export const SessionEnvNameSchema = z
  .string()
  .min(1)
  .max(ENV_OVERLAY_LIMITS.name)
  .regex(
    SESSION_ENV_NAME_RE,
    'Session environment name must be an uppercase POSIX identifier',
  )
  .refine((name) => !isReservedSessionEnvName(name), {
    message: 'Reserved environment variable name is not allowed',
  });

export const SessionEnvEntrySchema = z
  .object({
    name: SessionEnvNameSchema,
    value: z
      .string()
      .max(ENV_OVERLAY_LIMITS.value)
      .refine((value) => !value.includes('\0'), {
        message: 'Session environment value cannot contain NUL bytes',
      }),
  })
  .strict();
export type SessionEnvEntry = z.infer<typeof SessionEnvEntrySchema>;

export const SessionEnvironmentSchema = z
  .array(SessionEnvEntrySchema)
  .max(ENV_OVERLAY_LIMITS.entries)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (seen.has(entry.name)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'name'],
          message: `Duplicate session environment name: ${entry.name}`,
        });
      }
      seen.add(entry.name);
    }
  });
export type SessionEnvironment = z.output<typeof SessionEnvironmentSchema>;
export type SessionEnvironmentInput = z.input<typeof SessionEnvironmentSchema>;

export const GrantSessionEnvironmentSchema = z
  .array(SessionEnvNameSchema)
  .max(ENV_OVERLAY_LIMITS.entries);
