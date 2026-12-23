import { createHash } from 'node:crypto';
import type { TranscriptImage } from './messageSchema.ts';

/**
 * A picture a transcript keeps, described for a message and read by the address the message gives:
 * `<record>#<block>[/<part>]`, the record by its own id and the block by its place in it.
 */

const MAX_BYTES = 8 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const ADDRESS = /^([^#/]+)#(0|[1-9]\d*)(?:\/(0|[1-9]\d*))?$/;

/** As the source has it: null `data` for one that is not in the transcript, `''` for a broken one. */
export interface KeptPicture {
  readonly mediaType: string | null;
  readonly data: string | null;
}
export type ReadPicture =
  | { mediaType: string | null; data: string }
  | { unavailable: TranscriptImage['unavailable'] };

export function describePicture(
  address: string,
  { mediaType, data }: KeptPicture,
): TranscriptImage {
  const unavailable = (
    reason: TranscriptImage['unavailable'],
    bytes: number | null = null,
  ): TranscriptImage => ({
    address,
    mediaType,
    bytes,
    digest: null,
    unavailable: reason,
  });
  if (data === null) return unavailable('unsupported-source');
  if (data === '') return unavailable('malformed');
  const bytes =
    Math.floor((data.length * 3) / 4) -
    (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (bytes > MAX_BYTES) return unavailable('too-large', bytes);
  if (data.length % 4 !== 0 || !BASE64.test(data)) return unavailable('malformed');
  return {
    address,
    mediaType,
    bytes,
    digest: createHash('sha256').update(data).digest('hex'),
    unavailable: null,
  };
}

/** The same picture with its bytes; one that a message could not name cannot be read either. */
export function pictureBytes(address: string, kept: KeptPicture): ReadPicture {
  const { unavailable } = describePicture(address, kept);
  return unavailable === null && kept.data !== null
    ? { mediaType: kept.mediaType, data: kept.data }
    : { unavailable };
}

export function pictureAddress(
  address: string,
): { record: string; block: number; part: number | null } | null {
  const [, record, block, part] =
    (address.length > 256 ? null : ADDRESS.exec(address)) ?? [];
  if (record === undefined) return null;
  const at = {
    record,
    block: Number(block),
    part: part === undefined ? null : Number(part),
  };
  return Number.isSafeInteger(at.block) &&
    (at.part === null || Number.isSafeInteger(at.part))
    ? at
    : null;
}
