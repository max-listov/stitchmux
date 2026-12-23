import type { TranscriptImage } from '../transcript/messageSchema.ts';
import { rec, str } from '../transcript/normalize.ts';
import {
  describePicture,
  type KeptPicture,
  pictureAddress,
  pictureBytes,
  type ReadPicture,
} from '../transcript/pictures.ts';

/*
 * Codex keeps a picture where the model was given it: in the message that attached it, or in the
 * output of the call that looked at it. One call may look at several, and the `ImageView` events
 * beside it name only their files, which may be gone by now.
 */

const DATA_URL = /^data:([^;,]+);base64,/;

function kept(item: Record<string, unknown>): KeptPicture {
  const url = str(item.image_url) ?? '';
  const head = DATA_URL.exec(url);
  return head === null
    ? { mediaType: null, data: url === '' ? '' : null }
    : { mediaType: head[1] ?? null, data: url.slice(head[0].length) };
}

/** What a record holds, and the id its pictures are addressed by: of its message, or of its call. */
function holderOf(payload: Record<string, unknown>): {
  id: string | null;
  items: unknown[];
} {
  if (payload.type === 'message')
    return {
      id: str(payload.id),
      items: Array.isArray(payload.content) ? payload.content : [],
    };
  const output = rec(payload.output)?.content ?? payload.output;
  return { id: str(payload.call_id), items: Array.isArray(output) ? output : [] };
}

/** The pictures of a record, each at its place in it; none on a record that has no id to call it by. */
export function codexImages(
  payload: Record<string, unknown>,
): Map<number, TranscriptImage> {
  const { id, items } = holderOf(payload);
  const found = new Map<number, TranscriptImage>();
  for (const [index, value] of items.entries()) {
    const item = rec(value);
    if (id !== null && item?.type === 'input_image')
      found.set(index, describePicture(`${id}#${index}`, kept(item)));
  }
  return found;
}

export function readCodexImage(lines: string[], address: string): ReadPicture {
  const at = pictureAddress(address);
  if (at === null || at.part !== null) return { unavailable: 'malformed' };
  for (const line of lines) {
    if (!line.includes(at.record) || !line.includes('"input_image"')) continue;
    let payload: Record<string, unknown> | null;
    try {
      payload = rec(rec(JSON.parse(line))?.payload);
    } catch {
      continue;
    }
    if (payload === null) continue;
    const { id, items } = holderOf(payload);
    const item = id === at.record ? rec(items[at.block]) : null;
    if (item?.type === 'input_image') return pictureBytes(address, kept(item));
  }
  return { unavailable: 'malformed' };
}
