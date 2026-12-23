import { basename, isAbsolute, join } from 'node:path';
import {
  listAntigravityDescendantIds,
  resolveAntigravityRootIds,
} from '../agent/antigravity/conversationLookup.ts';
import { ANTIGRAVITY_UUID_RE } from '../agent/antigravity/subagentDb.ts';
import { processEnv } from '../env.ts';
import type { MachineConfig, WriterRuntime } from '../types.ts';
import { HOME } from '../util/home.ts';
import { isRecord } from '../util/record.ts';
import {
  type ProcessSnapshot,
  processAncestors,
  processSnapshot,
  processSnapshotAsync,
} from './processes.ts';
import {
  canonicalPath,
  collectExactFiles,
  collectMatchingDirs,
  compileSubdirFileMatcher,
  probeWritableFdsAsync,
  probeWritableFdsSync,
  type WritableFdProbeInput,
} from './writableFds.ts';

export type AntigravityProfileContext = { profile: string; dataDir: string };
export type AntigravityWriterHolder = {
  pid: number;
  command: string | null;
  startTime: string | null;
  processGroup: number | null;
};
export type AntigravityWriterInspection = {
  evidence: 'observed' | 'none-observed' | 'unknown';
  runtime: WriterRuntime | null;
  holders: AntigravityWriterHolder[];
};
export type AntigravityWriterProbeOptions = Pick<
  WritableFdProbeInput<unknown>,
  'signal' | 'timeoutMs' | 'platform' | 'procRoot' | 'uid' | 'lsofExecutable'
> & {
  selfPid?: number | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  home?: string | undefined;
  rows?: ProcessSnapshot[] | null | undefined;
};

type MatchedPath = { profile: string; threadId: string };
type FdClaim = { pid: number; command: string | null; profile: string; threadId: string };
type FdProbe = { ok: boolean; claims: FdClaim[] };
type SingleTarget = { profile: string; dataDir: string; threadId: string };
type HostBin = Pick<MachineConfig, 'antigravityBin'>;
type ProbeMode = WritableFdProbeInput<MatchedPath>['mode'];

const CONV_RE =
  /(?:^|\s)--conversation(?:=|\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/gi;
const APP_DIR_RE = /(?:^|\s)--app[_-]data[_-]dir(?:=|\s+)(?!--)((?:(?!\s+--).)+)/i;
const GEMINI_DIR_RE = /(?:^|\s)--gemini[_-]dir(?:=|\s+)(?!--)((?:(?!\s+--).)+)/i;
const MANAGED_RE = /(?:^|\s)_(?:run|bootstrap)(?:\s|$)/;
const PTY_RE = /pty-?host|--type=ptyhost/i;
const ACP_RE = /(?:^|\s)(?:acp|--stdio|app-server)(?:\s|$)/;
const INTERP = new Set(['sh', 'bash', 'zsh', 'bun', 'node', 'env']);
const BREW_AGY_RE = /(?:^|\/)antigravity-cli\/[^/\s]+\/antigravity$/;
const EDITORS = [
  'visual studio code.app/',
  'cursor.app/',
  'windsurf.app/',
  'extensionhost',
];
const LOCS: readonly (readonly [string, string])[] = [
  ['presence', '.lock'],
  ['conversations', '.db'],
];
const EMPTY_PROBE: FdProbe = { ok: true, claims: [] };
const FAILED_PROBE: FdProbe = { ok: false, claims: [] };
const UNKNOWN: AntigravityWriterInspection = {
  evidence: 'unknown',
  runtime: null,
  holders: [],
};

const canonProfiles = (ps: readonly AntigravityProfileContext[]) =>
  ps.map((p) => ({ profile: p.profile, dataDir: canonicalPath(p.dataDir) }));
const collectBulk = (ps: readonly AntigravityProfileContext[]) =>
  collectMatchingDirs(
    ps.map((p) => p.dataDir),
    LOCS,
  );
export const profileThreadKey = (profile: string, id: string) =>
  `${profile}\0${id.toLowerCase()}`;

function compileWriterPathMatcher(profiles: readonly AntigravityProfileContext[]) {
  const roots = profiles.map((p) => ({ key: p.profile, dir: p.dataDir }));
  const match = compileSubdirFileMatcher(roots, LOCS, ANTIGRAVITY_UUID_RE);
  return (filePath: string): MatchedPath | null => {
    const hit = match(filePath);
    return hit ? { profile: hit.key, threadId: hit.id } : null;
  };
}

/** Match only exact `<dataDir>/presence/<uuid>.lock` or `<dataDir>/conversations/<uuid>.db`. */
export const matchAntigravityWriterPath = (
  filePath: string,
  profiles: readonly AntigravityProfileContext[],
): MatchedPath | null => compileWriterPathMatcher(profiles)(filePath);

const toFd = (
  res: ReturnType<typeof probeWritableFdsSync<MatchedPath>>,
  rows: readonly ProcessSnapshot[] | null,
): FdProbe => ({
  ok: res.ok,
  claims: res.hits.map((h) => ({
    pid: h.pid,
    command: h.command ?? rows?.find((r) => r.pid === h.pid)?.command ?? null,
    ...h.match,
  })),
});

const makeSpec = (
  profiles: readonly AntigravityProfileContext[],
  rows: readonly ProcessSnapshot[] | null,
  bin: string | undefined,
  mode: ProbeMode,
  opts: AntigravityWriterProbeOptions,
): WritableFdProbeInput<MatchedPath> => ({
  mode,
  matchPath: compileWriterPathMatcher(profiles),
  isSensitivePid: (pid, liveCmd) => {
    const cmd = rows?.find((i) => i.pid === pid)?.command ?? liveCmd;
    return (
      cmd === undefined || /agy|antigravity/i.test(cmd) || (!!bin && cmd.includes(bin))
    );
  },
  ...opts,
});

function matchProfileByDir(
  profiles: readonly AntigravityProfileContext[],
  appDir: string | undefined,
  gemDir: string | undefined,
  home: string,
): AntigravityProfileContext[] {
  const leaf = appDir ?? 'antigravity-cli';
  const target = canonicalPath(
    isAbsolute(leaf) ? leaf : join(gemDir ?? join(home, '.gemini'), leaf),
  );
  return profiles.filter((p) => canonicalPath(p.dataDir) === target);
}

/** Extract `--conversation` argv claims, disambiguated via `--app_data_dir` / `--gemini_dir`. */
export function extractArgvAntigravityClaims(
  command: string,
  profiles: readonly AntigravityProfileContext[],
  home = HOME,
): MatchedPath[] {
  const ids = new Set<string>();
  for (const m of command.matchAll(CONV_RE)) {
    const id = m[1]?.toLowerCase() ?? '';
    if (ANTIGRAVITY_UUID_RE.test(id)) ids.add(id);
  }
  if (ids.size === 0) return [];
  const appDir = command.match(APP_DIR_RE)?.[1]?.trim() || undefined;
  const gemDir = command.match(GEMINI_DIR_RE)?.[1]?.trim() || undefined;
  const matched =
    appDir || gemDir
      ? matchProfileByDir(profiles, appDir, gemDir, home)
      : profiles.filter((p) => p.profile === 'default');
  return matched.flatMap((p) =>
    [...ids].map((threadId) => ({ profile: p.profile, threadId })),
  );
}

function collectSelfEnvKeys(
  env: NodeJS.ProcessEnv,
  profiles: readonly AntigravityProfileContext[],
  home = HOME,
) {
  const rawIds = new Set<string>();
  const addId = (v: unknown) => {
    const id = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (ANTIGRAVITY_UUID_RE.test(id)) rawIds.add(id);
  };
  addId(env.ANTIGRAVITY_CONVERSATION_ID);
  try {
    const p: unknown = JSON.parse(env.ANTIGRAVITY_SOURCE_METADATA ?? '');
    if (isRecord(p)) {
      addId(p.rootConversationId);
      addId(p.conversationId);
    }
  } catch {
    // a file caught half-written is read again on the next pass
  }
  const keys = new Set<string>();
  const unreadable = new Set<string>();
  if (rawIds.size === 0) return { keys, unreadable };
  const envDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  const exact = envDir ? matchProfileByDir(profiles, envDir, undefined, home) : [];
  const idList = [...rawIds];
  for (const ctx of exact.length > 0 ? exact : profiles) {
    const resolved = resolveAntigravityRootIds(ctx.dataDir, idList);
    if (resolved.status === 'unreadable') unreadable.add(ctx.profile);
    for (const id of idList) {
      keys.add(profileThreadKey(ctx.profile, id));
      const root = resolved.roots.get(id);
      if (root) keys.add(profileThreadKey(ctx.profile, root));
    }
  }
  return { keys, unreadable };
}

/** Collect self conversation & root keys from `ANTIGRAVITY_CONVERSATION_ID` and `ANTIGRAVITY_SOURCE_METADATA`. */
export const selfEnvConversationKeys = (
  env: NodeJS.ProcessEnv,
  profiles: readonly AntigravityProfileContext[],
  home = HOME,
): Set<string> => collectSelfEnvKeys(env, profiles, home).keys;

const sameExe = (a: string, b: string) =>
  a === b || (isAbsolute(a) && isAbsolute(b) && canonicalPath(a) === canonicalPath(b));
const isAntigravityAcpCommand = (cmd: string): boolean => ACP_RE.test(cmd.trim());

/** True only for a standalone `agy` CLI process (never `agy acp` / `--stdio`). */
export function isDedicatedAntigravityCommand(
  command: string,
  bin: string | undefined,
): boolean {
  const trimmed = command.trim();
  if (!trimmed || isAntigravityAcpCommand(trimmed)) return false;
  if (bin && (trimmed === bin || trimmed.startsWith(`${bin} `))) return true;
  const [first, arg1, arg2] = trimmed.split(/\s+/);
  if (!first) return false;
  const base = basename(first);
  if (first === 'agy' || base === 'agy' || BREW_AGY_RE.test(first)) return true;
  if (!bin) return false;
  if (sameExe(first, bin)) return true;
  const script = base === 'env' ? arg2 : arg1;
  return INTERP.has(base) && Boolean(script && sameExe(script, bin));
}

function truncateChain(ancestors: readonly ProcessSnapshot[]): ProcessSnapshot[] {
  const isBoundary = (c: string) =>
    basename(c.trim().split(/\s+/, 1)[0] ?? '') === 'tmux' || PTY_RE.test(c);
  const idx = ancestors.findIndex((item, i) => i > 0 && isBoundary(item.command));
  return idx < 0 ? [...ancestors] : ancestors.slice(0, idx);
}

const rt = (
  kind: WriterRuntime['kind'],
  row: ProcessSnapshot | null | undefined,
  reason: string,
  pid: number | null = null,
): WriterRuntime => ({
  kind,
  pid: row?.pid ?? pid,
  startTime: row?.startTime.trim() ? row.startTime : null,
  processGroup: row && row.processGroup > 0 ? row.processGroup : null,
  reason,
});

export function antigravityWriterRuntime(input: {
  evidence: 'observed' | 'none-observed' | 'unknown';
  holders: readonly AntigravityWriterHolder[];
  rows: readonly ProcessSnapshot[] | null;
  holderRootCounts: ReadonlyMap<number, number> | null;
  selfPid: number;
  selfEnvMatched: boolean;
  fdProbeOk: boolean;
  antigravityBin: string | undefined;
}): WriterRuntime | null {
  const {
    evidence,
    holders,
    rows,
    holderRootCounts,
    selfPid,
    selfEnvMatched,
    fdProbeOk,
  } = input;
  const rowOf = (pid?: number) =>
    pid === undefined ? undefined : rows?.find((r) => r.pid === pid);
  if (selfEnvMatched)
    return rt('self', rowOf(holders[0]?.pid) ?? rowOf(selfPid), 'self env', selfPid);
  if (evidence !== 'observed') return null;
  if (rows === null)
    return rt('unknown', null, 'ancestry unavailable', holders[0]?.pid ?? null);
  const own = new Set(processAncestors(rows, selfPid).map((i) => i.pid));
  const selfH = holders.find((h) => own.has(h.pid));
  if (selfH) return rt('self', rowOf(selfH.pid), 'ancestor of stitchmux', selfH.pid);
  const chain = (pid: number) => truncateChain(processAncestors(rows, pid));
  if (
    holders.length > 0 &&
    holders.every((h) => chain(h.pid).some((i) => MANAGED_RE.test(i.command)))
  ) {
    return rt(
      'managed',
      rowOf(holders[0]?.pid),
      'stitchmux supervisor',
      holders[0]?.pid ?? null,
    );
  }
  if (holders.length !== 1) {
    return rt(
      holders.length > 1 ? 'shared' : 'unknown',
      null,
      'multiple or unresolved writers',
    );
  }
  const holder = holders[0];
  if (!holder) return null;
  const row = rowOf(holder.pid);
  if (!row) return rt('unknown', null, 'writer exited before snapshot', holder.pid);
  if (holderRootCounts === null || !fdProbeOk)
    return rt('unknown', row, 'exclusivity unverified');
  if ((holderRootCounts.get(row.pid) ?? 0) > 1)
    return rt('shared', row, 'shared across roots');
  const cmds = chain(row.pid).map((i) => i.command.toLowerCase());
  if (cmds.some((c) => c.includes('antigravity.app/contents/')))
    return rt('desktop', row, 'Antigravity app');
  if (cmds.some((c) => EDITORS.some((t) => c.includes(t))))
    return rt('vscode', row, 'editor host');
  if (isAntigravityAcpCommand(row.command))
    return rt('app-server', row, 'unmanaged ACP process');
  if (isDedicatedAntigravityCommand(row.command, input.antigravityBin))
    return rt('dedicated-cli', row, 'dedicated CLI');
  return rt('unknown', row, 'unrecognized writer ancestry');
}

function buildInspections(
  profiles: readonly AntigravityProfileContext[],
  targets: readonly MatchedPath[],
  fd: FdProbe,
  rootProbe: FdProbe,
  rows: readonly ProcessSnapshot[] | null,
  bin: string | undefined,
  opts: AntigravityWriterProbeOptions,
  initialUnreadable: readonly string[] = [],
): Map<string, AntigravityWriterInspection> {
  const home = opts.home ?? HOME;
  const fdProbeOk = fd.ok && rootProbe.ok;
  const rowByPid = new Map((rows ?? []).map((r) => [r.pid, r]));
  const argv: FdClaim[] = (rows ?? []).flatMap((r) =>
    extractArgvAntigravityClaims(r.command, profiles, home).map((c) => ({
      pid: r.pid,
      command: r.command,
      ...c,
    })),
  );
  const allClaims = [...fd.claims, ...argv];
  const rootSrc = rootProbe.ok ? [...fd.claims, ...rootProbe.claims, ...argv] : null;
  const unreadable = new Set<string>(initialUnreadable);
  const rootMaps = new Map<string, Map<string, string>>();
  const src = rootSrc ?? allClaims;
  for (const p of profiles) {
    const ids = [
      ...new Set(src.filter((c) => c.profile === p.profile).map((c) => c.threadId)),
    ];
    if (ids.length === 0) continue;
    const resolved = resolveAntigravityRootIds(p.dataDir, ids);
    if (resolved.status === 'unreadable') unreadable.add(p.profile);
    else rootMaps.set(p.profile, resolved.roots);
  }
  const rootOf = (prof: string, id: string) =>
    rootMaps.get(prof)?.get(id) ?? id.toLowerCase();
  const byKey = new Map<string, AntigravityWriterHolder[]>();
  const addH = (key: string, pid: number, cmd: string | null) => {
    const list = byKey.get(key) ?? [];
    if (list.some((h) => h.pid === pid)) return;
    const r = rowByPid.get(pid);
    list.push({
      pid,
      command: r?.command ?? cmd,
      startTime: r?.startTime.trim() ? r.startTime : null,
      processGroup: r && r.processGroup > 0 ? r.processGroup : null,
    });
    byKey.set(key, list);
  };
  for (const c of allClaims) {
    addH(profileThreadKey(c.profile, c.threadId), c.pid, c.command);
    const rootId = rootOf(c.profile, c.threadId);
    if (rootId !== c.threadId)
      addH(profileThreadKey(c.profile, rootId), c.pid, c.command);
  }
  const selfEnv = collectSelfEnvKeys(opts.env ?? processEnv, profiles, home);
  for (const p of selfEnv.unreadable) unreadable.add(p);
  const counts = rootSrc && unreadable.size === 0 ? new Map<number, Set<string>>() : null;
  if (counts && rootSrc)
    for (const c of rootSrc) {
      const k = profileThreadKey(c.profile, rootOf(c.profile, c.threadId));
      counts.set(c.pid, (counts.get(c.pid) ?? new Set()).add(k));
    }
  const holderRootCounts = counts
    ? new Map([...counts].map(([p, s]) => [p, s.size]))
    : null;
  const selfPid = opts.selfPid ?? process.pid;
  const out = new Map<string, AntigravityWriterInspection>();
  for (const t of targets) {
    const key = profileThreadKey(t.profile, t.threadId);
    const selfEnvMatched = selfEnv.keys.has(key);
    if (!selfEnvMatched && unreadable.has(t.profile)) {
      out.set(key, UNKNOWN);
      continue;
    }
    const holders = byKey.get(key) ?? [];
    const evidence: AntigravityWriterInspection['evidence'] =
      selfEnvMatched || holders.length > 0
        ? 'observed'
        : !fdProbeOk || !rows
          ? 'unknown'
          : 'none-observed';
    const runtime = antigravityWriterRuntime({
      evidence,
      holders,
      rows,
      holderRootCounts,
      selfPid,
      selfEnvMatched,
      fdProbeOk,
      antigravityBin: bin,
    });
    out.set(key, { evidence, runtime, holders });
  }
  return out;
}

function bulkPrep(
  m: HostBin,
  profiles: readonly AntigravityProfileContext[],
  targets: readonly MatchedPath[],
  rows: readonly ProcessSnapshot[] | null,
  opts: AntigravityWriterProbeOptions,
) {
  const canonical = canonProfiles(profiles);
  const bulk = collectBulk(canonical);
  const mode: ProbeMode = { kind: 'dirs', dirs: bulk.dirs };
  const spec = bulk.ok ? makeSpec(canonical, rows, m.antigravityBin, mode, opts) : null;
  const finish = (fd: FdProbe) =>
    buildInspections(canonical, targets, fd, fd, rows, m.antigravityBin, opts);
  return { spec, finish };
}

export function inspectAntigravityWriters(
  m: HostBin,
  profiles: readonly AntigravityProfileContext[],
  targets: readonly MatchedPath[],
  opts: AntigravityWriterProbeOptions = {},
): Map<string, AntigravityWriterInspection> {
  if (targets.length === 0) return new Map();
  const rows = opts.rows !== undefined ? opts.rows : processSnapshot();
  const { spec, finish } = bulkPrep(m, profiles, targets, rows, opts);
  return finish(spec ? toFd(probeWritableFdsSync(spec), rows) : FAILED_PROBE);
}

export async function inspectAntigravityWritersAsync(
  m: HostBin,
  profiles: readonly AntigravityProfileContext[],
  targets: readonly MatchedPath[],
  opts: AntigravityWriterProbeOptions = {},
): Promise<Map<string, AntigravityWriterInspection>> {
  if (targets.length === 0) return new Map();
  opts.signal?.throwIfAborted();
  const rows =
    opts.rows !== undefined ? opts.rows : await processSnapshotAsync(opts.signal);
  const { spec, finish } = bulkPrep(m, profiles, targets, rows, opts);
  return finish(spec ? toFd(await probeWritableFdsAsync(spec), rows) : FAILED_PROBE);
}

function prepareThread(
  m: HostBin,
  target: SingleTarget,
  all: readonly AntigravityProfileContext[],
  rows: readonly ProcessSnapshot[] | null,
  opts: AntigravityWriterProbeOptions,
) {
  const id = target.threadId.toLowerCase();
  const dir = canonicalPath(target.dataDir);
  const seen = new Set<string>([dir]);
  const profiles: AntigravityProfileContext[] = [
    { profile: target.profile, dataDir: dir },
  ];
  for (const p of all) {
    const canonical = canonicalPath(p.dataDir);
    if (p.profile === target.profile || seen.has(canonical)) continue;
    seen.add(canonical);
    profiles.push({ profile: p.profile, dataDir: canonical });
  }
  const desc = listAntigravityDescendantIds(dir, id);
  const descendantsOk = desc.status !== 'unreadable';
  const ids = descendantsOk ? [id, ...desc.ids] : [id];
  const idSet = new Set(ids);
  const argvPids = (rows ?? []).flatMap((r) =>
    extractArgvAntigravityClaims(r.command, profiles, opts.home ?? HOME).some(
      (c) => c.profile === target.profile && idSet.has(c.threadId),
    )
      ? [r.pid]
      : [],
  );
  const exact = descendantsOk
    ? collectExactFiles(dir, ids, LOCS)
    : { ok: false, paths: [] };
  const bulk = collectBulk(profiles);
  const spec = (mode: ProbeMode) =>
    makeSpec(profiles, rows, m.antigravityBin, mode, opts);
  const exactSpec =
    descendantsOk && exact.ok ? spec({ kind: 'exact', paths: exact.paths }) : null;
  const pidsSpec = (fd: FdProbe): WritableFdProbeInput<MatchedPath> | FdProbe => {
    if (!fd.ok) return fd;
    const pids = [...new Set([...argvPids, ...fd.claims.map((c) => c.pid)])];
    if (pids.length === 0) return EMPTY_PROBE;
    return !bulk.ok
      ? FAILED_PROBE
      : bulk.dirs.length > 0
        ? spec({ kind: 'pids', pids })
        : EMPTY_PROBE;
  };
  const finish = (fd: FdProbe, pp: FdProbe) =>
    buildInspections(
      profiles,
      [{ profile: target.profile, threadId: id }],
      fd,
      pp,
      rows,
      m.antigravityBin,
      opts,
      descendantsOk ? [] : [target.profile],
    ).get(profileThreadKey(target.profile, id)) ?? UNKNOWN;
  return { exactSpec, pidsSpec, finish };
}

export function inspectAntigravityThreadWriters(
  m: HostBin,
  target: SingleTarget,
  all: readonly AntigravityProfileContext[] = [target],
  opts: AntigravityWriterProbeOptions = {},
): AntigravityWriterInspection {
  const rows = opts.rows !== undefined ? opts.rows : processSnapshot();
  const t = prepareThread(m, target, all, rows, opts);
  const fd = t.exactSpec ? toFd(probeWritableFdsSync(t.exactSpec), rows) : FAILED_PROBE;
  const next = t.pidsSpec(fd);
  return t.finish(fd, 'mode' in next ? toFd(probeWritableFdsSync(next), rows) : next);
}

export async function inspectAntigravityThreadWritersAsync(
  m: HostBin,
  target: SingleTarget,
  all: readonly AntigravityProfileContext[] = [target],
  opts: AntigravityWriterProbeOptions = {},
): Promise<AntigravityWriterInspection> {
  opts.signal?.throwIfAborted();
  const rows =
    opts.rows !== undefined ? opts.rows : await processSnapshotAsync(opts.signal);
  const t = prepareThread(m, target, all, rows, opts);
  const fd = t.exactSpec
    ? toFd(await probeWritableFdsAsync(t.exactSpec), rows)
    : FAILED_PROBE;
  const next = t.pidsSpec(fd);
  return t.finish(
    fd,
    'mode' in next ? toFd(await probeWritableFdsAsync(next), rows) : next,
  );
}
