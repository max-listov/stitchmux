import { TOOL_PAYLOAD_LIMITS, type ToolLocation, type ToolObservation } from './toolSchema.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const REDACTED = '[REDACTED]';
const MAX_REDACT_DEPTH = 8;

const TOKEN_COUNT_KEYS = new Set([
  'tokens',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cached_tokens',
  'cached_input_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'reasoning_output_tokens',
  'thinking_tokens',
  'thought_tokens',
  'max_tokens',
  'used_tokens',
  'limit_tokens',
  'raw_limit_tokens',
  'window_tokens',
  'token_count',
  'token_usage',
]);

const SECRET_KEY_RE =
  /(?:^|_)(?:password|passwd|pwd|secret|token|api_?key|access_?key|private_?key|client_?secret|authorization|auth_?header|cookie|set_?cookie|credential|credentials|bearer|passphrase|signing_?key|webhook_?secret|ssh_?key|jwt)(?:$|_)/i;

const INLINE_SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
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

const PATH_KEYS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'TargetFile',
  'AbsolutePath',
  'NotebookPath',
  'notebook_path',
] as const;

const SEARCH_PATH_KEYS = ['SearchPath', 'DirectoryPath', 'SearchDirectory', 'cwd'] as const;
const LINE_KEYS = ['StartLine', 'start_line', 'startLine', 'line', 'offset'] as const;
const END_LINE_KEYS = ['EndLine', 'end_line', 'endLine'] as const;
const COMMAND_KEYS = ['CommandLine', 'command', 'cmd', 'script'] as const;
const SEARCH_QUERY_KEYS = ['Query', 'query', 'Pattern', 'pattern'] as const;
const FALLBACK_KEYS = [
  'description',
  'toolSummary',
  'url',
  'Url',
  'target',
  'prompt',
  'message',
  'title',
] as const;

const READ_TOOL_RE =
  /^(?:read_file|Read|view_file|read_resource|NotebookRead|imageView|LS|list_dir)$/i;
const EDIT_TOOL_RE =
  /^(?:edit_file|Edit|MultiEdit|write_file|Write|fileChange|apply_patch|NotebookEdit|create_file|str_replace)$/i;
const EXEC_TOOL_RE =
  /^(?:run_command|Bash|bash|commandExecution|exec_command|shell|local_shell|run_workflow)$/i;
const SEARCH_TOOL_RE =
  /^(?:grep|rg|Grep|Glob|search_web|WebSearch|webSearch|WebFetch|find_by_name|grep_search)$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
}

/** True when a key carries credential/secret material rather than ordinary token counters. */
export function isSecretKey(key: string, value?: unknown): boolean {
  const normalized = normalizeKey(key);
  if (TOKEN_COUNT_KEYS.has(normalized) && typeof value === 'number') return false;
  return SECRET_KEY_RE.test(normalized);
}

/** Scrub inline credential patterns from any tool string before projection. */
export function redactToolText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Recursively redact secret keys and inline secret patterns without throwing on cycles. */
export function redactToolValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactToolText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);
  if (depth >= MAX_REDACT_DEPTH) return '[DepthLimit]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactToolValue(item, depth + 1, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = isSecretKey(key, entry) ? REDACTED : redactToolValue(entry, depth + 1, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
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

function singleLineClip(text: string, maxChars: number): string {
  const flat = redactToolText(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars && encoder.encode(flat).byteLength <= maxChars) return flat;
  const clipped = clipUtf8(flat, maxChars, true).text;
  return clipped.length <= maxChars ? clipped : `${clipped.slice(0, maxChars - 1)}…`;
}

function shrinkValue(value: unknown, maxLeafBytes: number, maxArray: number, depth = 0): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  if (typeof value === 'string') return clipUtf8(value, maxLeafBytes, true).text;
  if (depth >= 4) return '…';
  if (Array.isArray(value)) {
    const items = value
      .slice(0, maxArray)
      .map((item) => shrinkValue(item, maxLeafBytes, maxArray, depth + 1));
    if (value.length > maxArray) items.push(`…(+${value.length - maxArray})`);
    return items;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = shrinkValue(entry, maxLeafBytes, maxArray, depth + 1);
    }
    return out;
  }
  return clipUtf8(String(value), maxLeafBytes, true).text;
}

/** Serialize and strictly bound a tool input or output value within `maxBytes` UTF-8 bytes. */
export function boundToolPayloadValue(
  value: unknown,
  maxBytes: number,
): { text: string | null; truncated: boolean } {
  if (value === undefined || value === null) return { text: null, truncated: false };
  const redacted = redactToolValue(value);
  if (typeof redacted === 'string') {
    if (redacted === '') return { text: null, truncated: false };
    return clipUtf8(redacted, maxBytes, true);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(redacted);
  } catch {
    return { text: null, truncated: false };
  }
  if (serialized === undefined) return { text: null, truncated: false };
  if (encoder.encode(serialized).byteLength <= maxBytes) {
    return { text: serialized, truncated: false };
  }
  // Shrink long string leaves first so valid JSON and short metadata keys (Path, CommandLine, Role) survive.
  for (const [leafBytes, maxArray] of [
    [256, 16],
    [96, 8],
    [48, 4],
  ] as const) {
    const candidate = JSON.stringify(shrinkValue(redacted, leafBytes, maxArray));
    if (candidate !== undefined && encoder.encode(candidate).byteLength <= maxBytes) {
      return { text: candidate, truncated: true };
    }
  }
  const clipped = clipUtf8(serialized, maxBytes, true);
  return { text: clipped.text, truncated: true };
}

function firstStringFromKeys(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = nonEmptyString(obj[key]);
    if (val !== null) return val;
  }
  return null;
}

function firstLineFromKeys(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = positiveInt(obj[key]);
    if (val !== null) return val;
  }
  return null;
}

/** Extract bounded, deduplicated file locations from tool input and optional ACP locations. */
export function extractToolLocations(
  input: unknown,
  explicitLocations?: readonly { path: string; line?: number | null | undefined }[],
): ToolLocation[] {
  const collected: ToolLocation[] = [];
  const seen = new Set<string>();
  let usedBytes = 0;

  const push = (rawPath: unknown, rawLine?: unknown) => {
    if (collected.length >= TOOL_PAYLOAD_LIMITS.maxLocations) return;
    const raw = nonEmptyString(rawPath);
    if (raw === null) return;
    const path = singleLineClip(raw, TOOL_PAYLOAD_LIMITS.locationPathMaxChars);
    if (path === '') return;
    const line = positiveInt(rawLine);
    const key = `${path}:${line ?? ''}`;
    if (seen.has(key)) return;
    const entryBytes = encoder.encode(path).byteLength + 16;
    if (usedBytes + entryBytes > TOOL_PAYLOAD_LIMITS.locationsTotalMaxBytes) return;
    seen.add(key);
    usedBytes += entryBytes;
    collected.push(line === null ? { path } : { path, line });
  };

  if (explicitLocations) {
    for (const loc of explicitLocations) push(loc.path, loc.line);
  }
  if (isPlainRecord(input)) {
    const line = firstLineFromKeys(input, LINE_KEYS);
    for (const key of PATH_KEYS) {
      if (key in input) push(input[key], line);
    }
    for (const key of SEARCH_PATH_KEYS) {
      if (key in input) push(input[key], null);
    }
    if (Array.isArray(input.changes)) {
      for (const change of input.changes) {
        if (isPlainRecord(change)) push(change.path ?? change.file_path, null);
      }
    }
  }
  return collected;
}

function summarizeUpdateSteps(input: Record<string, unknown>): string | null {
  if (!Array.isArray(input.steps)) return null;
  const steps = input.steps.filter(isPlainRecord);
  if (steps.length === 0) return '0 steps';
  const done = steps.filter((s) => s.status === 'done' || s.status === 'completed').length;
  const current = steps.find((s) => s.status === 'in_progress');
  const title = current ? nonEmptyString(current.title) : null;
  return title ? `${done}/${steps.length} · ${title}` : `${done}/${steps.length} steps`;
}

/** Extract a concise, redacted single-line summary describing the target of a tool invocation. */
export function extractToolSummary(
  toolName: string | null | undefined,
  input: unknown,
): string | null {
  if (!isPlainRecord(input)) return null;
  const name = toolName ?? '';

  if (name === 'update_steps') {
    const planSummary = summarizeUpdateSteps(input);
    return planSummary ? singleLineClip(planSummary, TOOL_PAYLOAD_LIMITS.summaryMaxChars) : null;
  }
  if (name === 'invoke_subagent') {
    const role = nonEmptyString(input.Role ?? input.role);
    const typeName = nonEmptyString(input.TypeName ?? input.typeName);
    if (role && typeName)
      return singleLineClip(`${role} (${typeName})`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    if (role ?? typeName)
      return singleLineClip(role ?? typeName ?? '', TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  if (name === 'send_message') {
    const recipient = nonEmptyString(input.Recipient ?? input.recipient);
    const message = nonEmptyString(input.Message ?? input.message);
    if (recipient && message)
      return singleLineClip(`→ ${recipient}: ${message}`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    if (recipient) return singleLineClip(`→ ${recipient}`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  if (name === 'manage_subagents' || name === 'manage_task') {
    const action = nonEmptyString(input.Action ?? input.action);
    const taskId = nonEmptyString(input.TaskId ?? input.taskId);
    const ids = Array.isArray(input.ConversationIds) ? input.ConversationIds.length : 0;
    if (action && taskId)
      return singleLineClip(`${action} ${taskId}`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    if (action && ids > 0)
      return singleLineClip(`${action} (${ids})`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    if (action) return singleLineClip(action, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  if (name === 'ask_question' || name === 'AskUserQuestion') {
    const firstQ =
      Array.isArray(input.questions) && isPlainRecord(input.questions[0])
        ? nonEmptyString(input.questions[0].question)
        : null;
    if (firstQ) return singleLineClip(firstQ, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  if (name === 'schedule') {
    const cron = nonEmptyString(input.CronExpression);
    const dur = positiveInt(input.DurationSeconds);
    const prompt = nonEmptyString(input.Prompt);
    const timing = cron ?? (dur !== null ? `${dur}s` : null);
    if (timing && prompt)
      return singleLineClip(`${timing} · ${prompt}`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    if (timing ?? prompt)
      return singleLineClip(timing ?? prompt ?? '', TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  if (name === 'run_workflow') {
    const desc = nonEmptyString(input.Description ?? input.ScriptPath);
    if (desc) return singleLineClip(desc, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  if (name === 'swarm') {
    const action = nonEmptyString(input.action);
    const label = nonEmptyString(input.name ?? input.title);
    if (action && label)
      return singleLineClip(`${action} ${label}`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    if (action) return singleLineClip(action, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }

  for (const key of COMMAND_KEYS) {
    const raw = input[key];
    if (typeof raw === 'string' && raw.trim() !== '') {
      return singleLineClip(raw, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    }
    if (Array.isArray(raw) && raw.every((part) => typeof part === 'string') && raw.length > 0) {
      return singleLineClip(raw.join(' '), TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    }
  }

  const filePath = firstStringFromKeys(input, PATH_KEYS);
  if (filePath !== null) {
    const startLine = firstLineFromKeys(input, LINE_KEYS);
    const endLine = firstLineFromKeys(input, END_LINE_KEYS);
    const range =
      startLine !== null && endLine !== null
        ? `:${startLine}-${endLine}`
        : startLine !== null
          ? `:${startLine}`
          : '';
    return singleLineClip(`${filePath}${range}`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }

  if (Array.isArray(input.changes) && input.changes.length > 0) {
    const paths = input.changes
      .filter(isPlainRecord)
      .map((c) => nonEmptyString(c.path ?? c.file_path))
      .filter((p): p is string => p !== null);
    if (paths.length === 1 && paths[0])
      return singleLineClip(paths[0], TOOL_PAYLOAD_LIMITS.summaryMaxChars);
    if (paths.length > 1)
      return singleLineClip(
        `${paths[0]} (+${paths.length - 1} more)`,
        TOOL_PAYLOAD_LIMITS.summaryMaxChars,
      );
  }

  const query = firstStringFromKeys(input, SEARCH_QUERY_KEYS);
  const searchPath = firstStringFromKeys(input, SEARCH_PATH_KEYS);
  if (query !== null && searchPath !== null) {
    return singleLineClip(`${query} in ${searchPath}`, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  if (query !== null) return singleLineClip(query, TOOL_PAYLOAD_LIMITS.summaryMaxChars);

  const fallback = firstStringFromKeys(input, FALLBACK_KEYS);
  if (fallback !== null) return singleLineClip(fallback, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  if (searchPath !== null) return singleLineClip(searchPath, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  return null;
}

/** Infer a normalized tool kind when the runtime did not supply one explicitly. */
export function inferToolKind(
  toolName: string | null | undefined,
  explicitKind?: string | null,
): string | null {
  const explicit = nonEmptyString(explicitKind);
  if (explicit !== null) return singleLineClip(explicit, TOOL_PAYLOAD_LIMITS.kindMaxChars);
  if (!toolName) return null;
  if (READ_TOOL_RE.test(toolName)) return 'read';
  if (EDIT_TOOL_RE.test(toolName)) return 'edit';
  if (EXEC_TOOL_RE.test(toolName)) return 'execute';
  if (SEARCH_TOOL_RE.test(toolName)) return 'search';
  return 'other';
}

export interface ToolPayloadInput {
  toolName?: string | null | undefined;
  title?: string | null | undefined;
  kind?: string | null | undefined;
  summary?: string | null | undefined;
  locations?: readonly { path: string; line?: number | null | undefined }[] | undefined;
  input?: unknown;
  output?: unknown;
}

export type ToolPayloadFields = Pick<
  ToolObservation,
  | 'title'
  | 'summary'
  | 'kind'
  | 'locations'
  | 'input'
  | 'inputTruncated'
  | 'output'
  | 'outputTruncated'
>;

/**
 * Single canonical bounded sanitizer for tool metadata across all five native drivers.
 * Guarantees secret redaction and strict byte budgets so tool observations never exceed frame limits.
 */
export function buildToolPayload(opts: ToolPayloadInput): ToolPayloadFields {
  const out: ToolPayloadFields = {};
  const titleRaw = nonEmptyString(opts.title);
  if (titleRaw !== null) {
    out.title = singleLineClip(titleRaw, TOOL_PAYLOAD_LIMITS.titleMaxChars);
  }
  const summaryRaw = nonEmptyString(opts.summary) ?? extractToolSummary(opts.toolName, opts.input);
  if (summaryRaw !== null) {
    out.summary = singleLineClip(summaryRaw, TOOL_PAYLOAD_LIMITS.summaryMaxChars);
  }
  const kind = inferToolKind(opts.toolName, opts.kind);
  if (kind !== null) {
    out.kind = kind;
  }
  const locations = extractToolLocations(opts.input, opts.locations);
  if (locations.length > 0) {
    out.locations = locations;
  }
  if (opts.input !== undefined) {
    const bounded = boundToolPayloadValue(opts.input, TOOL_PAYLOAD_LIMITS.inputMaxBytes);
    if (bounded.text !== null) {
      out.input = bounded.text;
      if (bounded.truncated) out.inputTruncated = true;
    }
  }
  if (opts.output !== undefined) {
    const bounded = boundToolPayloadValue(opts.output, TOOL_PAYLOAD_LIMITS.outputMaxBytes);
    if (bounded.text !== null) {
      out.output = bounded.text;
      if (bounded.truncated) out.outputTruncated = true;
    }
  }
  return out;
}
