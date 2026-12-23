import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import { isRecord } from '../../util/record.ts';
import { str } from '../transcript/normalize.ts';
import { extractAcpToolMeta } from './acpMeta.ts';
import { antigravityManagedPath, readManagedFileUtf8 } from './managedPath.ts';
import { decodeAntigravityArgs } from './plan.ts';
import { ANTIGRAVITY_UUID_RE } from './subagentDb.ts';

const INITIAL_TAIL_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 512 * 1024;
const MAX_INBOX_DIRECTORY_FILES = 512;
const MAX_INBOX_MESSAGE_FILES = 64;
const MAX_INBOX_FILE_BYTES = 64 * 1024;
const HIGH_PRIORITY_MESSAGE = 'MESSAGE_PRIORITY_HIGH';

/** Tools that are unconditionally asynchronous at call time (`schedule`). */
const BACKGROUND_CAPABLE_TOOLS = new Set(['schedule']);

/**
 * Whether an ACP `tool-call` is immediately asynchronous at call time (`schedule` or a daemon
 * `run_command` with `IsDaemon: true`). Ordinary `run_command` starts as foreground and leaves
 * `openForegroundTools` only once `transcript.jsonl` confirms `Tool is running as a background task`.
 */
function isImmediatelyBackgroundTool(
  delta: Pick<Extract<ExecutorDelta, { type: 'tool-call' }>, 'toolName' | 'input'>,
): boolean {
  if (BACKGROUND_CAPABLE_TOOLS.has(delta.toolName)) return true;
  if (delta.toolName === 'run_command') {
    const decoded = decodeAntigravityArgs(delta.input);
    if (isRecord(decoded)) {
      const flag = decoded.IsDaemon ?? decoded.isDaemon;
      return flag === true || flag === 'true';
    }
  }
  return false;
}

/** Whether an ACP `tool-call` delta already carries a terminal status (`completed` / `failed`). */
function isTerminalToolCall(
  delta: Pick<Extract<ExecutorDelta, { type: 'tool-call' }>, 'provider'>,
): boolean {
  const status = extractAcpToolMeta(delta.provider)?.status?.toLowerCase();
  return status === 'completed' || status === 'failed';
}

export interface LatestTranscriptStep {
  readonly stepIndex: number;
  readonly type: string;
  readonly status: string;
  readonly hasToolCalls: boolean;
}

export type TranscriptTailRead =
  | { readonly exists: false }
  | { readonly exists: true; readonly step: LatestTranscriptStep | null };

function readTailChunk(path: string, size: number, maxBytes: number): Buffer | null {
  const start = size > maxBytes ? size - maxBytes : 0;
  const length = size - start;
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let fd: number | null = null;
  let bytesRead = 0;
  try {
    fd = openSync(path, 'r');
    while (bytesRead < length) {
      const n = readSync(fd, buf, bytesRead, length - bytesRead, start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on read-only fd
      }
    }
  }
  return buf.subarray(0, bytesRead);
}

function parseStepLine(line: string): LatestTranscriptStep | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const stepIndex =
    typeof parsed.step_index === 'number' &&
    Number.isInteger(parsed.step_index) &&
    parsed.step_index >= 0
      ? parsed.step_index
      : null;
  const type = str(parsed.type);
  const status = str(parsed.status);
  if (stepIndex === null || !type || !status) return null;
  const hasToolCalls = Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0;
  return { stepIndex, type, status, hasToolCalls };
}

function extractLastCompleteLine(buf: Buffer, truncatedAtStart: boolean): string | null {
  let end = buf.length;
  while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d)) {
    end -= 1;
  }
  if (end === 0) return null;
  const prevNewline = buf.lastIndexOf(0x0a, end - 1);
  if (prevNewline < 0) {
    if (truncatedAtStart) return null;
    return buf.subarray(0, end).toString('utf8').trim() || null;
  }
  return (
    buf
      .subarray(prevNewline + 1, end)
      .toString('utf8')
      .trim() || null
  );
}

/**
 * Cached O(1) tail reader for Antigravity's append-only `transcript.jsonl`.
 * Returns the latest completed step metadata without re-scanning megabyte transcripts.
 */
export class TranscriptTailStepReader {
  private cachedPath: string | null = null;
  private cachedStamp = '';
  private cachedResult: TranscriptTailRead = { exists: false };

  read(path: string | null): TranscriptTailRead {
    if (path === null) return { exists: false };
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(path);
    } catch {
      this.cachedPath = null;
      this.cachedStamp = '';
      return { exists: false };
    }
    const stamp = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    if (this.cachedPath === path && this.cachedStamp === stamp) {
      return this.cachedResult;
    }
    let result: TranscriptTailRead;
    if (stat.size === 0) {
      result = { exists: true, step: null };
    } else {
      let step: LatestTranscriptStep | null = null;
      for (const windowBytes of [INITIAL_TAIL_BYTES, MAX_TAIL_BYTES]) {
        const chunk = readTailChunk(path, stat.size, windowBytes);
        if (chunk === null) break;
        const truncatedAtStart = stat.size > windowBytes;
        const lastLine = extractLastCompleteLine(chunk, truncatedAtStart);
        if (lastLine !== null) {
          step = parseStepLine(lastLine);
          break;
        }
        if (!truncatedAtStart) break;
      }
      result = { exists: true, step };
    }
    this.cachedPath = path;
    this.cachedStamp = stamp;
    this.cachedResult = result;
    return result;
  }

  clear(): void {
    this.cachedPath = null;
    this.cachedStamp = '';
    this.cachedResult = { exists: false };
  }
}

function parseReadReceipts(raw: string): Set<string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const readIds = new Set<string>();
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'boolean') return null;
    if (value) readIds.add(key);
  }
  return readIds;
}

/**
 * Check whether an Antigravity conversation's managed `.system_generated/messages/` inbox holds
 * at least one unread `MESSAGE_PRIORITY_HIGH` wake message not yet acknowledged in `read.json`.
 *
 * Strictly bounded (max 512 directory entries, max 64 unread `.json` files, max 64 KiB per file),
 * refuses symlinks via `antigravityManagedPath` and `O_NOFOLLOW`, and fails open (`false`) when
 * the inbox directory is absent, unreadable, over cap, or carries malformed `read.json`.
 */
export function hasPendingAntigravityReply(
  dataDir: string,
  conversationId: string,
): boolean {
  const normalizedId = conversationId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalizedId)) return false;
  const inboxSegments = ['brain', normalizedId, '.system_generated', 'messages'] as const;
  const inboxDir = antigravityManagedPath(dataDir, inboxSegments, 'directory');
  if (inboxDir === null) return false;

  let entries: string[];
  try {
    entries = readdirSync(inboxDir);
  } catch {
    return false;
  }
  if (entries.length === 0 || entries.length > MAX_INBOX_DIRECTORY_FILES) return false;

  const messageNames = entries.filter(
    (name) => name.endsWith('.json') && name !== 'read.json',
  );
  if (messageNames.length === 0) return false;

  let readIds = new Set<string>();
  if (entries.includes('read.json')) {
    const readJsonPath = antigravityManagedPath(
      dataDir,
      [...inboxSegments, 'read.json'],
      'file',
    );
    if (readJsonPath === null) return false;
    const rawReceipts = readManagedFileUtf8(readJsonPath, MAX_INBOX_FILE_BYTES);
    if (rawReceipts === null) return false;
    const parsedReceipts = parseReadReceipts(rawReceipts);
    if (parsedReceipts === null) return false;
    readIds = parsedReceipts;
  }

  const unreadNames = messageNames.filter(
    (name) => !readIds.has(name.slice(0, -5)) && !readIds.has(name),
  );
  if (unreadNames.length === 0 || unreadNames.length > MAX_INBOX_MESSAGE_FILES)
    return false;

  for (const name of unreadNames) {
    const filePath = antigravityManagedPath(dataDir, [...inboxSegments, name], 'file');
    if (filePath === null) continue;
    const raw = readManagedFileUtf8(filePath, MAX_INBOX_FILE_BYTES);
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const id = str(parsed.id);
    if (id !== null && readIds.has(id)) continue;
    if (str(parsed.priority) === HIGH_PRIORITY_MESSAGE) return true;
  }
  return false;
}

/**
 * Tracks whether the lead Antigravity agent has finished its current response step and is now
 * parked waiting for running subagents, background tasks, or scheduled waits while `agy acp`
 * keeps the underlying `session/prompt` RPC open.
 *
 * Fail-closed: requires assistant text output after the latest reasoning/tool step, active
 * background work, a quiet settle window, and — whenever an on-disk `transcript.jsonl` is present
 * (or any foreground tool call never received an ACP `tool-result`) — a confirmed terminal
 * `PLANNER_RESPONSE` (`status: "DONE"`, no `tool_calls`) strictly newer than the turn's baseline
 * `step_index`. If `transcript.jsonl` is absent or unreadable while foreground tools remain open,
 * stays fail-closed (`false`).
 */
export class AntigravityBackgroundWaitTracker {
  private tailReader = new TranscriptTailStepReader();
  private baselineStepIndex = -1;
  private hadAssistantText = false;
  private openForegroundTools = new Set<string>();
  private lastDeltaAt = 0;

  beginLogicalTurn(transcriptPath: string | null, now = Date.now()): void {
    const tail = this.tailReader.read(transcriptPath);
    this.baselineStepIndex = tail.exists && tail.step !== null ? tail.step.stepIndex : -1;
    this.hadAssistantText = false;
    this.openForegroundTools.clear();
    this.lastDeltaAt = now;
  }

  reset(): void {
    this.baselineStepIndex = -1;
    this.hadAssistantText = false;
    this.openForegroundTools.clear();
    this.lastDeltaAt = 0;
  }

  get hasOpenForegroundTools(): boolean {
    return this.openForegroundTools.size > 0;
  }

  /**
   * True once assistant text has arrived after the latest tool/reasoning delta. Open foreground
   * tools do not suppress scheduling the settle check because a dropped ACP `tool-result` is
   * reconciled fail-closed against `transcript.jsonl` inside `canEnterBackgroundWait`.
   */
  get awaitingSettle(): boolean {
    return this.hadAssistantText;
  }

  /** Release a previously open foreground tool (e.g. `run_command` confirmed moved to background). */
  markToolBackgrounded(callId: string): boolean {
    return this.openForegroundTools.delete(callId);
  }

  msUntilEligible(now: number, settleMs: number): number {
    if (!this.awaitingSettle) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.lastDeltaAt + settleMs - now);
  }

  observeDelta(delta: ExecutorDelta, now = Date.now()): void {
    switch (delta.type) {
      case 'tool-call':
        this.hadAssistantText = false;
        if (!isImmediatelyBackgroundTool(delta) && !isTerminalToolCall(delta)) {
          this.openForegroundTools.add(delta.callId);
        }
        this.lastDeltaAt = now;
        return;
      case 'tool-result':
        this.openForegroundTools.delete(delta.callId);
        this.hadAssistantText = false;
        this.lastDeltaAt = now;
        return;
      case 'reasoning':
      case 'request':
        this.hadAssistantText = false;
        this.lastDeltaAt = now;
        return;
      case 'text':
        this.hadAssistantText = true;
        this.lastDeltaAt = now;
        return;
      case 'context-usage':
      case 'plan':
        this.lastDeltaAt = now;
        return;
      default:
        return;
    }
  }

  canEnterBackgroundWait(input: {
    readonly now: number;
    readonly settleMs: number;
    readonly hasActiveBackgroundWork: boolean;
    readonly transcriptPath: string | null;
    readonly dataDir?: string | null;
    readonly conversationId?: string | null;
  }): boolean {
    if (!this.hadAssistantText) return false;
    if (!input.hasActiveBackgroundWork) return false;
    if (input.now - this.lastDeltaAt < input.settleMs) return false;
    const tail = this.tailReader.read(input.transcriptPath);
    const terminalTranscriptStep =
      tail.exists &&
      tail.step !== null &&
      tail.step.type === 'PLANNER_RESPONSE' &&
      tail.step.status === 'DONE' &&
      !tail.step.hasToolCalls &&
      tail.step.stepIndex > this.baselineStepIndex;
    if (this.openForegroundTools.size > 0) {
      // A dropped ACP `tool-result` may only be reconciled once on-disk `transcript.jsonl`
      // proves a terminal `PLANNER_RESPONSE DONE` without pending `tool_calls`. Missing or
      // non-terminal transcripts remain strictly fail-closed.
      if (!terminalTranscriptStep) return false;
    } else if (tail.exists && !terminalTranscriptStep) {
      return false;
    }
    if (
      input.dataDir &&
      input.conversationId &&
      hasPendingAntigravityReply(input.dataDir, input.conversationId)
    ) {
      return false;
    }
    return true;
  }
}
