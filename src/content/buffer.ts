import { managedPeer } from '../chat/identity.ts';
import type { NativeTurnError } from '../runtime/projectionSchema.ts';
import type { MachineConfig, Session } from '../types.ts';
import {
  CONTENT_BASELINE_BYTES,
  CONTENT_EVENT_BYTES,
  CONTENT_ITEM_BYTES,
  CONTENT_MAX_ITEMS,
  CONTENT_MAX_RECORDS,
  CONTENT_REPLAY_BYTES,
  type ContentRecord,
  type ContentSnapshot,
} from './schema.ts';
import { textChunks, textTail } from './text.ts';
import type { ToolObservation } from './toolSchema.ts';

type Kind = ContentRecord['kind'];
const keyOf = (turnId: string | null, itemId: string) => JSON.stringify([turnId, itemId]);
const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const protectedItem = (item: ContentRecord) =>
  item.kind === 'request' || item.kind === 'terminal';

/** The bounded buffer is an observation cache, never native conversation history. */
export class ContentBuffer {
  revision = 0;
  private value: ContentSnapshot;
  private states = new Map<string, ContentRecord>();
  private pendingSurrogates = new Map<string, string>();
  private positions = new Map<string, ContentRecord>();
  private replayBytes = 0;
  constructor(m: MachineConfig, session: Session, generation: string) {
    this.value = {
      protocol: 1,
      target: managedPeer(m.rcPrefix, session),
      registrationGeneration: session.registrationGeneration ?? null,
      nativeId: session.nativeSession?.id ?? session.uuid,
      generation,
      sequence: 0,
      droppedThrough: 0,
      contextBoundary: 0,
      omittedRecords: 0,
      status: 'live',
      records: [],
      baseline: [],
    };
  }
  snapshot(): ContentSnapshot {
    return structuredClone(this.value);
  }
  noteOmitted(records: number): void {
    if (records !== 0) this.revision++;
    this.value.omittedRecords += records;
  }
  unavailable(): void {
    if (this.value.status !== 'unavailable') this.revision++;
    this.value.status = 'unavailable';
  }
  resetContext(): void {
    this.revision++;
    this.value.contextBoundary = ++this.value.sequence;
    this.value.droppedThrough = this.value.sequence;
    this.value.omittedRecords += this.value.records.length;
    this.value.records = [];
    this.value.baseline = [];
    this.states.clear();
    this.pendingSurrogates.clear();
    this.positions.clear();
    this.replayBytes = 0;
  }
  text(
    kind: 'assistant' | 'reasoning-summary',
    turnId: string,
    itemId: string,
    input: string,
    operation: 'append' | 'replace',
    complete = false,
  ): void {
    const key = keyOf(turnId, itemId);
    const prior = this.states.get(key) ?? this.positions.get(key);
    // A truncated baseline is not coverage-complete, but the native item is still terminal.
    if ((this.positions.get(key)?.complete || prior?.complete) && !complete) return;
    let text = input;
    if (operation === 'append') text = (this.pendingSurrogates.get(key) ?? '') + text;
    this.pendingSurrogates.delete(key);
    const last = text.charCodeAt(text.length - 1);
    if (!complete && last >= 0xd800 && last <= 0xdbff) {
      if (this.pendingSurrogates.size >= CONTENT_MAX_ITEMS)
        throw new Error('Native content partial-text window exceeded');
      this.pendingSurrogates.set(key, text.slice(-1));
      text = text.slice(0, -1);
    }
    if (
      operation === 'replace' &&
      prior?.text === text &&
      prior.complete === complete &&
      prior.omittedBytes === 0
    )
      return;
    if (!text.length && !complete && operation === 'append') return;
    const revision =
      operation === 'replace' ? (prior?.revision ?? 0) + 1 : (prior?.revision ?? 1);
    let offset = operation === 'append' ? (prior?.totalBytes ?? 0) : 0;
    // An append at byte zero IS the beginning of that item: nothing precedes it, so its prefix is
    // known. Only `replace` used to say so, and a runtime that streams its answer as deltas —
    // native Claude does — therefore marked every item as starting mid-text. A consumer reading
    // that flag honestly then prefixed EVERY answer with "the beginning is unavailable", including
    // four-character ones where nothing could have been omitted.
    const prefixKnown =
      operation === 'replace' || offset === 0 || prior?.prefixKnown === true;
    const chunks = textChunks(text, CONTENT_EVENT_BYTES);
    if (!chunks.length) chunks.push('');
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk === undefined) continue;
      const total = offset + Buffer.byteLength(chunk);
      this.push({
        kind,
        turnId,
        itemId,
        operation: i === 0 ? operation : 'append',
        revision,
        offsetBytes: offset,
        prefixKnown,
        text: chunk,
        totalBytes: total,
        omittedBytes: 0,
        complete: complete && i === chunks.length - 1,
        status: null,
        tool: null,
      });
      offset = total;
    }
    const tail = textTail(
      operation === 'append' ? (prior?.text ?? '') + text : text,
      CONTENT_ITEM_BYTES,
    );
    const record = this.value.records.at(-1);
    if (record === undefined) return;
    this.states.delete(key);
    const dropped = offset - Buffer.byteLength(tail.text);
    this.states.set(key, {
      ...record,
      operation: 'replace',
      text: tail.text,
      offsetBytes: dropped,
      totalBytes: offset,
      omittedBytes: dropped,
      // The kept tail carries the item's start only while nothing was dropped from it. The events
      // above answer "does this record begin the item"; this answers "does what a late reader gets
      // begin it", and a bounded window is exactly where those two part company.
      prefixKnown: prefixKnown && dropped === 0,
      complete: complete && prefixKnown && offset === Buffer.byteLength(tail.text),
    });
    this.rememberPosition({ ...record, complete });
    this.boundStates();
  }
  /**
   * Finalize open streaming text records (`assistant` / `reasoning-summary`) for a turn.
   * Preserves honest `complete: false` on baselines that already omitted bytes, while marking
   * their stream terminal so no late deltas append after completion.
   */
  completeText(turnId: string, itemId?: string): void {
    const targets: Array<{ kind: 'assistant' | 'reasoning-summary'; itemId: string }> =
      [];
    for (const [key, record] of this.states) {
      if (record.turnId !== turnId) continue;
      if (record.kind !== 'assistant' && record.kind !== 'reasoning-summary') continue;
      if (itemId !== undefined && record.itemId !== itemId) continue;
      if (record.complete || this.positions.get(key)?.complete) continue;
      targets.push({ kind: record.kind, itemId: record.itemId });
    }
    for (const target of targets) {
      this.text(target.kind, turnId, target.itemId, '', 'append', true);
    }
  }
  lifecycle(
    kind: Exclude<Kind, 'assistant' | 'reasoning-summary' | 'tool'>,
    turnId: string | null,
    itemId: string,
    status: string | null,
    text: string | null = null,
    error?: NativeTurnError,
  ): void {
    const key = keyOf(turnId, itemId);
    const previous = this.states.get(key);
    if (
      previous?.kind === kind &&
      previous.status === status &&
      previous.text === text &&
      previous.error?.code === error?.code &&
      previous.error?.message === error?.message
    )
      return;
    const record = this.push({
      kind,
      turnId,
      itemId,
      operation: 'lifecycle',
      revision: (previous?.revision ?? 0) + 1,
      offsetBytes: 0,
      prefixKnown: true,
      text,
      totalBytes: text === null ? 0 : Buffer.byteLength(text),
      omittedBytes: 0,
      complete: kind === 'terminal' || status === 'completed' || status === 'resolved',
      status,
      tool: null,
      ...(error === undefined ? {} : { error }),
    });
    this.states.delete(key);
    this.states.set(key, record);
    this.boundStates();
  }
  tool(turnId: string, itemId: string, observation: ToolObservation): void {
    const key = keyOf(turnId, itemId);
    const previous = this.states.get(key) ?? this.positions.get(key);
    if (
      previous?.tool?.lifecycle === 'completed' &&
      observation.lifecycle !== 'completed'
    )
      return;
    if (
      previous?.tool?.callId != null &&
      observation.callId !== null &&
      previous.tool.callId !== observation.callId
    )
      throw new Error('Native tool item changed call identity');
    const prev = previous?.tool;
    const title =
      observation.title !== undefined && observation.title !== null
        ? observation.title
        : prev?.title;
    const summary =
      observation.summary !== undefined && observation.summary !== null
        ? observation.summary
        : prev?.summary;
    const kind =
      observation.kind !== undefined && observation.kind !== null
        ? observation.kind
        : prev?.kind;
    const locations =
      observation.locations !== undefined && observation.locations.length > 0
        ? observation.locations
        : prev?.locations;
    const hasIncomingInput =
      observation.input !== undefined && observation.input !== null;
    const input = hasIncomingInput ? observation.input : prev?.input;
    const inputTruncated = hasIncomingInput
      ? observation.inputTruncated
      : prev?.inputTruncated;
    const hasIncomingOutput =
      observation.output !== undefined && observation.output !== null;
    const output = hasIncomingOutput ? observation.output : prev?.output;
    const outputTruncated = hasIncomingOutput
      ? observation.outputTruncated
      : prev?.outputTruncated;
    const tool: ToolObservation = {
      callId: observation.callId ?? prev?.callId ?? null,
      name: observation.name ?? prev?.name ?? null,
      lifecycle: observation.lifecycle,
      outcome:
        observation.outcome === 'unknown'
          ? (prev?.outcome ?? 'unknown')
          : observation.outcome,
      exitCode: observation.exitCode ?? prev?.exitCode ?? null,
      ...(title === undefined ? {} : { title }),
      ...(summary === undefined ? {} : { summary }),
      ...(kind === undefined ? {} : { kind }),
      ...(locations === undefined ? {} : { locations }),
      ...(input === undefined ? {} : { input }),
      ...(inputTruncated === undefined ? {} : { inputTruncated }),
      ...(output === undefined ? {} : { output }),
      ...(outputTruncated === undefined ? {} : { outputTruncated }),
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(tool)) return;
    const record = this.push({
      kind: 'tool',
      turnId,
      itemId,
      operation: 'lifecycle',
      revision: (previous?.revision ?? 0) + 1,
      offsetBytes: 0,
      prefixKnown: true,
      text: null,
      totalBytes: 0,
      omittedBytes: 0,
      complete: tool.lifecycle === 'completed',
      status: tool.lifecycle,
      tool,
    });
    this.states.delete(key);
    this.states.set(key, record);
    this.rememberPosition(record);
    this.boundStates();
  }
  private rememberPosition(record: ContentRecord): void {
    const key = keyOf(record.turnId, record.itemId);
    this.positions.delete(key);
    // Keep only structural identity/lifecycle in the eviction index so tool input/output payloads
    // never accumulate across the 256-slot history map.
    const tool =
      record.tool === null
        ? null
        : {
            callId: record.tool.callId,
            name: record.tool.name,
            lifecycle: record.tool.lifecycle,
            outcome: record.tool.outcome,
            exitCode: record.tool.exitCode,
          };
    this.positions.set(key, { ...record, text: null, tool });
    while (this.positions.size > 256) {
      const oldest = this.positions.keys().next().value;
      if (oldest === undefined) break;
      this.positions.delete(oldest);
    }
  }
  private push(input: Omit<ContentRecord, 'sequence' | 'at'>): ContentRecord {
    this.revision++;
    const record = {
      ...input,
      sequence: ++this.value.sequence,
      at: new Date().toISOString(),
    };
    this.value.records.push(record);
    this.replayBytes += sizeOf(record) + 1;
    while (
      this.value.records.length > CONTENT_MAX_RECORDS ||
      this.replayBytes > CONTENT_REPLAY_BYTES
    ) {
      const removed = this.value.records.shift();
      if (removed) {
        this.replayBytes -= sizeOf(removed) + 1;
        this.value.droppedThrough = removed.sequence;
        this.value.omittedRecords++;
      }
    }
    return record;
  }
  private boundStates(): void {
    while (
      this.states.size > CONTENT_MAX_ITEMS ||
      sizeOf([...this.states.values()]) > CONTENT_BASELINE_BYTES
    ) {
      const candidate =
        [...this.states].find(([, item]) => !protectedItem(item)) ??
        this.states.entries().next().value;
      if (candidate === undefined) break;
      this.states.delete(candidate[0]);
      this.pendingSurrogates.delete(candidate[0]);
      this.value.omittedRecords++;
    }
    this.value.baseline = [...this.states.values()];
  }
}
