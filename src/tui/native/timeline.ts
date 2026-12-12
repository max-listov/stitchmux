import type { TranscriptMessage } from '../../types.ts';
import { clipWidth, sanitize, wrapText } from '../format.ts';
import { parseFramedUserMessage } from './framing.ts';
import type {
  DetailMode,
  LiveContentItem,
  MessageBadge,
  NativeClientState,
  OptimisticMessage,
  SystemNotice,
  TimelineEntry,
  VisualLine,
} from './types.ts';

export {
  badgeFromLogRow,
  extractMessageId,
  type ParsedFramedMessage,
  parseFramedUserMessage,
  shortenSenderLabel,
} from './framing.ts';
export type { TimelineEntry, VisualLine } from './types.ts';

interface CachedTranscriptEntry {
  readonly entry: TimelineEntry | null;
  readonly isThinking: boolean;
  readonly messageId: string | null;
  readonly toolCallId: string | null;
}

const transcriptEntryCache = new WeakMap<TranscriptMessage, CachedTranscriptEntry>();
const optimisticEntryCache = new WeakMap<OptimisticMessage, TimelineEntry>();
const noticeEntryCache = new WeakMap<SystemNotice, TimelineEntry>();
const liveEntryCache = new WeakMap<
  LiveContentItem,
  { readonly showReasoning: boolean; readonly entry: TimelineEntry | null }
>();

function toolFromTranscript(msg: TranscriptMessage): TimelineEntry {
  return {
    kind: 'tool',
    id: `tr:${msg.id}`,
    callId: msg.toolCallId,
    name: msg.toolName ?? 'tool',
    title: msg.title,
    summary: msg.result,
    lifecycle: msg.done ? 'completed' : 'running',
    outcome: msg.done ? (msg.status === 'error' ? 'failed' : 'succeeded') : 'unknown',
    exitCode: null,
    input: msg.input,
    output: msg.resultText,
    locations: [],
    at: msg.createdAt,
  };
}

function toolFromLive(
  itemKey: string,
  t: NonNullable<LiveContentItem['tool']>,
  at: string,
): TimelineEntry {
  return {
    kind: 'tool',
    id: `live:${itemKey}`,
    callId: t.callId,
    name: t.name ?? 'tool',
    title: t.title ?? null,
    summary: t.summary ?? null,
    lifecycle: t.lifecycle,
    outcome: t.outcome,
    exitCode: t.exitCode,
    input: t.input ?? null,
    output: t.output ?? null,
    locations: (t.locations ?? []).map((l) => (l.line != null ? `${l.path}:${l.line}` : l.path)),
    at,
  };
}

function cachedTranscriptEntry(m: TranscriptMessage): CachedTranscriptEntry {
  const hit = transcriptEntryCache.get(m);
  if (hit) return hit;
  let built: CachedTranscriptEntry;
  if (m.role === 'user' && m.kind === 'message') {
    const p = parseFramedUserMessage(m.text ?? '', m.sender, m.envelope);
    built = {
      entry: {
        kind: 'user',
        id: `tr:${m.id}`,
        badge: p.badge,
        text: p.body,
        at: m.createdAt,
      },
      isThinking: false,
      messageId: p.messageId,
      toolCallId: null,
    };
  } else if (m.role === 'assistant' && m.kind === 'message') {
    built = {
      entry: {
        kind: 'assistant',
        id: `tr:${m.id}`,
        text: m.text ?? '',
        streaming: false,
        truncatedPrefix: false,
        at: m.createdAt,
      },
      isThinking: false,
      messageId: null,
      toolCallId: null,
    };
  } else if (m.kind === 'thinking') {
    built = {
      entry: {
        kind: 'reasoning',
        id: `tr:${m.id}`,
        text: m.text ?? '',
        streaming: false,
        collapsed: false,
        at: m.createdAt,
      },
      isThinking: true,
      messageId: null,
      toolCallId: null,
    };
  } else if (m.kind === 'tool_call') {
    built = {
      entry: toolFromTranscript(m),
      isThinking: false,
      messageId: null,
      toolCallId: m.toolCallId,
    };
  } else if (m.kind === 'event' && m.text?.trim()) {
    built = {
      entry: {
        kind: 'notice',
        id: `tr:${m.id}`,
        level: 'info',
        text: m.text,
        at: m.createdAt ?? '',
      },
      isThinking: false,
      messageId: null,
      toolCallId: null,
    };
  } else {
    built = { entry: null, isThinking: false, messageId: null, toolCallId: null };
  }
  transcriptEntryCache.set(m, built);
  return built;
}

function cachedOptimisticEntry(opt: OptimisticMessage): TimelineEntry {
  const hit = optimisticEntryCache.get(opt);
  if (hit) return hit;
  const built: TimelineEntry = {
    kind: 'user',
    id: `opt:${opt.messageId}`,
    badge: opt.badge,
    text: opt.body,
    at: opt.at,
  };
  optimisticEntryCache.set(opt, built);
  return built;
}

function cachedNoticeEntry(n: SystemNotice): TimelineEntry {
  const hit = noticeEntryCache.get(n);
  if (hit) return hit;
  const built: TimelineEntry = {
    kind: 'notice',
    id: `notice:${n.id}`,
    level: n.level,
    text: n.text,
    at: n.at,
  };
  noticeEntryCache.set(n, built);
  return built;
}

function cachedLiveEntry(it: LiveContentItem, showReasoning: boolean): TimelineEntry | null {
  const hit = liveEntryCache.get(it);
  if (hit && hit.showReasoning === showReasoning) return hit.entry;
  let entry: TimelineEntry | null = null;
  if (it.kind === 'assistant' && (it.text || !it.complete)) {
    entry = {
      kind: 'assistant',
      id: `live:${it.key}`,
      text: it.text,
      streaming: !it.complete,
      truncatedPrefix: !it.prefixKnown || it.omittedBytes > 0,
      at: it.at,
    };
  } else if (it.kind === 'reasoning-summary' && (showReasoning || !it.complete)) {
    entry = {
      kind: 'reasoning',
      id: `live:${it.key}`,
      text: it.text,
      streaming: !it.complete,
      collapsed: !showReasoning,
      at: it.at,
    };
  } else if (it.kind === 'tool' && it.tool) {
    entry = toolFromLive(it.key, it.tool, it.at);
  } else if (it.kind === 'terminal' && it.status === 'failed' && it.text) {
    entry = {
      kind: 'notice',
      id: `live:${it.key}`,
      level: 'error',
      text: it.text,
      at: it.at,
    };
  }
  liveEntryCache.set(it, { showReasoning, entry });
  return entry;
}

export interface HistoryTimelineResult {
  readonly entries: readonly TimelineEntry[];
  readonly seenMsgIds: ReadonlySet<string>;
  readonly seenToolIds: ReadonlySet<string>;
}

/**
 * Convert historical `transcriptMessages` into stable cached `TimelineEntry` references keyed by
 * `TranscriptMessage` identity so `visualLineCache` and `TimelineItem`'s `React.memo` hit 100%
 * across 60ms streaming deltas.
 */
export function buildHistoryTimeline(
  messages: readonly TranscriptMessage[],
  showReasoning: boolean,
): HistoryTimelineResult {
  const entries: TimelineEntry[] = [];
  const seenMsgIds = new Set<string>();
  const seenToolIds = new Set<string>();
  for (const m of messages) {
    const cached = cachedTranscriptEntry(m);
    if (cached.messageId) seenMsgIds.add(cached.messageId);
    if (cached.toolCallId) seenToolIds.add(cached.toolCallId);
    if (cached.entry === null) continue;
    if (cached.isThinking && !showReasoning) continue;
    entries.push(cached.entry);
  }
  return { entries, seenMsgIds, seenToolIds };
}

/** Build live overlay + optimistic + notice entries, deduplicated against historical ids. */
export function buildLiveTimelineEntries(
  state: Pick<
    NativeClientState,
    'optimisticMessages' | 'liveItemOrder' | 'liveItems' | 'notices' | 'showReasoning'
  >,
  historyMsgIds: ReadonlySet<string>,
  historyToolIds: ReadonlySet<string>,
): readonly TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const seenMsgIds = new Set(historyMsgIds);
  const seenToolIds = new Set(historyToolIds);

  for (const opt of state.optimisticMessages) {
    if (seenMsgIds.has(opt.messageId)) continue;
    seenMsgIds.add(opt.messageId);
    entries.push(cachedOptimisticEntry(opt));
  }
  for (const key of state.liveItemOrder) {
    const it = state.liveItems.get(key);
    if (!it) continue;
    if (it.kind === 'tool' && it.tool) {
      if (it.tool.callId && seenToolIds.has(it.tool.callId)) continue;
      if (it.tool.callId) seenToolIds.add(it.tool.callId);
    }
    const entry = cachedLiveEntry(it, state.showReasoning);
    if (entry !== null) entries.push(entry);
  }
  for (const n of state.notices) entries.push(cachedNoticeEntry(n));
  return entries;
}

/** Merge canonical `transcript.read` history with live `watchNative` overlay, deduplicated by `messageId` and `callId`. */
export function buildTimelineEntries(state: NativeClientState): readonly TimelineEntry[] {
  const history = buildHistoryTimeline(state.transcriptMessages, state.showReasoning);
  const live = buildLiveTimelineEntries(state, history.seenMsgIds, history.seenToolIds);
  return live.length === 0 ? history.entries : [...history.entries, ...live];
}

const visualLineCache = new WeakMap<TimelineEntry, Map<string, readonly VisualLine[]>>();
const BADGE_COLORS: Record<MessageBadge['kind'], string> = {
  you: 'green',
  human: 'cyan',
  'session-letter': 'magenta',
  'routed-input': 'yellow',
  keys: 'blue',
  harness: 'gray',
  unverifiable: 'gray',
};

const mkLine = (
  key: string,
  kind: VisualLine['kind'],
  text: string,
  extra?: Partial<Omit<VisualLine, 'key' | 'kind' | 'text'>>,
): VisualLine => ({ key, kind, text, ...extra });

function appendPrefixed(
  out: VisualLine[],
  prefix: string,
  label: string,
  text: string | null,
  w: number,
  max: number,
): void {
  if (!text?.trim()) return;
  const wrapped = wrapText(sanitize(text.trim()), Math.max(8, w - 6)).slice(0, max);
  for (let i = 0; i < wrapped.length; i++) {
    out.push(
      mkLine(`${prefix}:${i}`, 'tool-detail', `  ${label}: ${wrapped[i] ?? ''}`, { dim: true }),
    );
  }
}

function renderEntryToVisualLines(
  entry: TimelineEntry,
  width: number,
  detail: DetailMode,
): readonly VisualLine[] {
  const safeW = Math.max(12, width);
  const bodyW = Math.max(8, safeW - 2);

  if (entry.kind === 'user') {
    const color = BADGE_COLORS[entry.badge.kind];
    const hdr = [
      entry.badge.label,
      ...(entry.badge.detail ? [`(${entry.badge.detail})`] : []),
      ...(entry.badge.task ? [`task:${entry.badge.task}`] : []),
    ].join(' ');
    return [
      mkLine(`${entry.id}:sp`, 'spacer', ''),
      mkLine(`${entry.id}:hdr`, 'user-header', clipWidth(sanitize(hdr), safeW - 2), {
        color,
        bold: true,
      }),
      ...wrapText(sanitize(entry.text.trim()), bodyW).map((t, i) =>
        mkLine(`${entry.id}:b:${i}`, 'user-body', t, { color, isMarkdown: true }),
      ),
    ];
  }
  if (entry.kind === 'assistant') {
    const lines: VisualLine[] = [mkLine(`${entry.id}:sp`, 'spacer', '')];
    if (entry.truncatedPrefix) {
      lines.push(
        mkLine(
          `${entry.id}:trunc`,
          'notice',
          clipWidth('… earlier part of this response omitted by stream budget', safeW),
          { dim: true, italic: true },
        ),
      );
    }
    const raw = sanitize(entry.text);
    const wrapped = raw ? wrapText(raw, bodyW) : [''];
    for (let i = 0; i < wrapped.length; i++) {
      lines.push(
        mkLine(`${entry.id}:a:${i}`, 'assistant-body', wrapped[i] ?? '', {
          isMarkdown: true,
          streaming: entry.streaming && i === wrapped.length - 1,
        }),
      );
    }
    return lines;
  }
  if (entry.kind === 'reasoning') {
    const style = { dim: true, italic: true, streaming: entry.streaming };
    if (entry.collapsed)
      return [
        mkLine(
          `${entry.id}:rc`,
          'reasoning-header',
          entry.streaming ? '· thinking…' : '· thinking',
          style,
        ),
      ];
    return [
      mkLine(
        `${entry.id}:rh`,
        'reasoning-header',
        entry.streaming ? '· reasoning (live)' : '· reasoning',
        style,
      ),
      ...wrapText(sanitize(entry.text.trim()), bodyW).map((t, i) =>
        mkLine(`${entry.id}:rb:${i}`, 'reasoning-body', t, { dim: true, italic: true }),
      ),
    ];
  }
  if (entry.kind === 'tool') {
    const active = entry.lifecycle === 'pending' || entry.lifecycle === 'running';
    const failed = entry.outcome === 'failed' || entry.outcome === 'declined';
    const glyph = active ? '⋯' : failed ? '✗' : entry.outcome === 'interrupted' ? '!' : '✓';
    const color = active ? 'yellow' : failed ? 'red' : 'green';
    const head = `${glyph} ${[entry.name, entry.title].filter(Boolean).join(' · ')}${entry.exitCode !== null ? ` (exit ${entry.exitCode})` : ''}`;
    const lines: VisualLine[] = [
      mkLine(`${entry.id}:th`, 'tool-header', clipWidth(sanitize(head), safeW), {
        color,
        bold: true,
        streaming: active,
      }),
    ];
    if (entry.summary?.trim()) {
      lines.push(
        mkLine(
          `${entry.id}:ts`,
          'tool-detail',
          clipWidth(sanitize(`  ↳ ${entry.summary.replace(/\s+/g, ' ').trim()}`), safeW),
          { dim: true },
        ),
      );
    }
    if (detail === 'verbose') {
      if (entry.locations.length > 0)
        lines.push(
          mkLine(
            `${entry.id}:tl`,
            'tool-detail',
            clipWidth(sanitize(`  @ ${entry.locations.join(', ')}`), safeW),
            { dim: true },
          ),
        );
      appendPrefixed(lines, `${entry.id}:ti`, 'in', entry.input, safeW, 6);
      appendPrefixed(lines, `${entry.id}:to`, 'out', entry.output, safeW, 8);
    }
    return lines;
  }
  const color = entry.level === 'error' ? 'red' : entry.level === 'warn' ? 'yellow' : undefined;
  return wrapText(sanitize(entry.text), bodyW).map((t, i) =>
    mkLine(`${entry.id}:n:${i}`, 'notice', i === 0 ? `• ${t}` : `  ${t}`, {
      color,
      dim: entry.level === 'info',
    }),
  );
}

function cachedVisualLines(e: TimelineEntry, w: number, d: DetailMode): readonly VisualLine[] {
  const key = `${w}:${d}`;
  const byKey = visualLineCache.get(e) ?? new Map<string, readonly VisualLine[]>();
  if (!visualLineCache.has(e)) visualLineCache.set(e, byKey);
  const hit = byKey.get(key);
  if (hit) return hit;
  const built = renderEntryToVisualLines(e, w, d);
  byKey.set(key, built);
  return built;
}

export interface TimelineWindowResult {
  readonly lines: readonly VisualLine[];
  readonly totalLines: number;
  readonly clampedOffset: number;
  readonly canScrollUp: boolean;
  readonly canScrollDown: boolean;
}

/** Flatten and slice entries so rendered visual rows are ALWAYS `<= availableRows`. */
export function windowTimelineLines(
  entries: readonly TimelineEntry[],
  width: number,
  availableRows: number,
  scrollOffset: number,
  detail: DetailMode,
): TimelineWindowResult {
  const budget = Math.max(0, availableRows);
  const all = entries.flatMap((e) => cachedVisualLines(e, width, detail));
  if (all[0]?.kind === 'spacer') all.shift();
  const totalLines = all.length;
  if (budget === 0 || totalLines === 0) {
    return { lines: [], totalLines, clampedOffset: 0, canScrollUp: false, canScrollDown: false };
  }
  const clampedOffset = Math.max(
    0,
    Math.min(Math.floor(scrollOffset), Math.max(0, totalLines - budget)),
  );
  const end = totalLines - clampedOffset;
  const start = Math.max(0, end - budget);
  return {
    lines: all.slice(start, end),
    totalLines,
    clampedOffset,
    canScrollUp: start > 0,
    canScrollDown: clampedOffset > 0,
  };
}
