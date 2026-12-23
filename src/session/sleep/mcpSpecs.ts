import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { claudeProfile } from '../../agent/claude/profileRoot.ts';
import { codexProfile } from '../../agent/codex/profileRoot.ts';
import { expandHome } from '../../agent/launch/launchInputs.ts';
import {
  extractDeclaredStdioMcpSpecs,
  readMcpOverlaySafe,
} from '../../runtime/mcpOverlay.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { HOME } from '../../util/home.ts';
import { isJsonObject } from '../../util/record.ts';

/**
 * Declared stdio MCP server specs loader and matcher for fail-closed sleep process-tree
 * classification. Reads only command + args (never env/secrets).
 */

export interface DeclaredMcpSpec {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

export const SHELL_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'ash',
]);
const GENERIC_RUNTIMES = new Set(['node', 'bun', 'python', 'python3', 'deno', 'uv']);
const LAUNCHER_NAMES = new Set(['bunx', 'npx', 'pnpx', 'uvx']);
const LAUNCHER_RUNTIMES = new Set([
  'node',
  'bun',
  'python',
  'python3',
  'uv',
  'deno',
  'bunx',
  'npx',
  'pnpx',
  'uvx',
]);
const LAUNCHER_CACHE_MARKERS = ['.bunx-', '_npx', 'uv/cache', '.cache/uv', 'pnpm/dlx'];
const LAUNCHER_VALUE_FLAGS = new Set([
  '--python',
  '-C',
  '--cwd',
  '--directory',
  '--registry',
  '--index-url',
  '--extra-index-url',
  '--with',
]);

export function commandArgv0(command: string): string {
  const trimmed = command.trim();
  const space = trimmed.search(/\s/);
  return space === -1 ? trimmed : trimmed.slice(0, space);
}

export function executableBase(token: string): string {
  return basename(token).replace(/^-/, '').toLowerCase();
}

export function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function expandPath(raw: string, home = HOME): string {
  if (home === HOME) return expandHome(raw);
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return join(home, raw.slice(2));
  return raw;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return isJsonObject(value) ? value : null;
}

function tryReadJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    return asObject(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

function collectStdioServerMap(raw: unknown, out: DeclaredMcpSpec[]): void {
  const map = asObject(raw);
  if (map === null) return;
  for (const [name, entry] of Object.entries(map)) {
    const obj = asObject(entry);
    if (obj === null) continue;
    if (obj.type !== undefined && obj.type !== 'stdio') continue;
    if (obj.enabled === false) continue;
    if (typeof obj.command !== 'string' || obj.command.trim() === '') continue;
    const args = Array.isArray(obj.args)
      ? obj.args.filter((item): item is string => typeof item === 'string')
      : [];
    out.push({ name, command: obj.command.trim(), args });
  }
}

function scanMcpJsonDir(dir: string, out: DeclaredMcpSpec[], depth: number): void {
  if (depth > 3 || !existsSync(dir)) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name === '.mcp.json') {
      const json = tryReadJson(full);
      if (json !== null) collectStdioServerMap(json.mcpServers ?? json, out);
      continue;
    }
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
      scanMcpJsonDir(full, out, depth + 1);
    }
  }
}

function enabledPluginKeys(userDir: string): Set<string> | null {
  const enabledMap = asObject(
    tryReadJson(join(userDir, 'settings.json'))?.enabledPlugins,
  );
  if (enabledMap === null) return null;
  const enabled = new Set<string>();
  for (const [pluginKey, active] of Object.entries(enabledMap)) {
    if (active === true) enabled.add(pluginKey);
  }
  return enabled;
}

function collectClaudePluginMcpSpecs(userDir: string, out: DeclaredMcpSpec[]): void {
  const pluginsRoot = join(userDir, 'plugins');
  if (!existsSync(pluginsRoot)) return;
  const enabled = enabledPluginKeys(userDir);
  if (enabled === null || enabled.size === 0) return;

  const pluginsMap = asObject(
    tryReadJson(join(pluginsRoot, 'installed_plugins.json'))?.plugins,
  );
  const scannedPaths = new Set<string>();
  if (pluginsMap !== null) {
    for (const key of enabled) {
      const records = pluginsMap[key];
      const list = Array.isArray(records) ? records : records ? [records] : [];
      for (const rec of list) {
        const installPath = asObject(rec)?.installPath;
        if (typeof installPath !== 'string' || installPath.trim() === '') continue;
        const resolved = tryRealpath(installPath);
        if (scannedPaths.has(resolved)) continue;
        scannedPaths.add(resolved);
        scanMcpJsonDir(resolved, out, 0);
      }
    }
    return;
  }

  const cacheRoot = join(pluginsRoot, 'cache');
  for (const key of enabled) {
    const [pluginName, marketplace] = key.split('@');
    if (!pluginName) continue;
    const candidate = marketplace
      ? join(cacheRoot, marketplace, pluginName)
      : join(cacheRoot, pluginName);
    if (existsSync(candidate)) scanMcpJsonDir(candidate, out, 0);
  }
}

/** Load declared stdio MCP specs (command + args only; never reads env/secrets). */
export function loadDeclaredMcpSpecs(
  session: Pick<Session, 'agent' | 'dir' | 'envFile'> &
    Partial<Pick<Session, 'name' | 'uuid' | 'registrationGeneration'>>,
  m: Pick<MachineConfig, 'projectsDir' | 'codexHome' | 'codexSessionsDir'> &
    Partial<Pick<MachineConfig, 'stateDir' | 'antigravityMcpServers'>>,
  home = HOME,
): DeclaredMcpSpec[] {
  const specs: DeclaredMcpSpec[] = [];
  if (session.agent === 'claude') {
    const profile = claudeProfile(session, m);
    const globalCfg = tryReadJson(expandPath(profile.globalConfigFile, home));
    if (globalCfg !== null) {
      collectStdioServerMap(globalCfg.mcpServers, specs);
      const projectMap = asObject(globalCfg.projects);
      if (projectMap !== null) {
        for (const dirKey of new Set([session.dir, tryRealpath(session.dir)])) {
          const proj = asObject(projectMap[dirKey]);
          if (proj !== null) collectStdioServerMap(proj.mcpServers, specs);
        }
      }
    }
    const workspaceMcp = tryReadJson(join(session.dir, '.mcp.json'));
    if (workspaceMcp !== null)
      collectStdioServerMap(workspaceMcp.mcpServers ?? workspaceMcp, specs);
    collectClaudePluginMcpSpecs(expandPath(profile.userDir, home), specs);
  } else if (session.agent === 'codex') {
    const profile = codexProfile(session, m, home);
    const configFile = join(
      expandPath(profile.codexHome ?? join(home, '.codex'), home),
      'config.toml',
    );
    if (existsSync(configFile)) {
      try {
        collectStdioServerMap(
          asObject(Bun.TOML.parse(readFileSync(configFile, 'utf8')))?.mcp_servers,
          specs,
        );
      } catch {
        /* fail-closed: unreadable config adds zero allowlist entries */
      }
    }
  } else if (session.agent === 'antigravity') {
    specs.push(...extractDeclaredStdioMcpSpecs(m.antigravityMcpServers));
  }
  if (
    m.stateDir !== undefined &&
    session.name !== undefined &&
    session.uuid !== undefined
  ) {
    specs.push(
      ...extractDeclaredStdioMcpSpecs(
        readMcpOverlaySafe(
          { stateDir: m.stateDir },
          {
            name: session.name,
            uuid: session.uuid,
            ...(session.registrationGeneration === undefined
              ? {}
              : { registrationGeneration: session.registrationGeneration }),
          },
        ),
      ),
    );
  }
  return specs;
}

function stripPackageVersion(raw: string): string {
  if (raw.startsWith('@')) {
    const slash = raw.indexOf('/');
    if (slash === -1) return raw;
    const at = raw.indexOf('@', slash + 1);
    return at === -1 ? raw : raw.slice(0, at);
  }
  const at = raw.indexOf('@');
  return at === -1 ? raw : raw.slice(0, at);
}

function extractLauncherPackage(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      const named = args[i + 1];
      return named ? stripPackageVersion(named) : null;
    }
    if (arg.startsWith('--package=') || arg.startsWith('--from=')) {
      const value = arg.slice(arg.indexOf('=') + 1).trim();
      return value !== '' ? stripPackageVersion(value) : null;
    }
    if (arg === '-p' || arg === '--package' || arg === '--from') {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('-')) return stripPackageVersion(next);
      i++;
      continue;
    }
    if (LAUNCHER_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return stripPackageVersion(arg);
  }
  return null;
}

function findArgToken(command: string, token: string, fromIndex: number): number {
  let pos = command.indexOf(token, fromIndex);
  while (pos !== -1) {
    const before = pos === 0 ? ' ' : (command[pos - 1] ?? ' ');
    const after = command[pos + token.length] ?? ' ';
    const leftOk = /\s|["'=]/.test(before);
    const rightOk = /\s|["']/.test(after);
    if (leftOk && rightOk) return pos;
    pos = command.indexOf(token, pos + 1);
  }
  return -1;
}

function matchesDirectSpec(command: string, spec: DeclaredMcpSpec): boolean {
  const argv0 = commandArgv0(command);
  const procBase = executableBase(argv0);
  const specBase = executableBase(spec.command);
  if (SHELL_NAMES.has(procBase) || SHELL_NAMES.has(specBase)) return false;
  if (procBase !== specBase && tryRealpath(argv0) !== tryRealpath(spec.command))
    return false;
  const nonEmptyArgs = spec.args.map((arg) => arg.trim()).filter((arg) => arg !== '');
  if (nonEmptyArgs.length === 0 && GENERIC_RUNTIMES.has(specBase)) return false;
  const positionalArgs = nonEmptyArgs.filter((arg) => !arg.startsWith('-'));
  const requiredArgs = positionalArgs.length > 0 ? positionalArgs : nonEmptyArgs;
  let cursor = argv0.length;
  for (const arg of requiredArgs) {
    const found = findArgToken(command, arg, cursor);
    if (found === -1) return false;
    cursor = found + arg.length;
  }
  return true;
}

function matchesLauncherSpec(command: string, spec: DeclaredMcpSpec): boolean {
  const specBase = executableBase(spec.command);
  if (!LAUNCHER_NAMES.has(specBase)) return false;
  const pkg = extractLauncherPackage(spec.args);
  if (pkg === null || pkg.length < 2) return false;
  const procBase = executableBase(commandArgv0(command));
  if (!LAUNCHER_RUNTIMES.has(procBase)) return false;
  const hasCacheMarker = LAUNCHER_CACHE_MARKERS.some((marker) =>
    command.includes(marker),
  );
  if (!hasCacheMarker && procBase !== specBase) return false;
  if (command.includes(pkg)) return true;
  const unscoped = pkg.includes('/') ? pkg.slice(pkg.indexOf('/') + 1) : pkg;
  return (
    unscoped.length >= 4 &&
    (command.includes(`/${unscoped}`) || command.includes(` ${unscoped}`))
  );
}

export function matchesAnyMcpSpec(
  command: string,
  specs: readonly DeclaredMcpSpec[],
): boolean {
  return specs.some(
    (spec) => matchesDirectSpec(command, spec) || matchesLauncherSpec(command, spec),
  );
}
