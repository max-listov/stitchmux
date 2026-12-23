import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ReportedTurn } from '../../chat/turnState.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { MtimeCache } from '../../util/mtimeCache.ts';
import { claudeProfile } from './profileRoot.ts';

/*
 * What a Claude process in a terminal says of itself. Each keeps `sessions/<pid>.json` in its profile
 * and rewrites it within a tenth of a second of a turn's start, end, interruption or question. The
 * format is undocumented, so a shape or a word not known here says nothing, and the pane, the hooks and
 * the conversation are read as they are for a runtime without such a file.
 */

const ProcessFile = z.object({
  pid: z.int().positive(),
  startedAt: z.number(),
  tmux: z.string(),
  status: z.enum(['busy', 'idle', 'shell', 'waiting']),
  statusUpdatedAt: z.number(),
  /** When the last prompt was taken, which is a moment before `status` follows. */
  promptedAt: z.number().optional(),
  waitingFor: z.string().optional(),
});
type ProcessFile = z.infer<typeof ProcessFile>;

const files = new MtimeCache<ProcessFile | null>();
/** Where the file of a session was last found, so that a pass asks for one file and not for them all. */
const known = new Map<string, string>();
/** How long a session without a file is left alone before the directory is listed again. */
const LOOK_AGAIN_MS = 5_000;
const lookedAt = new Map<string, number>();

function read(path: string, name: string): ProcessFile | null {
  const file = files.get(path, () => {
    try {
      return ProcessFile.safeParse(JSON.parse(readFileSync(path, 'utf8'))).data ?? null;
    } catch {
      return null;
    }
  });
  return file?.tmux.startsWith(`${name}:`) && alive(file.pid) ? file : null;
}

/** A killed process leaves its file. One that belongs to another user is not this session's either. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function find(directory: string, name: string, nowMs: number): ProcessFile | null {
  const key = `${directory}\0${name}`;
  const last = known.get(key);
  const file = last === undefined ? null : read(last, name);
  if (file !== null) return file;
  known.delete(key);
  if (nowMs - (lookedAt.get(key) ?? 0) < LOOK_AGAIN_MS) return null;
  lookedAt.set(key, nowMs);
  let names: string[];
  try {
    names = readdirSync(directory).filter((entry) => entry.endsWith('.json'));
  } catch {
    return null;
  }
  let found: { path: string; file: ProcessFile } | null = null;
  for (const entry of names) {
    const path = join(directory, entry);
    const one = read(path, name);
    // Two live ones under one name: a program started from inside the other. The first is the session.
    if (one !== null && (found === null || one.startedAt < found.file.startedAt))
      found = { path, file: one };
  }
  if (found === null) return null;
  lookedAt.delete(key);
  known.set(key, found.path);
  return found.file;
}

export function reportedTurn(
  session: Session,
  m: MachineConfig,
  nowMs = Date.now(),
): ReportedTurn | null {
  const file = find(
    join(claudeProfile(session, m).userDir, 'sessions'),
    session.name,
    nowMs,
  );
  if (file === null) return null;
  // A prompt was taken and the word for it is not written yet, or a hook refused the prompt.
  if (file.status !== 'busy' && (file.promptedAt ?? 0) > file.statusUpdatedAt)
    return null;
  return {
    state:
      file.status === 'busy' ? 'working' : file.status === 'waiting' ? 'waiting' : 'idle',
    sinceMs: file.statusUpdatedAt,
    // A dialog a person opened to look at something asks nothing of anybody.
    question:
      file.status === 'waiting' && file.waitingFor !== 'dialog open'
        ? (file.waitingFor ?? 'input needed')
        : null,
  };
}
