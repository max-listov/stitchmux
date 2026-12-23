import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createZstdDecompress } from 'node:zlib';
import { z } from 'zod';
import type { MachineConfig, Session } from '../../types.ts';
import { iterateStreamLines } from '../../util/readLines.ts';
import { isRecord } from '../../util/record.ts';

import { codexProfile } from './profileRoot.ts';
import { codexRolloutFiles } from './rolloutFiles.ts';

interface Selector {
  turnId: string;
  itemId: string;
  offset: number;
}
const media = z.enum(['image/png', 'image/jpeg', 'image/webp']);
const maxLength = 16 * 1024 * 1024;
const sliceLength = 128 * 1024;
type ImageResult = { mediaType: z.output<typeof media>; base64: string };
function savedImage(url: unknown): ImageResult | null {
  if (typeof url !== 'string' || url.length > maxLength + 64) return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/]+={0,2})$/.exec(
    url,
  );
  if (!match?.[2] || match[2].length % 4 !== 0) return null;
  const type = media.parse(match[1]);
  const base64 = match[2];
  const header = Buffer.from(base64.slice(0, 24), 'base64');
  const valid =
    type === 'image/png'
      ? header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : type === 'image/jpeg'
        ? header.subarray(0, 3).toString('hex') === 'ffd8ff'
        : header.toString('ascii', 0, 4) === 'RIFF' &&
          header.toString('ascii', 8, 12) === 'WEBP';
  return valid ? { mediaType: type, base64 } : null;
}

/** ImageView is a nested event. The pixels are in the enclosing call's response. Only
 * pair an ordered batch with a single unambiguous call and the exact same number of results.
 * The path recorded in a call is never opened, even when the original file still exists. */
export function imageMatcher(selector: Selector) {
  let turn = false;
  const calls = new Map<string, string[]>();
  return (record: unknown): ImageResult | null => {
    if (!isRecord(record) || !isRecord(record.payload)) return null;
    const p = record.payload;
    if (
      record.type === 'event_msg' &&
      (p.type === 'task_started' || p.type === 'task_complete')
    ) {
      calls.clear();
      turn = p.type === 'task_started' && p.turn_id === selector.turnId;
    }
    if (!turn) return null;
    if (record.type === 'response_item' && typeof p.call_id === 'string') {
      if (
        (p.type === 'custom_tool_call' && p.name === 'exec') ||
        (p.type === 'function_call' && p.name === 'view_image')
      )
        calls.set(p.call_id, []);
      if (p.type !== 'custom_tool_call_output' && p.type !== 'function_call_output')
        return null;
      const ids = calls.get(p.call_id);
      calls.delete(p.call_id);
      if (!ids || !Array.isArray(p.output)) return null;
      const images = p.output.filter(
        (item: unknown) => isRecord(item) && item.type === 'input_image',
      );
      if (ids.length !== images.length || new Set(ids).size !== ids.length) return null;
      const image: unknown = images[ids.indexOf(selector.itemId)];
      return isRecord(image) ? savedImage(image.image_url) : null;
    }
    if (
      record.type === 'event_msg' &&
      p.type === 'item_completed' &&
      p.turn_id === selector.turnId &&
      isRecord(p.item) &&
      p.item.type === 'ImageView' &&
      typeof p.item.id === 'string'
    ) {
      if (calls.size !== 1) {
        calls.clear();
        return null;
      }
      for (const ids of calls.values()) ids.push(p.item.id);
    }
    return null;
  };
}

export async function visitSavedItems<T>(
  root: string | undefined,
  id: string,
  match: (record: unknown) => T | null,
  signal?: AbortSignal,
) {
  for (const file of codexRolloutFiles(root, id)) {
    signal?.throwIfAborted();
    const descriptor = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const raw = descriptor.createReadStream();
    const stream = file.compressed ? raw.pipe(createZstdDecompress()) : raw;
    if (file.compressed) raw.on('error', (error) => stream.destroy(error));
    let first = true;
    try {
      for await (const row of iterateStreamLines(stream, {
        signal,
        maxLineBytes: maxLength * 2,
      })) {
        if (row.oversized) return null;
        const record: unknown = JSON.parse(row.text);
        if (first) {
          if (
            !isRecord(record) ||
            record.type !== 'session_meta' ||
            !isRecord(record.payload) ||
            record.payload.id !== id
          )
            return null;
          first = false;
        }
        const found = match(record);
        if (found !== null) return found;
      }
    } finally {
      stream.destroy();
      raw.destroy();
    }
  }
  return null;
}

// The control layer authorizes the exact target on every slice. Share only a short, bounded
// window of decoded records, keyed by profile, registration, thread, turn and item.
const recentlyRead = new Map<string, { until: number; image: ImageResult }>();
export async function readToolImage(
  m: MachineConfig,
  session: Session,
  selector: Selector,
  signal?: AbortSignal,
) {
  const root = codexProfile(session, m).sessionsDir;
  const key = JSON.stringify([
    root,
    session.uuid,
    session.registrationGeneration,
    selector.turnId,
    selector.itemId,
  ]);
  for (const [id, entry] of recentlyRead)
    if (entry.until < Date.now()) recentlyRead.delete(id);
  const image =
    recentlyRead.get(key)?.image ??
    (await visitSavedItems(root, session.uuid, imageMatcher(selector), signal));
  if (!image || selector.offset >= image.base64.length) return null;
  const { offset } = selector;
  const total = image.base64.length;
  const base64 = image.base64.slice(offset, offset + sliceLength);
  if (offset + base64.length < total) {
    recentlyRead.set(key, { until: Date.now() + 30_000, image });
    let held = 0;
    for (const [id, entry] of [...recentlyRead].reverse()) {
      held += entry.image.base64.length;
      if (held > maxLength * 2) recentlyRead.delete(id);
    }
  } else recentlyRead.delete(key);
  return { mediaType: image.mediaType, base64, offset, total };
}
