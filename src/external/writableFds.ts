import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { processEnv } from '../env.ts';
import { errnoCode } from '../util/errno.ts';
import { run } from '../util/spawn.ts';

/** True only for missing-path filesystem errors (`ENOENT` / `ENOTDIR`), never `EACCES`/`EPERM`. */
export const isMissingFsError = (error: unknown): boolean => {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** Resolve an existing path via `realpathSync`, distinguishing missing (`path: null`) from `EACCES`/error (`ok: false`). */
function resolveExistingPath(
  path: string,
): { ok: true; path: string | null } | { ok: false } {
  try {
    return { ok: true, path: realpathSync(path) };
  } catch (error) {
    return isMissingFsError(error) ? { ok: true, path: null } : { ok: false };
  }
}

/** Resolve `realpathSync` when accessible, otherwise fall back to `path.resolve`. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const trimTrailingSlash = (p: string) =>
  p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;

/**
 * Compile a matcher for exact `<dir>/<sub>/<id><ext>` paths across multiple roots.
 * Matches canonicalized `<sub>`, canonicalized `<dir>`, and raw `<dir>` (for synthetic paths).
 */
export function compileSubdirFileMatcher<K>(
  roots: readonly { key: K; dir: string }[],
  locations: readonly (readonly [string, string])[],
  idRe: RegExp,
): (filePath: string) => { key: K; id: string } | null {
  const rules: Array<{ key: K; prefix: string; ext: string }> = [];
  for (const { key, dir } of roots) {
    const rawBase = trimTrailingSlash(dir);
    const realBaseRes = resolveExistingPath(dir);
    const realBase =
      realBaseRes.ok && realBaseRes.path ? trimTrailingSlash(realBaseRes.path) : null;
    for (const [sub, ext] of locations) {
      const subRes = resolveExistingPath(join(dir, sub));
      const dirs = [
        subRes.ok ? subRes.path : null,
        realBase ? `${realBase}/${sub}` : null,
        `${rawBase}/${sub}`,
      ];
      for (const candidate of new Set(dirs.filter((d): d is string => Boolean(d))))
        rules.push({ key, prefix: `${trimTrailingSlash(candidate)}/`, ext });
    }
  }
  return (filePath: string) => {
    for (const { key, prefix, ext } of rules) {
      if (!filePath.startsWith(prefix) || !filePath.endsWith(ext)) continue;
      const id = filePath.slice(prefix.length, -ext.length).toLowerCase();
      if (!id.includes('/') && idRe.test(id)) return { key, id };
    }
    return null;
  };
}

/**
 * Collect canonicalized existing subdirectories containing at least one file matching `ext`.
 * Ignores only `ENOENT`/`ENOTDIR`; treats `EACCES`/`EPERM`/other errors as `ok: false`.
 */
export function collectMatchingDirs(
  roots: readonly string[],
  locations: readonly (readonly [string, string])[],
): { ok: boolean; dirs: string[] } {
  const seen = new Set<string>();
  for (const root of roots) {
    for (const [sub, ext] of locations) {
      const res = resolveExistingPath(join(root, sub));
      if (!res.ok) return { ok: false, dirs: [] };
      if (!res.path || seen.has(res.path)) continue;
      try {
        if (
          statSync(res.path).isDirectory() &&
          readdirSync(res.path).some((f) => f.endsWith(ext))
        )
          seen.add(res.path);
      } catch (error) {
        if (!isMissingFsError(error)) return { ok: false, dirs: [] };
      }
    }
  }
  return { ok: true, dirs: [...seen] };
}

/**
 * Collect canonicalized existing exact `<root>/<sub>/<id><ext>` file paths.
 * Ignores only `ENOENT`/`ENOTDIR`; treats `EACCES`/`EPERM`/other errors as `ok: false`.
 */
export function collectExactFiles(
  root: string,
  ids: readonly string[],
  locations: readonly (readonly [string, string])[],
): { ok: boolean; paths: string[] } {
  const seen = new Set<string>();
  for (const id of ids) {
    for (const [sub, ext] of locations) {
      const res = resolveExistingPath(join(root, sub, `${id}${ext}`));
      if (!res.ok) return { ok: false, paths: [] };
      if (res.path) seen.add(res.path);
    }
  }
  return { ok: true, paths: [...seen] };
}

export interface LsofFdEntry {
  pid: number;
  command: string | null;
  fd: string;
  access: string;
  name: string;
}

export interface ProcWritableFdMatch<T> {
  pid: number;
  match: T;
}

export interface WritableFdProbeInput<T> {
  mode:
    | { kind: 'dirs'; dirs: string[] }
    | { kind: 'exact'; paths: string[] }
    | { kind: 'pids'; pids: number[] };
  matchPath: (targetPath: string) => T | null;
  isSensitivePid: (pid: number, liveCommand?: string) => boolean;
  platform?: NodeJS.Platform | undefined;
  procRoot?: string | undefined;
  uid?: number | undefined;
  lsofExecutable?: string | null | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export type WritableFdHit<T> = { pid: number; command: string | null; match: T };

const LSOF_ERROR_RE =
  /usage:|status error|cannot|can't|permission denied|illegal option|invalid option/i;

const NUMERIC_PROC_RE = /^\d+$/;

/**
 * How many paths one `lsof` invocation may carry.
 *
 * Measured on 2026-08-31: `lsof` costs about 700 ms before it looks at any path, because it walks
 * every process's descriptors first, and only a few milliseconds per additional path. That shape
 * makes the invocation count, not the path count, the thing worth minimising — a fixed batch of 100
 * pays the whole system scan once per hundred paths. The bound here is therefore the argument list,
 * not a round number: fewer, larger calls, still short of what the kernel will accept.
 */
export const MAX_LSOF_ARG_BYTES = 128 * 1024;

export function lsofBin(): string | null {
  // The PATH the process has now, not the one it started with.
  const detected = Bun.which('lsof', { PATH: processEnv.PATH ?? '' });
  if (detected) return detected;
  if (existsSync('/usr/sbin/lsof')) return '/usr/sbin/lsof';
  if (existsSync('/usr/bin/lsof')) return '/usr/bin/lsof';
  return null;
}

export function lsofPathChunks(
  paths: readonly string[],
  maxBytes = MAX_LSOF_ARG_BYTES,
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    // +1 for the separator the kernel counts with each argument.
    const size = Buffer.byteLength(path) + 1;
    if (current.length > 0 && bytes + size > maxBytes) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(path);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function readProcAccessContext(
  procRoot: string,
  pidStr: string,
): { gone: boolean; command?: string } {
  try {
    const stat = readFileSync(join(procRoot, pidStr, 'stat'), 'utf8');
    const close = stat.lastIndexOf(')');
    const state = close >= 0 ? stat.slice(close + 1).trimStart()[0] : undefined;
    if (state === 'Z' || state === 'X' || state === 'x') return { gone: true };
  } catch (error) {
    const code = errnoCode(error);
    if ((code === 'ENOENT' || code === 'ESRCH') && !existsSync(join(procRoot, pidStr)))
      return { gone: true };
  }
  try {
    const raw = readFileSync(join(procRoot, pidStr, 'cmdline'), 'utf8')
      .replaceAll('\0', ' ')
      .trim();
    return raw ? { gone: false, command: raw } : { gone: false };
  } catch (error) {
    const code = errnoCode(error);
    if ((code === 'ENOENT' || code === 'ESRCH') && !existsSync(join(procRoot, pidStr)))
      return { gone: true };
    return { gone: false };
  }
}

/**
 * A process on its way from one program into another has no command line, and one that a sandbox starts
 * cannot be read until it is there: a moment later it says who it is.
 */
const BETWEEN_PROGRAMS_TRIES = 20;
const BETWEEN_PROGRAMS_PAUSE_MS = 5;

/**
 * Scan Linux `/proc/<pid>/fd` + `/proc/<pid>/fdinfo/<fd>` for numeric writable FDs (`(flags & 0o3) !== 0`).
 * Skips `EACCES`/`EPERM` on foreign UIDs and exited/zombie (`Z`/`X`) processes; consults live
 * `/proc/<pid>/cmdline` before failing closed on same-UID `isSensitivePid` `EACCES`, or returns
 * `null` when `procRoot` is unreadable so callers can fall back to `lsof`.
 */
export function scanLinuxProcWritableFds<T>(
  matchPath: (targetPath: string) => T | null,
  isSensitivePid: (pid: number, liveCommand?: string) => boolean,
  opts: {
    procRoot?: string;
    uid?: number | undefined;
    pids?: readonly number[];
    exactPaths?: ReadonlySet<string>;
    /** What passes between two looks at a process that is between two programs. */
    pause?: () => void;
  } = {},
): { ok: boolean; matches: ProcWritableFdMatch<T>[] } | null {
  const procRoot = opts.procRoot ?? '/proc';
  const myUid = opts.uid ?? process.getuid?.();
  const pause = opts.pause ?? (() => Bun.sleepSync(BETWEEN_PROGRAMS_PAUSE_MS));
  let pidList: string[];
  try {
    pidList = opts.pids
      ? opts.pids.map(String)
      : readdirSync(procRoot).filter((e) => NUMERIC_PROC_RE.test(e));
  } catch {
    return null;
  }

  /** Whether a process that may not be read could be a writer: `starting` while it cannot say. */
  const unreadable = (pidStr: string): 'skip' | 'refused' | 'starting' => {
    const live = readProcAccessContext(procRoot, pidStr);
    if (live.gone || !isSensitivePid(Number(pidStr), live.command)) return 'skip';
    return live.command === undefined ? 'starting' : 'refused';
  };
  const readProcess = (
    pidStr: string,
  ): ProcWritableFdMatch<T>[] | 'skip' | 'refused' | 'starting' => {
    const pid = Number(pidStr);
    if (!Number.isInteger(pid) || pid <= 0) return 'skip';
    const matches: ProcWritableFdMatch<T>[] = [];
    let procUid: number;
    let fdNames: string[];
    try {
      procUid = statSync(join(procRoot, pidStr)).uid;
    } catch {
      return 'skip';
    }
    try {
      fdNames = readdirSync(join(procRoot, pidStr, 'fd'));
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT' || code === 'ESRCH') return 'skip';
      if (
        (code === 'EACCES' || code === 'EPERM') &&
        myUid !== undefined &&
        procUid !== myUid
      )
        return 'skip';
      return unreadable(pidStr);
    }
    for (const fdStr of fdNames) {
      if (!NUMERIC_PROC_RE.test(fdStr)) continue;
      let target: string;
      try {
        target = readlinkSync(join(procRoot, pidStr, 'fd', fdStr));
      } catch (error) {
        const code = errnoCode(error);
        if (
          (code === 'EACCES' || code === 'EPERM') &&
          (myUid === undefined || procUid === myUid)
        ) {
          const state = unreadable(pidStr);
          if (state !== 'skip') return state;
        }
        continue;
      }
      const cleaned = target.endsWith(' (deleted)') ? target.slice(0, -10) : target;
      if (opts.exactPaths && !opts.exactPaths.has(cleaned)) continue;
      const match = matchPath(cleaned);
      if (match === null) continue;
      try {
        const flagMatch = readFileSync(
          join(procRoot, pidStr, 'fdinfo', fdStr),
          'utf8',
        ).match(/^flags:\s*([0-7]+)/m);
        if (!flagMatch?.[1]) {
          if (!existsSync(join(procRoot, pidStr, 'fd', fdStr))) continue;
          return 'refused';
        }
        if ((Number.parseInt(flagMatch[1], 8) & 0o3) === 0) continue;
      } catch (error) {
        const code = errnoCode(error);
        if (code === 'ENOENT' || code === 'ESRCH') continue;
        if (
          (code === 'EACCES' || code === 'EPERM') &&
          readProcAccessContext(procRoot, pidStr).gone
        )
          continue;
        return 'refused';
      }
      matches.push({ pid, match });
    }
    return matches;
  };

  const matches: ProcWritableFdMatch<T>[] = [];
  for (const pidStr of pidList) {
    let read = readProcess(pidStr);
    for (let look = 1; read === 'starting' && look < BETWEEN_PROGRAMS_TRIES; look++) {
      pause();
      read = readProcess(pidStr);
    }
    if (read === 'skip') continue;
    if (typeof read === 'string') return { ok: false, matches: [] };
    matches.push(...read);
  }
  return { ok: true, matches };
}

/** Parse `lsof -Fpcnfa` records independently of `f`/`a`/`n` field ordering. */
export function parseLsofFdEntries(output: string): LsofFdEntry[] {
  const entries: LsofFdEntry[] = [];
  let pid: number | null = null;
  let command: string | null = null;
  let fd: string | null = null;
  let access: string | null = null;
  let name: string | null = null;
  const flush = () => {
    if (pid !== null && fd !== null && name !== null) {
      entries.push({ pid, command, fd, access: access ?? '', name });
    }
    fd = access = name = null;
  };
  for (const line of output.split('\n')) {
    if (!line) continue;
    const val = line.slice(1);
    if (line[0] === 'p') {
      flush();
      const n = Number(val);
      pid = Number.isInteger(n) && n > 0 ? n : null;
      command = null;
    } else if (line[0] === 'c') command = val || null;
    else if (line[0] === 'f') {
      flush();
      fd = val;
    } else if (line[0] === 'a') access = val;
    else if (line[0] === 'n') name = val;
  }
  flush();
  return entries;
}

function prepareWritableFdProbe<T>(
  input: WritableFdProbeInput<T>,
):
  | { resolved: { ok: boolean; hits: WritableFdHit<T>[] } }
  | { lsof: string; batches: string[][] } {
  const { mode } = input;
  if (
    (mode.kind === 'dirs' && mode.dirs.length === 0) ||
    (mode.kind === 'exact' && mode.paths.length === 0) ||
    (mode.kind === 'pids' && mode.pids.length === 0)
  ) {
    return { resolved: { ok: true, hits: [] } };
  }
  if ((input.platform ?? process.platform) === 'linux') {
    const procRes = scanLinuxProcWritableFds(input.matchPath, input.isSensitivePid, {
      ...(input.procRoot ? { procRoot: input.procRoot } : {}),
      uid: input.uid,
      ...(mode.kind === 'pids' ? { pids: mode.pids } : {}),
      ...(mode.kind === 'exact' ? { exactPaths: new Set(mode.paths) } : {}),
    });
    if (procRes !== null) {
      return {
        resolved: {
          ok: procRes.ok,
          hits: procRes.matches.map((m) => ({
            pid: m.pid,
            command: null,
            match: m.match,
          })),
        },
      };
    }
  }
  const lsof = input.lsofExecutable !== undefined ? input.lsofExecutable : lsofBin();
  if (!lsof) return { resolved: { ok: false, hits: [] } };
  const batches =
    mode.kind === 'dirs'
      ? [mode.dirs.flatMap((d) => ['+d', d])]
      : mode.kind === 'pids'
        ? [['-p', mode.pids.join(',')]]
        : lsofPathChunks(mode.paths).map((c) => ['--', ...c]);
  return { lsof, batches };
}

function filterLsofWritable<T>(
  output: string,
  matchPath: (targetPath: string) => T | null,
): WritableFdHit<T>[] {
  const out: WritableFdHit<T>[] = [];
  for (const e of parseLsofFdEntries(output)) {
    if (!NUMERIC_PROC_RE.test(e.fd) || (e.access !== 'w' && e.access !== 'u')) continue;
    const match = matchPath(e.name);
    if (match !== null) out.push({ pid: e.pid, command: e.command, match });
  }
  return out;
}

/** Synchronously probe numeric writable FDs across Linux `/proc` or `lsof` (without `-w` so permission errors fail closed). */
export function probeWritableFdsSync<T>(input: WritableFdProbeInput<T>): {
  ok: boolean;
  hits: WritableFdHit<T>[];
} {
  const prep = prepareWritableFdProbe(input);
  if ('resolved' in prep) return prep.resolved;
  const hits: WritableFdHit<T>[] = [];
  for (const args of prep.batches) {
    try {
      const res = Bun.spawnSync([prep.lsof, '-nP', '-Fpcnfa', ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: input.timeoutMs ?? 10_000,
      });
      if (
        (res.exitCode !== 0 && res.exitCode !== 1) ||
        LSOF_ERROR_RE.test(res.stderr.toString())
      ) {
        return { ok: false, hits: [] };
      }
      hits.push(...filterLsofWritable(res.stdout.toString(), input.matchPath));
    } catch {
      return { ok: false, hits: [] };
    }
  }
  return { ok: true, hits };
}

/** Asynchronously probe numeric writable FDs across Linux `/proc` or `lsof` (without `-w` so permission errors fail closed). */
export async function probeWritableFdsAsync<T>(
  input: WritableFdProbeInput<T>,
): Promise<{ ok: boolean; hits: WritableFdHit<T>[] }> {
  input.signal?.throwIfAborted();
  const prep = prepareWritableFdProbe(input);
  if ('resolved' in prep) return prep.resolved;
  const hits: WritableFdHit<T>[] = [];
  for (const args of prep.batches) {
    input.signal?.throwIfAborted();
    try {
      const res = await run([prep.lsof, '-nP', '-Fpcnfa', ...args], {
        timeoutMs: input.timeoutMs ?? 10_000,
        signal: input.signal,
      });
      if (
        res.timedOut ||
        (res.code !== 0 && res.code !== 1) ||
        LSOF_ERROR_RE.test(res.stderr)
      ) {
        return { ok: false, hits: [] };
      }
      hits.push(...filterLsofWritable(res.stdout, input.matchPath));
    } catch (error) {
      if (input.signal?.aborted) throw error;
      return { ok: false, hits: [] };
    }
  }
  return { ok: true, hits };
}
