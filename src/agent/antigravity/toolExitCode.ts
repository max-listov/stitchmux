import { isRecord } from '../transcript/normalize.ts';
import { stripTimestampHeaders } from './transcript.ts';

export type AntigravityToolOutcome = 'succeeded' | 'interrupted' | 'failed';

export interface ResolvedAntigravityToolOutcome {
  readonly outcome: AntigravityToolOutcome;
  readonly exitCode: number | null;
}

const EXECUTE_TOOL_NAMES = new Set<string>([
  'run_command',
  'bash',
  'exec_command',
  'shell',
  'local_shell',
]);

// Anchored strictly to the first line after Antigravity's timestamp headers so arbitrary command
// stdout like `echo "Exit code: 1"` can never spoof a failure exit code.
const COMMAND_EXITED_HEADER_RE = /^Command exited with code (-?\d+)\.?(?:[ \t]*(?:\r?\n|$))/;

function parseInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(parsed) ? parsed : null;
    }
  }
  return null;
}

function extractExitCodeFromTextHeader(text: string): number | null {
  const cleaned = stripTimestampHeaders(text);
  const match = COMMAND_EXITED_HEADER_RE.exec(cleaned);
  if (match === null) return null;
  const parsed = Number.parseInt(match[1] ?? '', 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Whether `toolName` is a shell/command execution tool whose non-zero exit code marks failure. */
export function isAntigravityExecuteTool(toolName: string | null | undefined): boolean {
  if (typeof toolName !== 'string') return false;
  return EXECUTE_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

/**
 * Extract the process exit code from an Antigravity tool result.
 *
 * Checks structured `exitCode` / `exit_code` fields first, then falls back strictly to the
 * anchored leading `Command exited with code <N>.` header (after stripping `Created At:` /
 * `Completed At:` lines). Never scans arbitrary command stdout.
 */
export function extractAntigravityExitCode(rawOutput: unknown): number | null {
  if (typeof rawOutput === 'string') {
    return extractExitCodeFromTextHeader(rawOutput);
  }
  if (!isRecord(rawOutput)) return null;

  const structured = parseInteger(rawOutput.exitCode ?? rawOutput.exit_code);
  if (structured !== null) return structured;

  for (const key of ['output', 'stdout', 'text', 'message', 'content']) {
    const candidate = rawOutput[key];
    if (typeof candidate === 'string' && candidate.length > 0) {
      const fromHeader = extractExitCodeFromTextHeader(candidate);
      if (fromHeader !== null) return fromHeader;
    }
  }

  return null;
}

/**
 * Resolve final tool outcome and numeric exit code for an Antigravity tool result.
 *
 * For execute tools (`run_command`, `Bash`, `exec_command`, `shell`, `local_shell`), a non-zero
 * extracted exit code promotes the outcome to `'failed'`. Zero exit code, absent exit code, or
 * non-execute tools preserve `fallbackOutcome`.
 */
export function resolveAntigravityToolOutcome(
  toolName: string | null | undefined,
  rawOutput: unknown,
  fallbackOutcome: AntigravityToolOutcome,
): ResolvedAntigravityToolOutcome {
  if (!isAntigravityExecuteTool(toolName)) {
    return { outcome: fallbackOutcome, exitCode: null };
  }
  const exitCode = extractAntigravityExitCode(rawOutput);
  if (exitCode !== null && exitCode !== 0) {
    return { outcome: 'failed', exitCode };
  }
  return { outcome: fallbackOutcome, exitCode };
}
