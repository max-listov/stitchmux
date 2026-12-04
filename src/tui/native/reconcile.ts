import type { ContentRecord } from '../../content/schema.ts';
import type { ToolObservation } from '../../content/toolSchema.ts';
import { utf8ByteLength } from '../../control/schema/nativeStreamWire.ts';
import type { TranscriptMessage } from '../../types.ts';
import type { LiveContentItem } from './types.ts';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

export const contentItemKey = (turnId: string | null, itemId: string): string =>
  JSON.stringify([turnId, itemId]);

/** Return the suffix of `text` starting at UTF-8 byte offset `skipBytes`. */
export function sliceUtf8FromByteOffset(text: string, skipBytes: number): string {
  if (skipBytes <= 0) return text;
  const encoded = utf8Encoder.encode(text);
  return skipBytes >= encoded.byteLength ? '' : utf8Decoder.decode(encoded.subarray(skipBytes));
}

function mergeTool(
  prev: ToolObservation | null,
  next: ToolObservation | null,
): ToolObservation | null {
  if (!next) return prev;
  if (!prev) return next;
  const merged: ToolObservation = {
    callId: next.callId ?? prev.callId,
    name: next.name ?? prev.name,
    lifecycle: next.lifecycle,
    outcome: next.outcome === 'unknown' ? prev.outcome : next.outcome,
    exitCode: next.exitCode ?? prev.exitCode,
  };
  const set = <K extends keyof ToolObservation>(k: K, v: ToolObservation[K] | undefined) => {
    if (v !== undefined) merged[k] = v;
  };
  set('title', next.title ?? prev.title);
  set('summary', next.summary ?? prev.summary);
  set('kind', next.kind ?? prev.kind);
  set('locations', next.locations?.length ? next.locations : prev.locations);
  set('input', next.input != null ? next.input : prev.input);
  set('inputTruncated', next.input != null ? next.inputTruncated : prev.inputTruncated);
  set('output', next.output != null ? next.output : prev.output);
  set('outputTruncated', next.output != null ? next.outputTruncated : prev.outputTruncated);
  return merged;
}

function liveFromRecord(key: string, r: ContentRecord): LiveContentItem {
  const text = r.text ?? '';
  const endBytes = r.offsetBytes + utf8ByteLength(text);
  return {
    key,
    turnId: r.turnId,
    itemId: r.itemId,
    kind: r.kind,
    revision: r.revision,
    text,
    offsetBytes: r.offsetBytes,
    endBytes,
    totalBytes: Math.max(r.totalBytes, endBytes),
    omittedBytes: r.omittedBytes,
    prefixKnown: r.prefixKnown,
    complete: r.complete,
    status: r.status,
    tool: r.tool,
    sequence: r.sequence,
    at: r.at,
  };
}

/** Apply one `ContentRecord` (`append`, `replace`, or `lifecycle`) into the mutable live map. */
export function applyContentRecord(
  items: Map<string, LiveContentItem>,
  order: string[],
  r: ContentRecord,
): void {
  const key = contentItemKey(r.turnId, r.itemId);
  const prev = items.get(key);
  if (!prev) {
    items.set(key, liveFromRecord(key, r));
    order.push(key);
    return;
  }
  if (r.revision < prev.revision) return;

  if (r.operation === 'lifecycle') {
    const incomingText = r.text;
    const text = incomingText !== null ? incomingText : prev.text;
    const offsetBytes = incomingText !== null ? r.offsetBytes : prev.offsetBytes;
    const endBytes =
      incomingText !== null ? r.offsetBytes + utf8ByteLength(incomingText) : prev.endBytes;
    const totalBytes =
      incomingText !== null
        ? Math.max(r.totalBytes, endBytes)
        : Math.max(prev.totalBytes, r.totalBytes, prev.endBytes);
    items.set(key, {
      ...prev,
      revision: r.revision,
      text,
      offsetBytes,
      endBytes,
      totalBytes,
      omittedBytes: incomingText !== null ? r.omittedBytes : prev.omittedBytes,
      prefixKnown: incomingText !== null ? r.prefixKnown : prev.prefixKnown,
      complete: prev.complete || r.complete,
      status: r.status ?? prev.status,
      tool: r.kind === 'tool' ? mergeTool(prev.tool, r.tool) : prev.tool,
      sequence: Math.max(prev.sequence, r.sequence),
      at: r.at,
    });
    return;
  }

  if (r.operation === 'replace') {
    const truncated = r.offsetBytes > 0 || r.omittedBytes > 0 || !r.prefixKnown;
    if (r.revision === prev.revision && prev.prefixKnown && prev.offsetBytes === 0 && truncated) {
      items.set(key, {
        ...prev,
        complete: prev.complete || r.complete,
        status: r.status ?? prev.status,
        sequence: Math.max(prev.sequence, r.sequence),
        at: r.at,
      });
      return;
    }
    items.set(key, {
      ...liveFromRecord(key, r),
      status: r.status ?? prev.status,
      tool: mergeTool(prev.tool, r.tool),
    });
    return;
  }

  if (r.revision > prev.revision) {
    items.set(key, liveFromRecord(key, r));
    return;
  }
  const incText = r.text ?? '';
  const incEnd = r.offsetBytes + utf8ByteLength(incText);
  let text = prev.text;
  let endBytes = prev.endBytes;
  let omittedBytes = prev.omittedBytes;

  if (r.offsetBytes === prev.endBytes) {
    text += incText;
    endBytes = incEnd;
  } else if (r.offsetBytes < prev.endBytes) {
    if (incEnd > prev.endBytes) {
      text += sliceUtf8FromByteOffset(incText, prev.endBytes - r.offsetBytes);
      endBytes = incEnd;
    }
  } else {
    omittedBytes += r.offsetBytes - prev.endBytes;
    text += incText;
    endBytes = incEnd;
  }
  items.set(key, {
    ...prev,
    text,
    endBytes,
    totalBytes: Math.max(prev.totalBytes, r.totalBytes, endBytes),
    omittedBytes: omittedBytes + r.omittedBytes,
    complete: prev.complete || r.complete,
    status: r.status ?? prev.status,
    sequence: Math.max(prev.sequence, r.sequence),
    at: r.at,
  });
}

function collectTranscriptBag(messages: readonly TranscriptMessage[]) {
  const seenTools = new Set<string>();
  const assistantCounts = new Map<string, number>();
  const thinkingCounts = new Map<string, number>();
  for (const m of messages) {
    if (m.toolCallId) seenTools.add(m.toolCallId);
    const txt = m.text?.trim();
    if (!txt) continue;
    if (m.role === 'assistant' && m.kind === 'message') {
      assistantCounts.set(txt, (assistantCounts.get(txt) ?? 0) + 1);
    } else if (m.kind === 'thinking') {
      thinkingCounts.set(txt, (thinkingCounts.get(txt) ?? 0) + 1);
    }
  }
  return { seenTools, assistantCounts, thinkingCounts };
}

function consumeTranscriptText(
  liveText: string,
  counts: Map<string, number>,
  truncated: boolean,
): boolean {
  const trimmed = liveText.trim();
  if (!trimmed) return false;
  const exact = counts.get(trimmed) ?? 0;
  if (exact > 0) {
    counts.set(trimmed, exact - 1);
    return true;
  }
  if (!truncated) return false;
  for (const [candidate, count] of counts) {
    if (count > 0 && candidate.endsWith(trimmed)) {
      counts.set(candidate, count - 1);
      return true;
    }
  }
  return false;
}

/**
 * Suppress completed live/baseline items that are already present in `transcriptMessages` so
 * attaching or reconnecting to an idle multi-turn session never renders prior replies twice.
 */
export function reconcileItemsWithTranscript(
  items: Map<string, LiveContentItem>,
  order: string[],
  terminalTurns: Map<string, number | null>,
  transcriptMessages: readonly TranscriptMessage[],
  opts: {
    readonly activeTurnId: string | null;
    readonly baselineKeys?: ReadonlySet<string> | undefined;
    readonly isIdle: boolean;
    readonly transcriptLoaded: boolean;
  },
): string[] {
  if (!opts.transcriptLoaded || transcriptMessages.length === 0 || items.size === 0) return order;
  const { seenTools, assistantCounts, thinkingCounts } = collectTranscriptBag(transcriptMessages);
  const dropped = new Set<string>();
  const reconciledTurns = new Set<string>();

  // Walk in chronological `order` so repeated identical replies across turns consume earlier
  // transcript entries first and keep any newer unflushed duplicate visible.
  for (const k of order) {
    const it = items.get(k);
    if (!it) continue;
    const inactive = it.complete && (opts.activeTurnId === null || it.turnId !== opts.activeTurnId);
    if (!inactive) continue;
    const truncated = !it.prefixKnown || it.omittedBytes > 0;
    if (it.kind === 'tool' && it.tool?.callId != null && seenTools.has(it.tool.callId)) {
      dropped.add(k);
    } else if (
      it.kind === 'assistant' &&
      consumeTranscriptText(it.text, assistantCounts, truncated)
    ) {
      dropped.add(k);
      if (it.turnId !== null) reconciledTurns.add(it.turnId);
    } else if (
      it.kind === 'reasoning-summary' &&
      consumeTranscriptText(it.text, thinkingCounts, truncated)
    ) {
      dropped.add(k);
      if (it.turnId !== null) reconciledTurns.add(it.turnId);
    }
  }

  // When attaching to an idle session whose transcript is already loaded, drop completed
  // baseline-only terminal turns that have no newer unmatched assistant text (e.g. reasoning/terminal).
  if (opts.isIdle && opts.baselineKeys && opts.baselineKeys.size > 0 && assistantCounts.size > 0) {
    for (const turnId of terminalTurns.keys()) {
      if (opts.activeTurnId !== null && turnId === opts.activeTurnId) continue;
      let allFromBaseline = true;
      let hasUnmatchedAssistant = false;
      for (const [k, it] of items) {
        if (it.turnId !== turnId) continue;
        if (!opts.baselineKeys.has(k) || !it.complete) {
          allFromBaseline = false;
          break;
        }
        if (it.kind === 'assistant' && !dropped.has(k) && it.text.trim().length > 0) {
          hasUnmatchedAssistant = true;
        }
      }
      if (allFromBaseline && !hasUnmatchedAssistant) reconciledTurns.add(turnId);
    }
  }

  for (const turnId of [...reconciledTurns]) {
    for (const [k, it] of items) {
      if (
        it.turnId === turnId &&
        it.kind === 'assistant' &&
        !dropped.has(k) &&
        it.text.trim().length > 0
      ) {
        reconciledTurns.delete(turnId);
        break;
      }
    }
  }

  if (reconciledTurns.size > 0) {
    for (const [k, it] of items) {
      if (it.turnId === null || !reconciledTurns.has(it.turnId) || !it.complete) continue;
      if (
        (it.kind === 'assistant' && it.text.trim().length === 0) ||
        it.kind === 'reasoning-summary' ||
        (it.kind === 'terminal' && it.status !== 'failed') ||
        (it.kind === 'tool' && it.tool?.callId != null && seenTools.has(it.tool.callId))
      ) {
        dropped.add(k);
      }
    }
  }

  if (dropped.size === 0) return order;
  for (const k of dropped) items.delete(k);
  for (const turnId of reconciledTurns) {
    let remaining = false;
    for (const it of items.values()) {
      if (it.turnId === turnId) {
        remaining = true;
        break;
      }
    }
    if (!remaining) terminalTurns.delete(turnId);
  }
  return order.filter((k) => !dropped.has(k));
}
