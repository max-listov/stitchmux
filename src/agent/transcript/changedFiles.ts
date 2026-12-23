import { z } from 'zod';
import { rec, str } from './normalize.ts';

// The files one tool call changed, as the runtime itself recorded them. Claude Code writes the
// diff of every edit beside its result, and since it also compares the working tree around a shell
// command, a call that edited through `python` or `perl` names its files too. Codex writes a
// `FileChange` item. Nothing here is guessed from a command's words: a runtime that recorded no
// diff leaves the call without `changes`.

export const ChangedFileSchema = z.object({
  path: z.string(),
  change: z.enum(['created', 'edited', 'deleted']),
  /** Lines added and removed; null when the runtime named the file and kept no diff of it. */
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
});
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

type Change = ChangedFile['change'];

function count(lines: readonly unknown[]): Pick<ChangedFile, 'added' | 'removed'> {
  let [added, removed] = [0, 0];
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const hunkLines = (hunks: unknown): unknown[] =>
  list(hunks).flatMap((hunk) => list(rec(hunk)?.lines));
const lineCount = (text: string): number =>
  text === '' ? 0 : text.replace(/\n$/, '').split('\n').length;

/** From the `toolUseResult` Claude Code stores beside a tool result. */
export function claudeChanges(raw: unknown): ChangedFile[] {
  const result = rec(raw);
  if (!result) return [];
  const diff = rec(result.bashEditDiff);
  if (diff) return shellChanges(diff);
  const path = str(result.filePath);
  if (!path || !Array.isArray(result.structuredPatch)) return [];
  // A new file has no patch: everything in it was added.
  if (result.type === 'create')
    return [
      {
        path,
        change: 'created',
        added: lineCount(str(result.content) ?? ''),
        removed: 0,
      },
    ];
  return [{ path, change: 'edited', ...count(hunkLines(result.structuredPatch)) }];
}

/** Only the first files of a large change carry their hunks; the rest are named in the lists. */
function shellChanges(diff: Record<string, unknown>): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const item of list(diff.files)) {
    const file = rec(item);
    const path = str(file?.filePath);
    if (!file || !path) continue;
    const change: Change = file.created ? 'created' : file.deleted ? 'deleted' : 'edited';
    files.set(path, { path, change, ...count(hunkLines(file.hunks)) });
  }
  const named: Array<[unknown, Change]> = [
    [diff.createdFiles, 'created'],
    [diff.deletedFiles, 'deleted'],
    [diff.changedFiles, 'edited'],
  ];
  for (const [paths, change] of named)
    for (const path of list(paths))
      if (typeof path === 'string' && !files.has(path))
        files.set(path, { path, change, added: null, removed: null });
  return [...files.values()];
}

const CODEX_CHANGE: Record<string, Change> = {
  add: 'created',
  update: 'edited',
  delete: 'deleted',
};

/** From a completed `FileChange` item of a Codex rollout. */
export function codexChanges(raw: unknown): ChangedFile[] {
  const item = rec(raw);
  const applied = item?.type === 'FileChange' && item.status === 'completed';
  const changes = applied ? rec(item.changes) : null;
  if (!changes) return [];
  return Object.entries(changes).flatMap(([path, value]) => {
    const file = rec(value);
    const change = CODEX_CHANGE[str(file?.type) ?? ''];
    if (!file || !change) return [];
    const patch = str(file.unified_diff);
    const content = str(file.content);
    const lines =
      patch !== null
        ? count(patch.slice(Math.max(0, patch.search(/^@@/m))).split('\n'))
        : content === null
          ? { added: null, removed: null }
          : change === 'deleted'
            ? { added: 0, removed: lineCount(content) }
            : { added: lineCount(content), removed: 0 };
    return [{ path: str(file.move_path) ?? path, change, ...lines }];
  });
}

/** Several changes of one call as one list: a file changed twice is one file. */
export function mergeChanges(
  before: readonly ChangedFile[],
  next: readonly ChangedFile[],
) {
  const files = new Map(before.map((file) => [file.path, file]));
  for (const file of next) {
    const known = files.get(file.path);
    files.set(
      file.path,
      known
        ? {
            path: file.path,
            change:
              known.change === 'created' && file.change === 'edited'
                ? 'created'
                : file.change,
            added: sum(known.added, file.added),
            removed: sum(known.removed, file.removed),
          }
        : file,
    );
  }
  return [...files.values()];
}

const sum = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : a + b;
