import { join, resolve } from 'node:path';
import type { z } from 'zod';
import { HOME } from '../util/home.ts';
import { type ReadControlDirectoryOptions, readControlDirectory } from './directories.ts';
import type {
  ControlDirectoryReadSchema,
  ControlDirectoryResult,
} from './schema/directory.ts';
import { refusals } from './schema/refusals.ts';

/**
 * How long one listing may take before its call is answered without it. Under the read admission's
 * own five seconds, so the call — and its read slot — always ends here first.
 */
const DIRECTORY_DEADLINE_MS = 4_000;

/**
 * Listings still blocked in the kernel after their call was answered. A system call cannot be
 * cancelled: on a Mac without access to a protected folder, `opendir` waits in `tccd` until a person
 * answers the system dialog — minutes, or never. Each one holds a filesystem thread, so the number
 * is bounded, and a path already blocked is not asked again.
 */
const MAX_UNSETTLED = 4;
const unsettled = new Set<string>();

/** Folders macOS asks permission for before an app may read them (TCC "Files and Folders"). */
const PROTECTED = [
  'Desktop',
  'Documents',
  'Downloads',
  join('Library', 'Mobile Documents'),
].map((name) => join(HOME, name));

function underProtectedFolder(path: string): boolean {
  return (
    path === '/Volumes' ||
    path.startsWith('/Volumes/') ||
    PROTECTED.some((root) => path === root || path.startsWith(`${root}/`))
  );
}

function unresponsive(path: string) {
  return refusals.errors.DIRECTORY_UNRESPONSIVE({
    message:
      process.platform === 'darwin' && underProtectedFolder(path)
        ? 'The folder did not answer: macOS is most likely waiting for permission to read it. ' +
          'Answer the system dialog, or allow StitchMux under System Settings › Privacy & Security, then retry'
        : 'The folder did not answer in time; its volume may be slow or unreachable',
  });
}

const TIMED_OUT = Symbol('directory deadline');

/**
 * `directory.list` with a deadline of its own, so a listing blocked in the kernel ends its call and
 * frees its read slot instead of holding one of four for as long as the kernel keeps it.
 *
 * The refusal is `DIRECTORY_UNRESPONSIVE`, not `TIMEOUT`: the daemon is not overloaded, this folder
 * is not answering. A refusal the kernel itself gives — a macOS permission denied — arrives as
 * `PERMISSION_DENIED` from the listing.
 */
export async function readControlDirectoryWithin(
  input: z.output<typeof ControlDirectoryReadSchema>,
  signal: AbortSignal,
  options: ReadControlDirectoryOptions = {},
  read: typeof readControlDirectory = readControlDirectory,
  deadlineMs = DIRECTORY_DEADLINE_MS,
): Promise<ControlDirectoryResult> {
  const path = resolve(input.path ?? options.defaultPath ?? HOME);
  if (unsettled.has(path) || unsettled.size >= MAX_UNSETTLED) throw unresponsive(path);
  const work = read(input, signal, options);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(TIMED_OUT), deadlineMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } catch (error) {
    if (error !== TIMED_OUT) throw error;
    unsettled.add(path);
    void work.then(
      () => unsettled.delete(path),
      () => unsettled.delete(path),
    );
    throw unresponsive(path);
  } finally {
    clearTimeout(timer);
  }
}
