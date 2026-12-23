import { existsSync, readFileSync } from 'node:fs';
import {
  antigravityTranscriptPath,
  parseAntigravityTranscript,
} from '../agent/antigravity/transcript.ts';
import { parseClaudeTranscript } from '../agent/claude/transcript.ts';
import { parseTranscriptMessageEnvelope } from '../chat/envelope.ts';
import { refusals } from '../control/schema/refusals.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { readSelection } from '../runtime/selection.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import type { MachineConfig, Session, TranscriptMessage } from '../types.ts';
import { nativeTranscriptPath } from './claude.ts';
import {
  type ControlHandoffRead,
  type ControlHandoffResult,
  ControlHandoffResultSchema,
  HANDOFF_LIMITS,
  type HandoffMessage,
  type HandoffNotTransferredKind,
} from './handoffSchema.ts';
import { boundedText } from './history.ts';
import { HISTORY_LIMITS } from './schema.ts';
import { readNativeHistory } from './service.ts';

const MAX_HISTORY_PAGES = 4;

const NOT_TRANSFERRED: readonly HandoffNotTransferredKind[] = [
  'attachments',
  'hiddenReasoning',
  'internalToolState',
];

interface CollectedProse {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly turnId: string;
  readonly itemId: string;
}

function normalizeUserText(raw: string): string {
  const envelope = parseTranscriptMessageEnvelope(raw);
  return (envelope ? envelope.body : raw).trim();
}

function proseFromTranscriptMessage(message: TranscriptMessage): CollectedProse | null {
  if (
    message.kind === 'thinking' ||
    message.kind === 'tool_call' ||
    message.kind === 'tool_result'
  ) {
    return null;
  }
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  const raw = message.text ?? '';
  const text = message.role === 'user' ? normalizeUserText(raw) : raw.trim();
  if (!text) return null;
  return {
    role: message.role,
    text,
    turnId: message.id,
    itemId: message.id,
  };
}

function collectClaudeTail(m: MachineConfig, session: Session): CollectedProse[] {
  const path = nativeTranscriptPath(session, m);
  if (!existsSync(path)) {
    throw refusals.errors.HISTORY_UNAVAILABLE({
      message: 'Native transcript is unavailable',
    });
  }
  const allLines = readFileSync(path, 'utf8').split('\n');
  const parsed = parseClaudeTranscript(allLines, 1);
  const prose: CollectedProse[] = [];
  for (const message of parsed) {
    const entry = proseFromTranscriptMessage(message);
    if (entry) prose.push(entry);
  }
  return prose;
}

function collectAntigravityTail(m: MachineConfig, session: Session): CollectedProse[] {
  const path = antigravityTranscriptPath(session, m);
  if (path === null || !existsSync(path)) return [];
  const allLines = readFileSync(path, 'utf8').split('\n');
  const parsed = parseAntigravityTranscript(allLines, 1, undefined, undefined, 1, {
    path,
  });
  const prose: CollectedProse[] = [];
  for (const message of parsed) {
    const entry = proseFromTranscriptMessage(message);
    if (entry) prose.push(entry);
  }
  return prose;
}

async function collectPagedTail(
  m: MachineConfig,
  session: Session,
  maxMessages: number,
  signal: AbortSignal,
): Promise<{ items: CollectedProse[]; omittedEarlier: number; omittedBytes: number }> {
  const pages: CollectedProse[][] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let collected = 0;
  let omittedEarlier = 0;
  let omittedBytes = 0;
  let hasMore = false;

  for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex += 1) {
    signal.throwIfAborted();
    const page = await readNativeHistory(
      m,
      session,
      { limit: HISTORY_LIMITS.entries, ...(cursor ? { cursor } : {}) },
      signal,
    );
    omittedEarlier += page.omittedItems;
    omittedBytes += page.omittedBytes;
    const pageProse: CollectedProse[] = [];
    for (const entry of page.entries) {
      if (entry.kind !== 'user' && entry.kind !== 'assistant') continue;
      const raw = entry.text ?? '';
      const text = entry.kind === 'user' ? normalizeUserText(raw) : raw.trim();
      if (!text) continue;
      pageProse.push({
        role: entry.kind,
        text,
        turnId: entry.turnId,
        itemId: entry.itemId,
      });
    }
    pages.push(pageProse);
    collected += pageProse.length;
    if (page.completeness === 'complete' || page.nextCursor === null) {
      hasMore = false;
      break;
    }
    if (collected > maxMessages || seenCursors.has(page.nextCursor)) {
      hasMore = true;
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
    hasMore = true;
  }

  // Codex `listItems` returns descending newest-first items within and across pages;
  // OpenCode and Custom return chronological items within each page while paging backwards.
  const chronological =
    session.agent === 'codex' ? pages.flat().reverse() : pages.reverse().flat();

  return {
    items: chronological,
    omittedEarlier: hasMore && omittedEarlier === 0 ? 1 : omittedEarlier,
    omittedBytes,
  };
}

function resolveSourceModel(m: MachineConfig, session: Session): string | null {
  const selection =
    readSelection(m, session)?.options ??
    readManagedRuntimeStatus(m, session).snapshot?.nativeSelection?.options;
  if (selection) {
    const provider = selection.model.provider;
    const model = selection.model.model;
    return provider ? `${provider}/${model}` : model;
  }
  if (session.modelSelection) {
    return session.modelSelection.provider
      ? `${session.modelSelection.provider}/${session.modelSelection.model}`
      : session.modelSelection.model;
  }
  return null;
}

/**
 * Build a bounded, chronological portable handoff payload for moving conversation prose to
 * another runtime. Excludes internal paths, overlays, attachments, hidden reasoning, and tool
 * payloads by construction, and explicitly discloses every non-transferred class.
 */
export async function buildControlHandoff(
  m: MachineConfig,
  session: Session,
  input: ControlHandoffRead,
  signal: AbortSignal,
): Promise<ControlHandoffResult> {
  if (!runtimeCapabilities(session).handoffExport) {
    throw refusals.errors.UNSUPPORTED({
      message: 'Portable handoff export is unavailable for this runtime',
    });
  }
  const maxMessages = input.maxMessages ?? HANDOFF_LIMITS.defaultMessages;
  const maxBytes = input.maxBytes ?? HANDOFF_LIMITS.defaultBytes;

  let allProse: CollectedProse[];
  let truncatedMessages = 0;
  let omittedBytes = 0;

  if (session.agent === 'claude') {
    allProse = collectClaudeTail(m, session);
  } else if (session.agent === 'antigravity') {
    allProse = collectAntigravityTail(m, session);
  } else {
    const paged = await collectPagedTail(m, session, maxMessages, signal);
    allProse = paged.items;
    truncatedMessages += paged.omittedEarlier;
    omittedBytes += paged.omittedBytes;
  }

  // Keep the newest messages within both count and byte budgets, preserving chronological order.
  const keptReversed: HandoffMessage[] = [];
  let remainingBytes = maxBytes;
  for (let i = allProse.length - 1; i >= 0; i -= 1) {
    const entry = allProse[i];
    if (!entry) continue;
    if (keptReversed.length >= maxMessages || remainingBytes <= 0) {
      truncatedMessages += 1;
      omittedBytes += Buffer.byteLength(entry.text, 'utf8');
      continue;
    }
    const allowed = Math.min(remainingBytes, HANDOFF_LIMITS.maxItemBytes);
    const clipped = boundedText(entry.text, allowed);
    const usedBytes = Buffer.byteLength(clipped.text, 'utf8');
    if (usedBytes === 0) {
      remainingBytes = 0;
      truncatedMessages += 1;
      omittedBytes += Buffer.byteLength(entry.text, 'utf8');
      continue;
    }
    remainingBytes -= usedBytes;
    omittedBytes += clipped.omitted;
    keptReversed.push({
      role: entry.role,
      text: clipped.text,
      turnId: entry.turnId,
      itemId: entry.itemId,
      ...(clipped.omitted > 0 ? { truncated: true } : {}),
    });
  }

  return ControlHandoffResultSchema.parse({
    target: input.target,
    registrationGeneration: input.registrationGeneration,
    sourceRuntime: session.agent,
    sourceModel: resolveSourceModel(m, session),
    workspace: session.dir,
    messages: keptReversed.reverse(),
    truncatedMessages,
    omittedBytes,
    notTransferred: [...NOT_TRANSFERRED],
    exportedAt: new Date().toISOString(),
  });
}
