import { stepOf } from '../agent/transcript/step.ts';
import type { ContentRecord } from '../content/schema.ts';
import type { ToolObservation } from '../content/toolSchema.ts';
import type { ControlNativeSnapshot } from '../control/schema/native.ts';
import { utf8ByteLength } from '../util/redactText.ts';
import { type ConversationEntry, type StoredEntries, toolState } from './entries.ts';

/*
 * What a native runtime is saying now, before its transcript has it: the frames of `watchNative`
 * put together. `liveStored.ts` takes them away again as the storage catches up. Pure and browser-safe.
 */

export interface LiveContentItem {
  readonly key: string;
  readonly turnId: string | null;
  readonly itemId: string;
  readonly kind: ContentRecord['kind'];
  readonly revision: number;
  readonly text: string;
  readonly offsetBytes: number;
  readonly endBytes: number;
  readonly totalBytes: number;
  readonly omittedBytes: number;
  readonly prefixKnown: boolean;
  readonly complete: boolean;
  readonly status: string | null;
  readonly tool: ToolObservation | null;
  readonly error: ContentRecord['error'];
  readonly sequence: number;
  readonly at: string;
  /** When it was first heard of: nothing stored earlier is this item. Null for one that was first
   *  heard of in a repetition, which does not say when it began. */
  readonly since: string | null;
}

/** The stored message an item turned out to be. */
export interface StoredAs {
  readonly messageId: string;
  readonly turnId: string | null;
}

export interface LiveContent {
  readonly items: ReadonlyMap<string, LiveContentItem>;
  /** The keys of `items` as they first appeared. */
  readonly order: readonly string[];
  /** Turns that ended, with the last stored line known when they did. */
  readonly endedTurns: ReadonlyMap<string, number | null>;
  /** Items that are stored already, by key: one that is still being said is kept and not shown, and
   *  a stored message is only ever one item. */
  readonly storedAs: ReadonlyMap<string, StoredAs>;
}
export const NO_LIVE_CONTENT: LiveContent = {
  items: new Map(),
  order: [],
  endedTurns: new Map(),
  storedAs: new Map(),
};

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

export const contentItemKey = (turnId: string | null, itemId: string): string =>
  JSON.stringify([turnId, itemId]);

/** Return the suffix of `text` starting at UTF-8 byte offset `skipBytes`. */
export function sliceUtf8FromByteOffset(text: string, skipBytes: number): string {
  if (skipBytes <= 0) return text;
  const encoded = utf8Encoder.encode(text);
  return skipBytes >= encoded.byteLength
    ? ''
    : utf8Decoder.decode(encoded.subarray(skipBytes));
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
  const set = <K extends keyof ToolObservation>(
    k: K,
    v: ToolObservation[K] | undefined,
  ) => {
    if (v !== undefined) merged[k] = v;
  };
  set('title', next.title ?? prev.title);
  set('summary', next.summary ?? prev.summary);
  set('kind', next.kind ?? prev.kind);
  set('locations', next.locations?.length ? next.locations : prev.locations);
  set('input', next.input != null ? next.input : prev.input);
  set('inputTruncated', next.input != null ? next.inputTruncated : prev.inputTruncated);
  set('output', next.output != null ? next.output : prev.output);
  set(
    'outputTruncated',
    next.output != null ? next.outputTruncated : prev.outputTruncated,
  );
  set('step', next.step ?? prev.step);
  set('changes', next.changes ?? prev.changes);
  // What a finished call sent is said with its end; until then it was only said to be sending.
  set(
    'letters',
    next.lifecycle === 'completed' ? next.letters : (next.letters ?? prev.letters),
  );
  return merged;
}

function liveFromRecord(
  key: string,
  r: ContentRecord,
  since: string | null,
): LiveContentItem {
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
    error: r.error,
    sequence: r.sequence,
    at: r.at,
    since,
  };
}

/** Apply one `ContentRecord` (`append`, `replace`, or `lifecycle`) into the mutable live map. */
function applyContentRecord(
  items: Map<string, LiveContentItem>,
  order: string[],
  r: ContentRecord,
  isRepeated: boolean,
): void {
  const key = contentItemKey(r.turnId, r.itemId);
  const prev = items.get(key);
  if (!prev) {
    items.set(key, liveFromRecord(key, r, isRepeated ? null : r.at));
    order.push(key);
    return;
  }
  if (r.revision < prev.revision) return;

  if (r.operation === 'lifecycle') {
    const incomingText = r.text;
    const text = incomingText !== null ? incomingText : prev.text;
    const offsetBytes = incomingText !== null ? r.offsetBytes : prev.offsetBytes;
    const endBytes =
      incomingText !== null
        ? r.offsetBytes + utf8ByteLength(incomingText)
        : prev.endBytes;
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
      error: r.error ?? prev.error,
      sequence: Math.max(prev.sequence, r.sequence),
      at: r.at,
    });
    return;
  }

  if (r.operation === 'replace') {
    const truncated = r.offsetBytes > 0 || r.omittedBytes > 0 || !r.prefixKnown;
    if (
      r.revision === prev.revision &&
      prev.prefixKnown &&
      prev.offsetBytes === 0 &&
      truncated
    ) {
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
      ...liveFromRecord(key, r, prev.since),
      status: r.status ?? prev.status,
      tool: mergeTool(prev.tool, r.tool),
      error: r.error ?? prev.error,
    });
    return;
  }

  if (r.revision > prev.revision) {
    items.set(key, liveFromRecord(key, r, prev.since));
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

/** What one frame adds. `endedTurns` are the turns it says have ended; `baseline` the items it repeats. */
export function withFrame(
  live: LiveContent,
  frame: Pick<ControlNativeSnapshot, 'reset' | 'baseline' | 'records'>,
  lastLine: number | null,
): { live: LiveContent; endedTurns: ReadonlySet<string>; baseline: ReadonlySet<string> } {
  const { reset } = frame;
  const before =
    reset === 'initial' || reset === 'generation' || reset === 'context'
      ? NO_LIVE_CONTENT
      : live;
  const items = new Map(before.items);
  const order = [...before.order];
  const known = new Map(before.endedTurns);
  const baseline = new Set<string>();
  const endedTurns = new Set<string>();
  const add = (record: ContentRecord, repeated: boolean) => {
    const key = contentItemKey(record.turnId, record.itemId);
    if (repeated) baseline.add(key);
    else baseline.delete(key);
    applyContentRecord(items, order, record, repeated);
    if (record.kind !== 'terminal' || record.turnId === null) return;
    endedTurns.add(record.turnId);
    if (!known.has(record.turnId)) known.set(record.turnId, lastLine);
    for (const [other, item] of items)
      if (item.turnId === record.turnId && !item.complete)
        items.set(other, { ...item, complete: true });
  };
  for (const record of frame.baseline) add(record, true);
  for (const record of frame.records) add(record, false);
  return {
    live: { items, order, endedTurns: known, storedAs: before.storedAs },
    endedTurns,
    baseline,
  };
}

function buildEntry(item: LiveContentItem): ConversationEntry | null {
  const about = { id: `live:${item.key}`, at: item.at, turnId: item.turnId };
  const { text, tool } = item;
  const streaming = !item.complete;
  switch (item.kind) {
    case 'assistant':
      return text === '' && !streaming
        ? null
        : {
            ...about,
            kind: 'assistant',
            text,
            streaming,
            truncatedPrefix: !item.prefixKnown || item.omittedBytes > 0,
          };
    case 'reasoning-summary':
      return { ...about, kind: 'reasoning', text, streaming };
    case 'tool': {
      if (tool === null) return null;
      const name = tool.name ?? 'tool';
      const request = tool.title ?? tool.input ?? null;
      return {
        ...about,
        kind: 'tool',
        callId: tool.callId,
        name,
        step: tool.step ?? stepOf(name, tool.input ?? null, request),
        request,
        state: toolState(tool.lifecycle, tool.outcome),
        outcome: tool.summary ?? null,
        exitCode: tool.exitCode,
        input: tool.input ?? null,
        output: tool.output ?? null,
        locations: (tool.locations ?? []).map(({ path, line }) =>
          line == null ? path : `${path}:${line}`,
        ),
        changes: tool.changes ?? [],
        letters: tool.letters ?? [],
        pictures: [],
        agent: null,
      };
    }
    case 'terminal':
      return item.status === 'failed' && (text !== '' || item.error !== undefined)
        ? {
            ...about,
            kind: 'notice',
            level: 'error',
            text: text === '' ? (item.error?.message ?? '') : text,
            ...(item.error === undefined ? {} : { error: item.error }),
          }
        : null;
    default:
      return null;
  }
}

const cache = new WeakMap<LiveContentItem, ConversationEntry | null>();

/** The blocks of what is not stored yet. The same object for an item that did not change. */
export function liveEntries(
  { items, order, storedAs }: LiveContent,
  stored: Pick<StoredEntries, 'callIds'>,
): ConversationEntry[] {
  const calls = new Set(stored.callIds);
  return order.flatMap((key) => {
    const item = items.get(key);
    if (item === undefined || storedAs.has(key)) return [];
    const call = item.tool?.callId;
    if (item.kind === 'tool' && call != null) {
      if (calls.has(call)) return [];
      calls.add(call);
    }
    let entry = cache.get(item);
    if (entry === undefined) {
      entry = buildEntry(item);
      cache.set(item, entry);
    }
    return entry === null ? [] : [entry];
  });
}
