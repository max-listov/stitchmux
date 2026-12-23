import type { TranscriptImage } from '../transcript/messageSchema.ts';
import { rec, str } from '../transcript/normalize.ts';
import {
  describePicture,
  type KeptPicture,
  pictureAddress,
  pictureBytes,
  type ReadPicture,
} from '../transcript/pictures.ts';
import { contentItems } from './content.ts';

function kept(item: Record<string, unknown>): KeptPicture {
  const source = rec(item.source);
  return {
    mediaType: str(source?.media_type),
    data: str(source?.type) === 'base64' ? (str(source?.data) ?? '') : null,
  };
}

/** Upper blocks use #outer; tool-result parts use #outer/inner. Both index the source. */
export const imageDescriptor = (
  item: Record<string, unknown>,
  entryUuid: string,
  index: number,
  inner?: number,
): TranscriptImage =>
  describePicture(
    `${entryUuid}#${index}${inner === undefined ? '' : `/${inner}`}`,
    kept(item),
  );

/** No bytes on messages; readers ask for them only when displaying the image. */
export function resultImages(
  item: Record<string, unknown>,
  uuid: string,
  outer: number,
): TranscriptImage[] {
  if (!Array.isArray(item.content)) return [];
  return item.content.flatMap((value, inner) => {
    const block = rec(value);
    return block && block.type === 'image'
      ? [imageDescriptor(block, uuid, outer, inner)]
      : [];
  });
}

export function readImage(lines: string[], address: string): ReadPicture {
  const at = pictureAddress(address);
  if (at === null) return { unavailable: 'malformed' };
  for (const raw of lines) {
    if (!raw.includes(at.record)) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = rec(JSON.parse(raw));
    } catch {
      continue;
    }
    if (!entry || str(entry.uuid) !== at.record) continue;
    let item = rec(contentItems(entry)[at.block]);
    if (at.part !== null)
      item =
        item?.type === 'tool_result' && Array.isArray(item.content)
          ? rec(item.content[at.part])
          : null;
    return item?.type === 'image'
      ? pictureBytes(address, kept(item))
      : { unavailable: 'malformed' };
  }
  return { unavailable: 'malformed' };
}
