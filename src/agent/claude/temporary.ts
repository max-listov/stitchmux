import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { type ProcessSnapshot, processSnapshotAsync } from '../../external/processes.ts';
import {
  observedSessionInventory,
  observedSessionPanePids,
} from '../../monitoring/tmux.ts';
import { descendantRows } from '../../session/descendants.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { UID } from '../../util/home.ts';
import { run } from '../../util/spawn.ts';
import { claudeProfile } from './profileRoot.ts';

interface TempFolder {
  path: string;
  kind: 'tasks' | 'scratchpad';
  id: string;
  sizeKiB: number | null;
  openBySessions: string[] | null;
}

export interface ClaudeTemporaryReport {
  folders: TempFolder[] | null;
  conversations:
    | { name: string; registeredId: string; conversationId: string | null }[]
    | null;
  problems: string[];
}

const SessionFile = z.object({
  pid: z.int().positive(),
  sessionId: z.uuid(),
  procStart: z.string(),
  tmux: z.string().nullish(),
});

/** A profile's live PID record names the conversation even after a fork. Its task directory
 * can still have the launch ID. Bind the record to this process birth and tmux session. */
export function activeConversationId(
  value: unknown,
  row: Pick<ProcessSnapshot, 'pid' | 'startTime'>,
  name: string,
): string | null {
  const record = SessionFile.safeParse(value).data;
  if (
    !record ||
    record.pid !== row.pid ||
    (record.tmux && !record.tmux.startsWith(`${name}:`))
  )
    return null;
  if (Date.parse(`${record.procStart} UTC`) !== Date.parse(row.startTime)) return null;
  return record.sessionId;
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function foldersAt(path: string) {
  return (await readdir(path, { withFileTypes: true })).filter((entry) =>
    entry.isDirectory(),
  );
}

/** Only visit the two known layouts, without traversing links or opening task contents. */
export async function temporaryFolders(base: string): Promise<TempFolder[]> {
  const folders: TempFolder[] = [];
  try {
    const stat = await lstat(base);
    if (!stat.isDirectory() || stat.uid !== UID)
      throw new Error('unexpected Claude temporary root');
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const root = await realpath(base);
  for (const { name } of await foldersAt(root)) {
    if (name !== 's' && !/^-[a-zA-Z0-9-]+$/.test(name)) continue;
    const kind = name === 's' ? 'scratchpad' : 'tasks';
    const parent = join(root, name);
    for (const { name: id } of await foldersAt(parent)) {
      if (kind === 'scratchpad' ? !/^\d+$/.test(id) : !z.uuid().safeParse(id).success)
        continue;
      const path = join(parent, id, kind);
      try {
        if (!(await lstat(path)).isDirectory()) continue;
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      folders.push({ path, id, kind, sizeKiB: null, openBySessions: null });
    }
  }
  for (let i = 0; i < folders.length; i += 100) {
    const batch = folders.slice(i, i + 100);
    const result = await run(['du', '-skx', ...batch.map((folder) => folder.path)], {
      timeoutMs: 5000,
    });
    if (result.code !== 0)
      throw new Error(
        result.timedOut ? 'du timed out' : 'du could not measure Claude folders',
      );
    const sizes = new Map<string, number>();
    for (const line of result.stdout.split('\n')) {
      const match = /^(\d+)\s+(\/.*)$/.exec(line);
      if (match?.[2] && Number.isSafeInteger(Number(match[1])))
        sizes.set(match[2], Number(match[1]));
    }
    for (const folder of batch) folder.sizeKiB = sizes.get(folder.path) ?? null;
  }
  return folders.sort(
    (a, b) => (b.sizeKiB ?? -1) - (a.sizeKiB ?? -1) || a.path.localeCompare(b.path),
  );
}

/** Only a positive descriptor match ties a task or scratchpad directory to a managed session.
 * An empty match is not evidence that any directory is safe to delete. */
export function attributeOpenFiles(
  folders: TempFolder[],
  names: ReadonlyMap<number, string>,
  output: string,
  complete: boolean,
): void {
  const readers = new Map(folders.map((folder) => [folder.path, new Set<string>()]));
  let name: string | undefined;
  for (const field of output.split('\0')) {
    const pid = /^\n?p(\d+)$/.exec(field);
    if (pid) name = names.get(Number(pid[1]));
    if (!name || !field.startsWith('n/')) continue;
    const path = field.slice(1);
    for (const [dir, owners] of readers) {
      if (path === dir || path.startsWith(`${dir}/`)) owners.add(name);
    }
  }
  for (const folder of folders) {
    const owners = readers.get(folder.path);
    folder.openBySessions =
      owners && (complete || owners.size > 0) ? [...owners].sort() : null;
  }
}

async function readConversations(
  m: MachineConfig,
  sessions: Session[],
  report: ClaudeTemporaryReport,
) {
  const live = await observedSessionInventory(m);
  const roots = observedSessionPanePids(m);
  const rows = await processSnapshotAsync();
  if (rows === null) throw new Error('process inventory unavailable');
  const processes = new Map<number, { name: string; startTime: string }>();
  const conversations = [];
  for (const session of sessions) {
    if (!live.has(session.name)) continue;
    const ids = new Set<string>();
    const profile = claudeProfile(session, m);
    for (const pid of roots.get(session.name) ?? []) {
      const root = rows.find((row) => row.pid === pid);
      if (!root) continue;
      for (const row of [root, ...descendantRows(rows, pid)]) {
        processes.set(row.pid, { name: session.name, startTime: row.startTime });
        const path = join(profile.userDir, 'sessions', `${String(row.pid)}.json`);
        try {
          const stat = await lstat(path);
          if (!stat.isFile() || stat.size > 65536 || stat.uid !== UID) continue;
          const value: unknown = await Bun.file(path).json();
          const id = activeConversationId(value, row, session.name);
          if (id) ids.add(id);
        } catch (error) {
          if (!missing(error))
            report.problems.push(`unreadable Claude process record for ${session.name}`);
        }
      }
    }
    conversations.push({
      name: session.name,
      registeredId: session.uuid,
      conversationId: ids.size === 1 ? ([...ids][0] ?? null) : null,
    });
  }
  report.conversations = conversations;
  return processes;
}

async function observeOpenFiles(
  report: ClaudeTemporaryReport,
  processes: Map<number, { name: string; startTime: string }>,
) {
  if (!report.folders?.length) return;
  if (!processes.size) return attributeOpenFiles(report.folders, new Map(), '', true);
  const result = await run(
    ['lsof', '-nP', '-F0pn', '-p', [...processes.keys()].join(',')],
    {
      timeoutMs: 5000,
    },
  );
  if (result.timedOut) throw new Error('lsof timed out');
  const rows = await processSnapshotAsync();
  if (!rows) throw new Error('cannot confirm process identities');
  const names = new Map<number, string>();
  for (const row of rows) {
    const owner = processes.get(row.pid);
    if (owner?.startTime === row.startTime) names.set(row.pid, owner.name);
  }
  // A short-lived child may disappear between ps and lsof. Keep positive evidence from the
  // surviving processes, but never turn an unexplained partial read into "no open files".
  const seen = new Set(
    [...result.stdout.matchAll(/(?:^|\n)p(\d+)\0/g)].map((m) => Number(m[1])),
  );
  const complete =
    (result.code === 0 ||
      (result.code === 1 && !result.stderr && names.size < processes.size)) &&
    [...names.keys()].every((pid) => seen.has(pid));
  if (!complete)
    report.problems.push(`incomplete open-file inventory (lsof exit ${result.code})`);
  attributeOpenFiles(report.folders, names, result.stdout, complete);
}

export async function claudeTemporaryReport(
  m: MachineConfig,
  sessions: Session[],
): Promise<ClaudeTemporaryReport> {
  const report: ClaudeTemporaryReport = {
    folders: null,
    conversations: null,
    problems: [],
  };
  try {
    report.folders = await temporaryFolders(`/tmp/claude-${UID}`);
    if (report.folders.some((folder) => folder.sizeKiB === null))
      report.problems.push('incomplete Claude folder sizes');
  } catch (error) {
    report.problems.push(`Claude temporary folders unavailable: ${String(error)}`);
  }
  try {
    await observeOpenFiles(report, await readConversations(m, sessions, report));
  } catch (error) {
    report.problems.push(`Claude process evidence unavailable: ${String(error)}`);
  }
  return report;
}
