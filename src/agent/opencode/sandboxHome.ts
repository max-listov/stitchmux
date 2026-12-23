import { realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { DATA_DIR, xdgRoot } from '../../config/paths.ts';
import { processEnv } from '../../env.ts';
import { privateRuntimeDirectory } from '../../runtime/store.ts';
import type { Session } from '../../types.ts';
import { HOME } from '../../util/home.ts';

const SANDBOX_OPENCODE_DIRNAME = 'sandbox-opencode';
const DEFAULT_SYSTEM_OPENCODE_DIR = '/etc/opencode';
const UuidSchema = z.uuid();

export interface OpenCodeSandboxHome {
  readonly root: string;
  readonly xdgData: string;
  readonly xdgCache: string;
  readonly xdgConfig: string;
  readonly xdgState: string;
}

/** Durable per-session home root for a sandboxed OpenCode runtime, outside `m.stateDir`. */
export function openCodeSandboxHomeRoot(session: Pick<Session, 'uuid'>): string {
  const uuid = UuidSchema.parse(session.uuid);
  return join(DATA_DIR, SANDBOX_OPENCODE_DIRNAME, uuid);
}

/**
 * Create the isolated `0o700` XDG + home tree for one sandboxed OpenCode session.
 *
 * Lives under `DATA_DIR` (durable across process restarts, outside `m.stateDir` which sits in
 * `denyPaths`). Never alters `DATA_DIR` itself so stock `0o755` share roots remain valid.
 */
export function prepareOpenCodeSandboxHome(
  session: Pick<Session, 'uuid'>,
): OpenCodeSandboxHome {
  const parent = join(DATA_DIR, SANDBOX_OPENCODE_DIRNAME);
  privateRuntimeDirectory(parent);
  const root = openCodeSandboxHomeRoot(session);
  privateRuntimeDirectory(root);

  const xdgData = join(root, 'data');
  const xdgCache = join(root, 'cache');
  const xdgConfig = join(root, 'config');
  const xdgState = join(root, 'state');
  for (const base of [xdgData, xdgCache, xdgConfig, xdgState]) {
    privateRuntimeDirectory(base);
    privateRuntimeDirectory(join(base, 'opencode'));
  }

  return { root, xdgData, xdgCache, xdgConfig, xdgState };
}

/** Best-effort removal of a sandboxed OpenCode session's isolated home directory. */
export function removeOpenCodeSandboxHome(session: Pick<Session, 'uuid'>): void {
  const parsed = UuidSchema.safeParse(session.uuid);
  if (!parsed.success) return;
  rmSync(join(DATA_DIR, SANDBOX_OPENCODE_DIRNAME, parsed.data), {
    recursive: true,
    force: true,
  });
}

function canonicalOrResolved(path: string): string {
  const absolute = resolve(path);
  let cursor = absolute;
  while (true) {
    try {
      const real = realpathSync(cursor);
      const tail = relative(cursor, absolute);
      return tail.length === 0 ? real : join(real, tail);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return absolute;
      cursor = parent;
    }
  }
}

function absolutePath(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed?.startsWith('/') ? trimmed : null;
}

/**
 * Host OpenCode XDG and explicit data/config paths to deny inside a sandboxed OpenCode process.
 *
 * Derived strictly from the host daemon's environment, `$HOME`, and `m.opencodeDataDir` (never
 * from `session.envFile`), deliberately excluding `$HOME/.opencode` (so an `opencode` binary
 * installed under `$HOME/.opencode/bin/opencode` stays runnable) and excluding any path equal to
 * or enclosing `excludeRoots` (such as the session's workspace or isolated sandbox home).
 */
export function hostOpenCodeDenyPaths(
  hostEnv: Readonly<Record<string, string | undefined>> = processEnv,
  hostHome: string = HOME,
  opencodeDataDir?: string,
  excludeRoots: readonly string[] = [],
): string[] {
  const defaultData = join(hostHome, '.local', 'share');
  const defaultCache = join(hostHome, '.cache');
  const defaultConfig = join(hostHome, '.config');
  const defaultState = join(hostHome, '.local', 'state');

  const candidates = [
    join(xdgRoot(hostEnv.XDG_DATA_HOME, defaultData), 'opencode'),
    join(xdgRoot(hostEnv.XDG_CACHE_HOME, defaultCache), 'opencode'),
    join(xdgRoot(hostEnv.XDG_CONFIG_HOME, defaultConfig), 'opencode'),
    join(xdgRoot(hostEnv.XDG_STATE_HOME, defaultState), 'opencode'),
    join(defaultData, 'opencode'),
    join(defaultCache, 'opencode'),
    join(defaultConfig, 'opencode'),
    join(defaultState, 'opencode'),
  ];
  for (const extra of [
    absolutePath(hostEnv.OPENCODE_DATA_DIR),
    absolutePath(hostEnv.OPENCODE_CONFIG_DIR),
    absolutePath(hostEnv.OPENCODE_CONFIG),
    absolutePath(opencodeDataDir),
  ]) {
    if (extra !== null) candidates.push(extra);
  }

  const protectedBinaryRoot = canonicalOrResolved(join(hostHome, '.opencode'));
  const protectedRoots = excludeRoots
    .filter((root) => root.length > 0)
    .map((root) => canonicalOrResolved(root));

  const denied: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolvedCandidate = canonicalOrResolved(candidate);
    if (resolvedCandidate === protectedBinaryRoot) continue;
    if (
      protectedRoots.some(
        (root) => root === resolvedCandidate || root.startsWith(`${resolvedCandidate}/`),
      )
    ) {
      continue;
    }
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    denied.push(candidate);
  }
  return denied;
}

/** Read-only system OpenCode config directory when present on the host (needed for Linux `bwrap`). */
export function systemOpenCodeReadOnlyPaths(
  systemConfigDir: string = DEFAULT_SYSTEM_OPENCODE_DIR,
): string[] {
  try {
    return statSync(systemConfigDir).isDirectory() ? [systemConfigDir] : [];
  } catch {
    return [];
  }
}
