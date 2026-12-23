import {
  CONTENT_FILE_MAX_BYTES,
  CONTENT_MAX_RECORDS,
  type ContentRecord,
} from './schema.ts';

export interface SavedHistoryBinding {
  readonly messageId: string;
  readonly turnId: string;
}

export interface SavedHistoryTurnModel {
  readonly turnId: string;
  readonly model: string;
  readonly provider?: string;
}

export interface SavedHistoryResult {
  readonly bindings: SavedHistoryBinding[];
  readonly records: ContentRecord[];
  readonly omitted: number;
  readonly turnModels?: SavedHistoryTurnModel[];
}

/** Construct a completed, baseline-style `ContentRecord` with zeroed live-stream cursor fields. */
export function baseSavedRecord(
  turnId: string,
  itemId: string,
  at: string,
): Omit<ContentRecord, 'kind' | 'operation'> {
  return {
    sequence: 0,
    revision: 1,
    turnId,
    itemId,
    at,
    offsetBytes: 0,
    totalBytes: 0,
    omittedBytes: 0,
    prefixKnown: true,
    complete: true,
    text: null,
    tool: null,
    status: null,
  };
}

/**
 * Bounded collector for replayed on-disk conversation history (`RecordedNativeHistory`).
 *
 * When a long session exceeds `CONTENT_MAX_RECORDS` or `CONTENT_FILE_MAX_BYTES`, evicts oldest
 * `reasoning-summary` entries first, then oldest `tool` entries, then oldest `usage` entries,
 * and only evicts `assistant` / `terminal` records as a last resort so prior assistant answers
 * survive heavy tool activity.
 */
export function createSavedHistoryCollector() {
  const items = new Map<string, { record: ContentRecord; bytes: number }>();
  const bindings: SavedHistoryBinding[] = [];
  const bindingKeys = new Set<string>();
  const turnModels = new Map<string, SavedHistoryTurnModel>();
  let bytes = 0;
  let omitted = 0;

  function pickEvictionKey(): string | undefined {
    for (const [id, entry] of items) {
      if (entry.record.kind === 'reasoning-summary') return id;
    }
    for (const [id, entry] of items) {
      if (entry.record.kind === 'tool') return id;
    }
    for (const [id, entry] of items) {
      if (entry.record.kind === 'usage') return id;
    }
    return items.keys().next().value;
  }

  function push(record: ContentRecord): void {
    const size = Buffer.byteLength(JSON.stringify(record));
    const prior = items.get(record.itemId);
    if (prior !== undefined) bytes -= prior.bytes;
    items.set(record.itemId, { record, bytes: size });
    bytes += size;
    while (items.size > CONTENT_MAX_RECORDS || bytes > CONTENT_FILE_MAX_BYTES) {
      const victimKey = pickEvictionKey();
      if (victimKey === undefined) break;
      const victim = items.get(victimKey);
      if (victim === undefined) break;
      bytes -= victim.bytes;
      items.delete(victimKey);
      omitted += 1;
    }
  }

  function get(itemId: string): ContentRecord | undefined {
    return items.get(itemId)?.record;
  }

  function bind(messageId: string, turnId: string): void {
    if (!messageId || messageId.length > 128 || !turnId || turnId.length > 128) return;
    const key = `${messageId}\0${turnId}`;
    if (bindingKeys.has(key)) return;
    bindingKeys.add(key);
    bindings.push({ messageId, turnId });
    if (bindings.length > CONTENT_MAX_RECORDS) {
      const dropped = bindings.shift();
      if (dropped) bindingKeys.delete(`${dropped.messageId}\0${dropped.turnId}`);
    }
  }

  function recordTurnModel(turnId: string, model: string, provider?: string): void {
    const trimmedTurn = turnId.trim();
    const trimmedModel = model.trim();
    if (
      !trimmedTurn ||
      trimmedTurn.length > 256 ||
      !trimmedModel ||
      trimmedModel.length > 256
    ) {
      return;
    }
    const trimmedProvider = provider?.trim();
    turnModels.delete(trimmedTurn);
    turnModels.set(trimmedTurn, {
      turnId: trimmedTurn,
      model: trimmedModel,
      ...(trimmedProvider && trimmedProvider.length <= 128
        ? { provider: trimmedProvider }
        : {}),
    });
    while (turnModels.size > CONTENT_MAX_RECORDS) {
      const oldest = turnModels.keys().next().value;
      if (oldest === undefined) break;
      turnModels.delete(oldest);
    }
  }

  return {
    push,
    get,
    bind,
    recordTurnModel,
    read: (): SavedHistoryResult => {
      const models = [...turnModels.values()];
      return {
        bindings,
        records: [...items.values()].map((entry) => entry.record),
        omitted,
        ...(models.length > 0 ? { turnModels: models } : {}),
      };
    },
  };
}
