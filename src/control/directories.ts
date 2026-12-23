import { createHash } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { AppError } from 'stitchkit';
import { z } from 'zod';
import { HOME } from '../util/home.ts';
import { log } from '../util/log.ts';
import { isWithinWorkspaceRoot } from './grants/policy.ts';
import {
  ControlDirectoryEntryKindSchema,
  type ControlDirectoryReadSchema,
  type ControlDirectoryResult,
  ControlDirectoryResultSchema,
} from './schema/directory.ts';
import { refusals } from './schema/refusals.ts';

export interface ReadControlDirectoryOptions {
  /** When set, confine traversal to these canonicalized workspace roots and omit `parent` above them. */
  readonly allowedWorkspaces?: readonly string[] | undefined;
  /** Override for omitted `input.path` (defaults to `HOME`). */
  readonly defaultPath?: string | undefined;
}

const CursorSchema = z
  .object({
    path: z.string(),
    version: z.string(),
    after: z.string(),
    hidden: z.boolean(),
    kind: ControlDirectoryEntryKindSchema.nullable(),
  })
  .strict();
type Entry = ControlDirectoryResult['entries'][number];
const identity = (stat: Awaited<ReturnType<typeof lstat>>): string =>
  [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join(':');
// The listing itself is part of the version: a directory's mtime comes from the kernel's coarse
// clock, so an entry added within the same tick as the previous change leaves the stat unchanged.
const version = (stat: string, names: [string, Entry['kind']][]): string =>
  createHash('sha256')
    .update(
      JSON.stringify([stat, names.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]),
    )
    .digest('hex');

async function directoryStat(path: string) {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    const stat = await lstat(current);
    if (stat.isSymbolicLink())
      throw refusals.errors.SYMLINK_REFUSED({
        message: 'Directory symlinks are not followed',
      });
    if (!stat.isDirectory())
      throw refusals.errors.NOT_A_DIRECTORY({
        message: 'Requested entry is not a directory',
      });
  }
  return lstat(path);
}

/** Resolve the deepest existing ancestor via `realpath` and re-attach remaining segments. */
async function resolveNearestExistingPath(rawPath: string): Promise<string | null> {
  const suffix: string[] = [];
  let probe = rawPath;
  for (;;) {
    const parent = dirname(probe);
    if (parent === probe) {
      try {
        return join(await realpath(probe), ...suffix);
      } catch {
        return null;
      }
    }
    suffix.unshift(basename(probe));
    probe = parent;
    try {
      return join(await realpath(probe), ...suffix);
    } catch {
      // Keep walking up until an existing ancestor resolves.
    }
  }
}

/**
 * Reject symlinks strictly below the matched canonical workspace root while permitting OS-level
 * ancestor symlinks above it (such as `/tmp` -> `/private/tmp`).
 */
async function assertNoSymlinkBelowRoot(
  rawPath: string,
  matchedRoots: ReadonlySet<string>,
): Promise<void> {
  const root = parse(rawPath).root;
  let current = root;
  let enteredRoot = matchedRoots.has(root);
  for (const part of rawPath.slice(root.length).split('/').filter(Boolean)) {
    current = join(current, part);
    const stat = await lstat(current);
    if (enteredRoot) {
      if (stat.isSymbolicLink())
        throw refusals.errors.SYMLINK_REFUSED({
          message: 'Directory symlinks are not followed',
        });
      if (!stat.isDirectory())
        throw refusals.errors.NOT_A_DIRECTORY({
          message: 'Requested entry is not a directory',
        });
    } else if (matchedRoots.has(await realpath(current))) {
      enteredRoot = true;
    }
  }
  if (!enteredRoot)
    throw refusals.errors.SYMLINK_REFUSED({
      message: 'Directory symlinks are not followed',
    });
}

async function canonicalDirectoryForGrant(
  rawPath: string,
  allowedWorkspaces: readonly string[],
): Promise<{ path: string; allowedRoots: string[] }> {
  if (allowedWorkspaces.length === 0)
    throw refusals.errors.FORBIDDEN({
      message: 'App grant does not permit access to any workspace',
    });
  const allowedRoots: string[] = [];
  for (const root of allowedWorkspaces) {
    try {
      const canonical = await realpath(root);
      if ((await lstat(canonical)).isDirectory()) allowedRoots.push(canonical);
    } catch {
      // Skip vanished roots; if none remain, fail closed below.
    }
  }
  const inAllowed = (candidate: string) =>
    allowedRoots.some((root) => isWithinWorkspaceRoot(candidate, root));
  const outside = () =>
    refusals.errors.FORBIDDEN({
      message: 'Workspace is outside the App Grant allowedWorkspaces',
    });
  if (allowedRoots.length === 0) throw outside();

  let resolved: string;
  try {
    resolved = await realpath(rawPath);
  } catch (error) {
    const effective = await resolveNearestExistingPath(rawPath);
    if (effective === null || !inAllowed(effective)) throw outside();
    await assertNoSymlinkBelowRoot(
      rawPath,
      new Set(allowedRoots.filter((root) => isWithinWorkspaceRoot(effective, root))),
    );
    throw error;
  }
  if (!inAllowed(resolved)) throw outside();
  await assertNoSymlinkBelowRoot(
    rawPath,
    new Set(allowedRoots.filter((root) => isWithinWorkspaceRoot(resolved, root))),
  );
  return { path: resolved, allowedRoots };
}

/** Names-only, versioned directory pages. Changed directories explicitly invalidate pagination. */
export async function readControlDirectory(
  input: z.output<typeof ControlDirectoryReadSchema>,
  signal: AbortSignal,
  options?: ReadControlDirectoryOptions,
): Promise<ControlDirectoryResult> {
  let path = resolve(input.path ?? options?.defaultPath ?? HOME);
  let allowedRoots: string[] | undefined;
  try {
    signal.throwIfAborted();
    if (options?.allowedWorkspaces !== undefined) {
      const confined = await canonicalDirectoryForGrant(path, options.allowedWorkspaces);
      path = confined.path;
      allowedRoots = confined.allowedRoots;
    }
    const stat = identity(await directoryStat(path));
    let cursor: z.infer<typeof CursorSchema> | null = null;
    if (input.cursor !== null) {
      try {
        cursor = CursorSchema.parse(
          JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')),
        );
      } catch {
        throw refusals.errors.INVALID_CURSOR({ message: 'Directory cursor is invalid' });
      }
    }
    const after = cursor?.after ?? '';
    const expectedKind = input.kind ?? null;
    const entries: Entry[] = [];
    const names: [string, Entry['kind']][] = [];
    let scanned = 0;
    let total = 0;
    const directory = await opendir(path);
    for await (const item of directory) {
      signal.throwIfAborted();
      if (++scanned > 20_000)
        throw refusals.errors.DIRECTORY_TOO_LARGE({
          message: 'Directory exceeds listing budget',
        });
      const kind = item.isSymbolicLink()
        ? 'symlink'
        : item.isDirectory()
          ? 'dir'
          : item.isFile()
            ? 'file'
            : 'other';
      names.push([item.name, kind]);
      if (!input.includeHidden && item.name.startsWith('.')) continue;
      if (input.kind !== undefined && kind !== input.kind) continue;
      total++;
      if (item.name <= after) continue;
      entries.push({ name: item.name, path: join(path, item.name), kind });
    }
    const stamp = version(stat, names);
    if (
      identity(await directoryStat(path)) !== stat ||
      (cursor !== null &&
        (cursor.path !== path ||
          cursor.hidden !== input.includeHidden ||
          cursor.kind !== expectedKind ||
          cursor.version !== stamp))
    )
      throw refusals.errors.STALE_CURSOR({
        message: 'Directory changed; restart listing',
      });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const page: ControlDirectoryResult['entries'] = [];
    let bytes = 0;
    for (const item of entries.slice(0, input.limit)) {
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (bytes > 240 * 1024) break;
      page.push(item);
    }
    const last = page.at(-1);
    const candidateParent = dirname(path);
    const parent =
      candidateParent === path
        ? null
        : allowedRoots === undefined ||
            allowedRoots.some((root) => isWithinWorkspaceRoot(candidateParent, root))
          ? candidateParent
          : null;
    return ControlDirectoryResultSchema.parse({
      path,
      parent,
      entries: page,
      total,
      nextCursor:
        last !== undefined && page.length < entries.length
          ? Buffer.from(
              JSON.stringify({
                path,
                version: stamp,
                after: last.name,
                hidden: input.includeHidden,
                kind: expectedKind,
              }),
            ).toString('base64url')
          : null,
    });
  } catch (error) {
    if (error instanceof AppError || signal.aborted) throw error;
    log.error({ msg: 'directory listing failed', path, reason: String(error) });
    throw directoryRefusal(error);
  }
}

/** What the caller is told for a filesystem error, by its code; never the error's own text. */
export function directoryRefusal(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
) {
  const code = error instanceof Error && 'code' in error ? error.code : null;
  if (code === 'ENOENT')
    return refusals.errors.NOT_FOUND({ message: 'Directory was not found' });
  if (code === 'ENOTDIR')
    return refusals.errors.NOT_A_DIRECTORY({
      message: 'Requested entry is not a directory',
    });
  if (code === 'EACCES' || code === 'EPERM')
    return refusals.errors.PERMISSION_DENIED({
      // macOS answers a folder it has not allowed this app to read with EPERM, not EACCES.
      message:
        platform === 'darwin' && code === 'EPERM'
          ? 'macOS does not allow StitchMux to read this folder; allow it under System Settings › Privacy & Security'
          : 'Directory is not accessible',
    });
  return refusals.errors.UNAVAILABLE({ message: 'Directory listing is unavailable' });
}
