import { lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isRecord } from '../../util/record.ts';
import { num, str } from '../transcript/normalize.ts';
import { antigravityManagedPath, readManagedFileUtf8 } from './managedPath.ts';

const MAX_FULL_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

const TRAILING_AGY_METADATA_TAGS = [
  'ADDITIONAL_METADATA',
  'USER_SETTINGS_CHANGE',
] as const;

function stripTrailingAntigravityBlock(text: string): string | null {
  const trimmed = text.trimEnd();
  for (const tag of TRAILING_AGY_METADATA_TAGS) {
    const closeTag = `</${tag}>`;
    if (!trimmed.endsWith(closeTag)) continue;
    const openTag = `<${tag}>`;
    const openIdx = trimmed.lastIndexOf(openTag);
    if (openIdx < 0) continue;
    let cut = openIdx;
    if (cut >= 2 && trimmed.slice(cut - 2, cut) === '\r\n') cut -= 2;
    else if (cut >= 1 && trimmed[cut - 1] === '\n') cut -= 1;
    return trimmed.slice(0, cut);
  }
  return null;
}

/**
 * Strip Antigravity CLI's synthetic `<USER_REQUEST>…</USER_REQUEST>` wrapper and trailing
 * `<ADDITIONAL_METADATA>…</ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>…</USER_SETTINGS_CHANGE>`
 * blocks from `USER_INPUT.content`.
 *
 * Fail-closed: plain messages without `<USER_REQUEST>` and truncated/unclosed wrappers are
 * returned unchanged. Stripping known trailing sibling blocks from the end via `lastIndexOf`
 * ensures literal `<USER_REQUEST>`, `</USER_REQUEST>`, or `<ADDITIONAL_METADATA>` tags quoted
 * inside the user's message body are preserved verbatim.
 */
export function unwrapAntigravityUserInput(raw: string): string {
  if (!raw.startsWith('<USER_REQUEST>')) return raw;
  const openEnd = raw.startsWith('<USER_REQUEST>\r\n')
    ? '<USER_REQUEST>\r\n'.length
    : raw.startsWith('<USER_REQUEST>\n')
      ? '<USER_REQUEST>\n'.length
      : '<USER_REQUEST>'.length;
  if (
    openEnd === '<USER_REQUEST>'.length &&
    !raw.slice(openEnd).startsWith('</USER_REQUEST>')
  ) {
    return raw;
  }

  let candidate = raw;
  for (;;) {
    const stripped = stripTrailingAntigravityBlock(candidate);
    if (stripped === null) break;
    candidate = stripped;
  }

  const trimmedEnd = candidate.trimEnd();
  if (!trimmedEnd.endsWith('</USER_REQUEST>')) return raw;

  let innerEnd = trimmedEnd.length - '</USER_REQUEST>'.length;
  if (innerEnd > openEnd && trimmedEnd.endsWith('\r\n</USER_REQUEST>')) innerEnd -= 2;
  else if (innerEnd > openEnd && trimmedEnd.endsWith('\n</USER_REQUEST>')) innerEnd -= 1;
  if (innerEnd < openEnd) return raw;
  return trimmedEnd.slice(openEnd, innerEnd);
}

/** Whether an Antigravity compact transcript entry reports `content` in `truncated_fields`. */
export function isAntigravityContentTruncated(entry: Record<string, unknown>): boolean {
  return (
    Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content')
  );
}

/** Whether an Antigravity compact transcript entry reports `tool_calls` in `truncated_fields`. */
export function isAntigravityToolCallsTruncated(entry: Record<string, unknown>): boolean {
  return (
    Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('tool_calls')
  );
}

function fullTranscriptSiblingPath(transcriptPath: string | undefined): string | null {
  if (!transcriptPath || basename(transcriptPath) !== 'transcript.jsonl') return null;
  const logsDir = dirname(transcriptPath);
  const sysGenDir = dirname(logsDir);
  const convDir = dirname(sysGenDir);
  const brainDir = dirname(convDir);
  if (
    basename(logsDir) === 'logs' &&
    basename(sysGenDir) === '.system_generated' &&
    basename(brainDir) === 'brain'
  ) {
    const dataDir = dirname(brainDir);
    const convId = basename(convDir);
    return antigravityManagedPath(
      dataDir,
      ['brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl'],
      'file',
    );
  }
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  try {
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return fullPath;
  } catch {
    return null;
  }
}

function parseFullContentLine(
  raw: string | undefined,
  expectedType?: string,
): { stepIndex: number | null; type: string; content: string } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (expectedType !== undefined && !trimmed.includes(`"${expectedType}"`)) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed) || isAntigravityContentTruncated(parsed)) {
      return null;
    }
    const type = str(parsed.type);
    if (!type || (expectedType !== undefined && type !== expectedType)) return null;
    const content = str(parsed.content);
    if (content === null || content === '') return null;
    return { stepIndex: num(parsed.step_index), type, content };
  } catch {
    return null;
  }
}

function parseFullToolCallsLine(
  raw: string | undefined,
): { stepIndex: number | null; toolCalls: unknown[] } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.includes('"PLANNER_RESPONSE"') || !trimmed.includes('"tool_calls"'))
    return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed) || isAntigravityToolCallsTruncated(parsed)) {
      return null;
    }
    if (str(parsed.type) !== 'PLANNER_RESPONSE' || !Array.isArray(parsed.tool_calls))
      return null;
    return { stepIndex: num(parsed.step_index), toolCalls: parsed.tool_calls };
  } catch {
    return null;
  }
}

export interface FullTranscriptLookup {
  content(lineNo: number, stepIndex: number, expectedType: string): string | null;
  toolCalls(lineNo: number, stepIndex: number): unknown[] | null;
}

/**
 * Lazy resolver for truncated `content` and `tool_calls` entries in compact `transcript.jsonl`,
 * reading the untruncated matching entry from sibling `transcript_full.jsonl` at most once.
 *
 * Fail-closed: returns `null` if `transcript_full.jsonl` is absent, unreadable, or lacks a
 * matching non-truncated entry for `(lineNo, stepIndex)`.
 */
export function createFullTranscriptLookup(
  transcriptPath: string | undefined,
): FullTranscriptLookup {
  let loaded = false;
  let fullLines: string[] | null = null;
  let contentByStep: Map<string, string> | null = null;
  let toolCallsByStep: Map<number, unknown[]> | null = null;

  const ensureLoaded = (): string[] | null => {
    if (!loaded) {
      loaded = true;
      const fullPath = fullTranscriptSiblingPath(transcriptPath);
      if (fullPath !== null) {
        const raw = readManagedFileUtf8(fullPath, MAX_FULL_TRANSCRIPT_BYTES);
        fullLines = raw === null ? null : raw.split('\n');
      }
    }
    return fullLines;
  };

  return {
    content(lineNo: number, stepIndex: number, expectedType: string): string | null {
      const lines = ensureLoaded();
      if (lines === null) return null;

      // Fast path: 1-to-1 line alignment between transcript.jsonl and transcript_full.jsonl.
      const direct = parseFullContentLine(lines[lineNo - 1], expectedType);
      if (direct !== null && (direct.stepIndex ?? lineNo) === stepIndex) {
        return direct.content;
      }

      // Fallback: match by exact (type, step_index) (covers tail-sliced reads whose baseLine === 1).
      if (contentByStep === null) {
        contentByStep = new Map<string, string>();
        for (const raw of lines) {
          const parsed = parseFullContentLine(raw);
          if (parsed !== null && parsed.stepIndex !== null) {
            contentByStep.set(`${parsed.type}:${parsed.stepIndex}`, parsed.content);
          }
        }
      }
      return contentByStep.get(`${expectedType}:${stepIndex}`) ?? null;
    },

    toolCalls(lineNo: number, stepIndex: number): unknown[] | null {
      const lines = ensureLoaded();
      if (lines === null) return null;

      const direct = parseFullToolCallsLine(lines[lineNo - 1]);
      if (direct !== null && (direct.stepIndex ?? lineNo) === stepIndex) {
        return direct.toolCalls;
      }

      if (toolCallsByStep === null) {
        toolCallsByStep = new Map<number, unknown[]>();
        for (const raw of lines) {
          const parsed = parseFullToolCallsLine(raw);
          if (parsed !== null && parsed.stepIndex !== null) {
            toolCallsByStep.set(parsed.stepIndex, parsed.toolCalls);
          }
        }
      }
      return toolCallsByStep.get(stepIndex) ?? null;
    },
  };
}
