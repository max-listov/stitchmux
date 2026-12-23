import { createHash } from 'node:crypto';
import { type FileHandle, open } from 'node:fs/promises';
import { readImage } from '../agent/claude/images.ts';
import { readCodexImage } from '../agent/codex/images.ts';
import type { TranscriptImage } from '../agent/transcript/messageSchema.ts';
import { pictureAddress } from '../agent/transcript/pictures.ts';
import type { MachineConfig, Session } from '../types.ts';
import { conversationFile } from './conversationSource.ts';

export type TranscriptPicture =
  | { readonly mediaType: string | null; readonly base64: string }
  | { readonly unavailable: NonNullable<TranscriptImage['unavailable']> | 'not-found' };

const CHUNK = 4 * 1024 * 1024;

/** The lines that hold `needle`, without making text of the others: a transcript is mostly them. */
async function* linesHolding(
  file: FileHandle,
  needle: string,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  let rest = Buffer.alloc(0);
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(CHUNK), 0, CHUNK);
    const bytes = Buffer.concat([rest, buffer.subarray(0, bytesRead)]);
    const whole = bytesRead === 0 ? bytes.length : bytes.lastIndexOf(10) + 1;
    for (let at = bytes.indexOf(needle); at !== -1 && at < whole; ) {
      const from = bytes.lastIndexOf(10, at) + 1;
      const end = bytes.indexOf(10, at);
      const to = end === -1 ? whole : end;
      yield bytes.toString('utf8', from, to);
      at = bytes.indexOf(needle, to + 1);
    }
    if (bytesRead === 0) return;
    rest = bytes.subarray(whole);
  }
}

/** The runtimes that keep pictures in their transcripts; the messages of another name none. */
const READERS: Partial<Record<Session['agent'], typeof readImage>> = {
  claude: readImage,
  codex: readCodexImage,
};

/** The bytes of a picture a message named by its address. */
export async function readTranscriptImage(
  m: MachineConfig,
  session: Session,
  address: string,
  { agent, signal }: { agent?: string; signal?: AbortSignal } = {},
): Promise<TranscriptPicture> {
  const record = pictureAddress(address)?.record;
  if (record === undefined) return { unavailable: 'malformed' };
  const read = READERS[session.agent];
  const path = read === undefined ? null : conversationFile(m, session, agent);
  if (read === undefined || path === null) return { unavailable: 'not-found' };
  const file = await open(path, 'r').catch(() => null);
  if (file === null) return { unavailable: 'not-found' };
  try {
    for await (const line of linesHolding(file, record, signal)) {
      const found = read([line], address);
      if ('data' in found) return { mediaType: found.mediaType, base64: found.data };
      // The id may stand in other lines too, so one without the picture is not the end.
      if (found.unavailable !== null && found.unavailable !== 'malformed')
        return { unavailable: found.unavailable };
    }
    return { unavailable: 'not-found' };
  } finally {
    await file.close();
  }
}

/** As a message names it: the digest is of the encoded picture. */
export const pictureDigest = (base64: string): string =>
  createHash('sha256').update(base64).digest('hex');
