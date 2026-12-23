import { isDescendantProcess, type ProcessSnapshot } from '../../external/processes.ts';
import {
  commandArgv0,
  type DeclaredMcpSpec,
  executableBase,
  matchesAnyMcpSpec,
  SHELL_NAMES,
  tryRealpath,
} from './mcpSpecs.ts';

/**
 * Fail-closed TUI process-tree classifier for idle sleep.
 *
 * Interactive Claude/Codex panes routinely hold stdio MCP server children (often launched through
 * `bunx`/`npx`/`uvx` into a `node`/`bun`/`python` child process). Rejecting every descendant would
 * block 100% of sessions with MCP servers, while allowing every `node`/`bun` child would kill real
 * user builds and dev servers. We therefore match descendants against the session's DECLARED stdio
 * MCP specs (command + args only, never secrets) and reject shells, pgid-orphans, and all unknown
 * processes.
 */

const SUPERVISOR_TMUX_SUBCOMMANDS = new Set([
  'capture-pane',
  'display-message',
  'list-panes',
  'set-option',
  'show-option',
  'show-options',
]);

const SUPERVISOR_TUI_HELPERS = new Set([
  '_tui-prepare',
  '_tui-after-exit',
  '_tui-settle',
  '_tui-bootstrap-prepare',
  '_tui-bootstrap-correlate',
]);

export function isShellExecutable(command: string): boolean {
  return SHELL_NAMES.has(executableBase(commandArgv0(command)));
}

/** True for short-lived StitchMux one-shot helper children of `tui-supervisor.sh` (compiled or bundle). */
function isSupervisorHelper(command: string): boolean {
  const trimmed = command.trim();
  const tokens = trimmed.split(/\s+/);
  const argv0 = tokens[0];
  if (!argv0) return false;
  if (!tokens.some((tok) => SUPERVISOR_TUI_HELPERS.has(tok))) return false;
  const base = executableBase(argv0);
  return (
    base === 'stitchmux' || tokens.some((tok) => /(?:stitchmux\.js|cli\.ts)$/.test(tok))
  );
}

function isSupervisorTmuxProbe(command: string, tmuxBin?: string): boolean {
  const trimmed = command.trim();
  // Short-lived `tmux` children of `_run` / `_tui-settle` can appear briefly as zombies before
  // waitpid reaps them (`(tmux)` on macOS, `[tmux] <defunct>` on Linux).
  if (trimmed === '(tmux)' || /^\[tmux\](?:\s+<defunct>)?$/.test(trimmed)) return true;
  const argv0 = commandArgv0(trimmed);
  const base = executableBase(argv0);
  if (
    base !== 'tmux' &&
    (tmuxBin === undefined || tryRealpath(argv0) !== tryRealpath(tmuxBin))
  ) {
    return false;
  }
  const tokens = trimmed.split(/\s+/).slice(1);
  return tokens.some((tok) => SUPERVISOR_TMUX_SUBCOMMANDS.has(tok));
}

export function isProviderExecutable(
  row: ProcessSnapshot,
  providerId: 'claude' | 'codex',
  providerBin?: string,
): boolean {
  const argv0 = commandArgv0(row.command);
  const base = executableBase(argv0);
  if (base === providerId) return true;
  const resolvedBin = providerBin === undefined ? null : tryRealpath(providerBin);
  if (providerBin !== undefined) {
    if (base === executableBase(providerBin)) return true;
    if (resolvedBin !== null && tryRealpath(argv0) === resolvedBin) return true;
  }
  // Claude/Codex sometimes run via node/bun wrapper pointing directly at their package/binary.
  if (base === 'node' || base === 'bun') {
    const rest = row.command.slice(argv0.length);
    if (providerBin !== undefined && rest.includes(providerBin)) return true;
    if (resolvedBin !== null && rest.includes(resolvedBin)) return true;
    if (providerId === 'claude' && rest.includes('@anthropic-ai/claude-code'))
      return true;
    if (providerId === 'codex' && /(?:^|[\s/])codex(?:\.js)?(?:\s|$)/.test(rest))
      return true;
    if (new RegExp(`(?:^|[\\s/])${providerId}(?:\\s|$)`).test(rest)) return true;
  }
  return false;
}

export interface TuiProcessClassification {
  readonly ok: boolean;
  readonly reason: null | 'owner-unavailable' | 'background-processes';
  readonly agentPid: number | null;
  readonly processes: readonly { readonly pid: number; readonly startTime: string }[];
  readonly backgroundProcesses: readonly ProcessSnapshot[];
}

/**
 * Classify every process belonging to one interactive tmux pane.
 *
 * Allowed:
 * - `paneRow` (the tmux pane root, e.g. `tui-supervisor.sh` or `stitchmux _run`)
 * - transient supervisor helpers (`_tui-settle`, etc.) and non-interactive `tmux` probe children of
 *   either `paneRow` or those helpers
 * - exactly one direct child `agentRow` matching the session's provider (`claude` or `codex`)
 * - direct children of `agentRow` matching a declared stdio MCP spec (and their shell-free subtrees)
 * - direct `caffeinate` child of `agentRow` (macOS keep-awake helper)
 *
 * Everything else — shells, user builds/servers/tests, unknown `node`/`bun`/`python`, extra direct
 * children of `panePid`, or orphaned `ppid=1` processes in the same process group — is classified
 * as a blocking background process.
 */
export function classifyTuiProcessTree(input: {
  readonly rows: readonly ProcessSnapshot[];
  readonly panePid: number;
  readonly providerId: 'claude' | 'codex';
  readonly providerBin?: string;
  readonly tmuxBin?: string;
  readonly mcpSpecs: readonly DeclaredMcpSpec[];
}): TuiProcessClassification {
  const { rows, panePid, providerId, providerBin, tmuxBin, mcpSpecs } = input;
  const paneRow = rows.find((row) => row.pid === panePid);
  if (paneRow === undefined) {
    return {
      ok: false,
      reason: 'owner-unavailable',
      agentPid: null,
      processes: [],
      backgroundProcesses: [],
    };
  }
  const tree = rows.filter(
    (row) =>
      row.pid === panePid ||
      row.processGroup === paneRow.processGroup ||
      isDescendantProcess(rows, row.pid, panePid),
  );
  // Exclude transient supervisor helpers (`_tui-settle`) and `tmux` probes spawned directly by
  // either `panePid` or those helpers so startup polling never causes spurious `REVISION_CONFLICT`.
  const supervisorHelpers = new Set<number>(
    tree
      .filter((row) => row.ppid === panePid && isSupervisorHelper(row.command))
      .map((row) => row.pid),
  );
  const supervisorProbes = new Set<number>(supervisorHelpers);
  for (const row of tree) {
    if (
      (row.ppid === panePid || supervisorHelpers.has(row.ppid)) &&
      isSupervisorTmuxProbe(row.command, tmuxBin)
    ) {
      supervisorProbes.add(row.pid);
    }
  }
  const effectiveTree = tree.filter((row) => !supervisorProbes.has(row.pid));
  const processIdentities = effectiveTree.map(({ pid, startTime }) => ({
    pid,
    startTime,
  }));
  const directPaneChildren = effectiveTree.filter(
    (row) => row.ppid === panePid && row.pid !== panePid,
  );
  const matchingAgents = directPaneChildren.filter((row) =>
    isProviderExecutable(row, providerId, providerBin),
  );
  const [agentRow] = matchingAgents;
  if (
    agentRow === undefined ||
    matchingAgents.length !== 1 ||
    directPaneChildren.length !== 1
  ) {
    return {
      ok: false,
      reason: matchingAgents.length === 0 ? 'owner-unavailable' : 'background-processes',
      agentPid: matchingAgents[0]?.pid ?? null,
      processes: processIdentities,
      backgroundProcesses: directPaneChildren.filter((row) => row !== matchingAgents[0]),
    };
  }
  const allowedPids = new Set<number>([paneRow.pid, agentRow.pid]);
  const mcpRootPids = new Set<number>();

  for (const row of effectiveTree) {
    if (row.ppid !== agentRow.pid) continue;
    const base = executableBase(commandArgv0(row.command));
    if (SHELL_NAMES.has(base)) continue;
    if (base === 'caffeinate') {
      allowedPids.add(row.pid);
      continue;
    }
    if (matchesAnyMcpSpec(row.command, mcpSpecs)) {
      allowedPids.add(row.pid);
      mcpRootPids.add(row.pid);
    }
  }

  // Allow shell-free descendants strictly inside verified MCP subtrees (e.g. bunx -> node worker).
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of effectiveTree) {
      if (allowedPids.has(row.pid)) continue;
      if (!mcpRootPids.has(row.ppid)) continue;
      const base = executableBase(commandArgv0(row.command));
      if (SHELL_NAMES.has(base)) continue;
      allowedPids.add(row.pid);
      mcpRootPids.add(row.pid);
      grew = true;
    }
  }

  const backgroundProcesses = effectiveTree.filter((row) => !allowedPids.has(row.pid));
  return {
    ok: backgroundProcesses.length === 0,
    reason: backgroundProcesses.length === 0 ? null : 'background-processes',
    agentPid: agentRow.pid,
    processes: processIdentities,
    backgroundProcesses,
  };
}
