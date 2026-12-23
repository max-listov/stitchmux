import type { ContentRecord } from '../../content/schema.ts';
import { utf8ByteLength } from '../../util/redactText.ts';

export interface CompactedRecord {
  record: ContentRecord;
  /** Number of input delta records losslessly folded into this entry. */
  sourceCount: number;
}

export const keepNewest = <T>(items: readonly T[], count: number): T[] =>
  items.slice(items.length - count);

export const keepOldest = <T>(items: readonly T[], count: number): T[] =>
  items.slice(0, count);

// How many entries fit, found by halving rather than by dropping one at a time. The frame only
// shrinks as entries are removed, so the answer is monotonic and a binary search is exact — and
// the difference is not academic: shedding singly cost 4.5 SECONDS on a two-megabyte snapshot,
// because each step re-serializes the whole thing. Nine measurements instead of four hundred and
// twenty-four. Zero is returned without being probed; the caller checks the result.
export function largestFitting(
  length: number,
  probe: (count: number) => boolean,
): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (probe(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function droppedSources(
  entries: readonly CompactedRecord[],
  keptCount: number,
): number {
  let dropped = 0;
  for (let i = 0; i < entries.length - keptCount; i++) {
    dropped += entries[i]?.sourceCount ?? 0;
  }
  return dropped;
}

export function strictlyAscendingUpTo(
  records: readonly ContentRecord[],
  maxSequence: number,
): boolean {
  let previous = -1;
  for (const record of records) {
    if (record.sequence <= previous || record.sequence > maxSequence) return false;
    previous = record.sequence;
  }
  return true;
}

function recordBytes(text: string | null): number {
  return text === null ? 0 : utf8ByteLength(text);
}

/**
 * Losslessly coalesce contiguous `append` deltas and superseded `replace`/`lifecycle` updates for
 * the same `(turnId, itemId)` so per-delta JSON envelope overhead never forces prefix drops.
 * Entries are returned in ascending `sequence` order so newest-first shedding never drops a newer
 * item ahead of an older one.
 */
export function compactContentRecords(
  records: readonly ContentRecord[],
): CompactedRecord[] {
  const compacted: CompactedRecord[] = [];
  const lastByKey = new Map<string, number>();
  for (const record of records) {
    const key = JSON.stringify([record.turnId, record.itemId]);
    const previousIndex = lastByKey.get(key);
    if (previousIndex !== undefined) {
      const existing = compacted[previousIndex];
      if (existing !== undefined) {
        const prev = existing.record;
        const contiguousAppend =
          record.operation === 'append' &&
          prev.kind === record.kind &&
          prev.revision === record.revision &&
          (prev.operation === 'append' || prev.operation === 'replace') &&
          record.omittedBytes === 0 &&
          prev.offsetBytes + recordBytes(prev.text) === record.offsetBytes;
        if (contiguousAppend) {
          compacted[previousIndex] = {
            record: {
              ...record,
              operation: prev.operation,
              offsetBytes: prev.offsetBytes,
              prefixKnown: prev.prefixKnown,
              text: (prev.text ?? '') + (record.text ?? ''),
              totalBytes: record.totalBytes,
              omittedBytes: prev.omittedBytes,
              complete: record.complete,
            },
            sourceCount: existing.sourceCount + 1,
          };
          continue;
        }
        const supersedesWholeItem =
          prev.kind === record.kind &&
          record.revision >= prev.revision &&
          ((record.operation === 'replace' && record.offsetBytes === 0) ||
            record.operation === 'lifecycle');
        if (supersedesWholeItem) {
          compacted[previousIndex] = {
            record,
            sourceCount: existing.sourceCount + 1,
          };
          continue;
        }
      }
    }
    lastByKey.set(key, compacted.length);
    compacted.push({ record, sourceCount: 1 });
  }
  compacted.sort((left, right) => left.record.sequence - right.record.sequence);
  return compacted;
}
