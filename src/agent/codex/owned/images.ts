import { readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { NativeAttachment } from '../../../attachments/pins.ts';
import type { AttachmentReference } from '../../../attachments/reference.ts';
import { CACHE_DIR } from '../../../config/paths.ts';
import { privateRuntimeDirectory } from '../../../runtime/store.ts';
import type { Session } from '../../../types.ts';
import { atomicWrite } from '../../../util/atomic.ts';

/**
 * Long past the turn start that reads a staged image, and short: on macOS a Seatbelt sandbox reads
 * everything it is not denied, so another session's Codex could read a copy while it exists.
 */
const STAGED_IMAGE_TTL_MS = 10 * 60 * 1000;
const CODEX_IMAGE_ROOT = join(CACHE_DIR, 'codex-images');

/**
 * What names a session's image directory: its registration, which outlives the conversation id.
 *
 * A created Codex session starts under a provisional uuid equal to its registration generation and
 * is promoted to the thread id Codex assigned once admitted. The App Server's sandbox mounted the
 * directory before that, and a mount does not follow a rename: a directory named by the uuid would
 * stage every image of the first run where the process cannot see it, and leave the provisional
 * directory behind on removal. The generation is the same before and after promotion. Only a registry
 * row older than generations has none, and the uuid names its directory until heal backfills one;
 * such a row was never sandboxed, since a sandbox is chosen at create, adopt or fork, which all
 * assign a generation.
 */
type CodexImageOwner = Pick<Session, 'uuid' | 'registrationGeneration'>;

/**
 * The directory of images one Codex session may open, outside the state directory.
 *
 * Codex is handed an image as a path it opens itself (`localImage`). An inline data URL is not an
 * option: Codex echoes a turn's input in its item notifications and history reads, and those frames
 * are bounded far below one image. The attachment store is not an option either: a sandboxed
 * provider is denied the whole state directory, and the store holds every session's images. So the
 * verified bytes are copied here, into a directory this session's sandbox mounts read-only. Linux
 * mounts nothing else of this tree; macOS Seatbelt denies by listing, not by mounting, so there the
 * copies of other sessions stay readable for the few minutes they exist.
 */
export function codexImageDir(session: CodexImageOwner): string {
  return join(CODEX_IMAGE_ROOT, session.registrationGeneration ?? session.uuid);
}

/**
 * The name an image is staged under: its attachment id, which is also how a history entry naming
 * the file is mapped back to the reference. Two uploads of the same bytes stay two references.
 */
function stagedCodexImageName(
  reference: Pick<AttachmentReference, 'id' | 'mediaType'>,
): string {
  return `${reference.id}.${reference.mediaType === 'image/png' ? 'png' : 'jpg'}`;
}

/**
 * The staged name a Codex history path carries, or null for any other path.
 *
 * Any session's directory counts: a forked thread's history still names the images its source
 * session staged. The name alone authorizes nothing — the caller resolves it only against the
 * references this session's own pins reach.
 */
export function stagedCodexImagePointer(path: string): string | null {
  return dirname(dirname(path)) === CODEX_IMAGE_ROOT ? basename(path) : null;
}

/**
 * Remove a session's staged images: its registration failed or the session was removed.
 *
 * Both names are removed — the registration's and, for a row staged before it had one, the uuid's.
 * `kept` is a registration that goes on under a new conversation id: its directory stays, since its
 * running process has that directory mounted.
 */
export function removeCodexImageDir(
  session: CodexImageOwner,
  kept?: CodexImageOwner,
): void {
  const keep = kept === undefined ? null : codexImageDir(kept);
  for (const key of new Set([session.registrationGeneration, session.uuid])) {
    // Never a path built from something that is not an id: `..` would be the root.
    if (key === undefined || !z.uuid().safeParse(key).success) continue;
    const dir = join(CODEX_IMAGE_ROOT, key);
    if (dir !== keep) rmSync(dir, { recursive: true, force: true });
  }
}

/** Create the session's image directory; a sandbox can mount only a directory that exists. */
export function ensureCodexImageDir(session: CodexImageOwner): string {
  const dir = codexImageDir(session);
  privateRuntimeDirectory(dir);
  return dir;
}

/**
 * Copy a message's verified images where this session's Codex can open them; their paths, in order.
 *
 * A file is kept ten minutes after it was last staged: Codex reads it when the turn starts, after
 * `turn/start` has answered, so it cannot be removed as soon as the call returns. Anything older is
 * removed on the next call.
 */
export async function stageCodexImages(
  session: CodexImageOwner,
  attachments: readonly NativeAttachment[],
  now = Date.now(),
): Promise<string[]> {
  if (attachments.length === 0) return [];
  const dir = ensureCodexImageDir(session);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (now - statSync(path).mtimeMs > STAGED_IMAGE_TTL_MS) rmSync(path, { force: true });
  }
  const paths: string[] = [];
  for (const { reference, bytes } of attachments) {
    const path = join(dir, stagedCodexImageName(reference));
    await atomicWrite(path, bytes);
    utimesSync(path, now / 1000, now / 1000);
    paths.push(path);
  }
  return paths;
}
