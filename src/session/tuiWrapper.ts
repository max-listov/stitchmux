import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomicSync } from 'stitchkit/files';
import { privateRuntimeDirectory } from '../runtime/store.ts';
import type { MachineConfig } from '../types.ts';
import { SELF_ARGV_NO_ENV_FILE } from '../util/env.ts';

/**
 * Minimal POSIX `/bin/sh` TUI supervisor wrapper (~0.15–1.2 MiB vs ~38–50 MiB resident Bun).
 *
 * Interactive `claude` and `codex` tmux panes spend >99.9% of their life waiting on the foreground
 * provider process. This wrapper stays resident as a bare POSIX `/bin/sh` loop and invokes
 * short-lived one-shot StitchMux subcommands only around launch and exit (`_tui-prepare`,
 * `_tui-settle`, `_tui-after-exit`, and `_tui-bootstrap-prepare` / `_tui-bootstrap-correlate`).
 *
 * Security & process-tree invariants:
 * - Plan files live under `<stateDir>/tui-plans/` (mode `0700`), written atomically at `0600`,
 *   sourced once and immediately unlinked before the provider starts. Stale plans left behind by
 *   `SIGKILL` are swept automatically by PID liveness and age.
 * - Provider env variables are passed via POSIX assignment prefix (`K='V' /usr/bin/env -u ... --`)
 *   so values flow exclusively through `envp`, never through `argv`/`ps`. Shell-readonly names
 *   (`UID`, `EUID`, `PPID`, `SHELLOPTS`, `BASHOPTS`, `SHLVL`, `_`) are never assigned in the prefix.
 * - Background helpers (`_tui-settle`, `_tui-bootstrap-correlate`) are coordinated through
 *   per-launch sentinel/marker files rather than `kill "$HELPER_PID"`, eliminating PID-reuse risk
 *   on long-lived sessions.
 * - No subshell wraps the provider, so `ppid(agent) === pid(/bin/sh) === panePid`.
 */

export const TUI_SUPERVISOR_FILENAME = 'tui-supervisor.sh';
export const TUI_PLANS_DIRNAME = 'tui-plans';

const POSIX_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHELL_READONLY_ENV_KEYS = new Set([
  'UID',
  'EUID',
  'PPID',
  'SHELLOPTS',
  'BASHOPTS',
  'SHLVL',
  '_',
]);
const PID_TAGGED_PLAN_RE = /^(?:plan|bootstrap|settle)\.(\d+)\./;
const STALE_PLAN_MAX_AGE_MS = 5 * 60 * 1000;

/** POSIX single-quote escaping: safe for arbitrary UTF-8, spaces, newlines, `$`, backticks, quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function tuiWrapperPath(m: Pick<MachineConfig, 'stateDir'>): string {
  return join(m.stateDir, TUI_SUPERVISOR_FILENAME);
}

export function tuiPlansDir(m: Pick<MachineConfig, 'stateDir'>): string {
  return join(m.stateDir, TUI_PLANS_DIRNAME);
}

/** True when `argv` is a running POSIX TUI supervisor pane root (`sh .../tui-supervisor.sh ...`). */
export function isTuiSupervisorArgv(argv: readonly string[]): boolean {
  if (argv.length < 3) return false;
  const script = argv[1];
  return (
    script !== undefined &&
    (script === TUI_SUPERVISOR_FILENAME || script.endsWith(`/${TUI_SUPERVISOR_FILENAME}`))
  );
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/** Remove orphaned plan/sentinel/marker files left by crashed or SIGKILL'd supervisors. */
export function sweepStaleTuiPlans(plansDir: string, nowMs = Date.now()): number {
  if (!existsSync(plansDir)) return 0;
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(plansDir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(plansDir, entry);
    const match = entry.match(PID_TAGGED_PLAN_RE);
    let stale = false;
    if (match?.[1] !== undefined) {
      const pid = Number.parseInt(match[1], 10);
      if (!isPidAlive(pid)) stale = true;
    }
    if (!stale) {
      try {
        if (nowMs - statSync(full).mtimeMs > STALE_PLAN_MAX_AGE_MS) stale = true;
      } catch {
        continue;
      }
    }
    if (stale) {
      try {
        rmSync(full, { force: true });
        removed++;
      } catch {
        /* removed concurrently */
      }
    }
  }
  return removed;
}

export const TUI_SUPERVISOR_SCRIPT = `#!/bin/sh
# StitchMux minimal POSIX TUI supervisor (auto-maintained; do not edit).
# Usage:
#   tui-supervisor.sh <name> <stitchmux-argv...>
#   tui-supervisor.sh --bootstrap <generation> <name> <stitchmux-argv...>

set -u
umask 077

BOOTSTRAP_GEN=""
if [ "\${1:-}" = "--bootstrap" ]; then
  BOOTSTRAP_GEN="\${2:-}"
  shift 2 || exit 1
fi

NAME="\${1:-}"
shift 1 || exit 1
if [ -z "$NAME" ] || [ "$#" -eq 0 ]; then
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd -P)
[ -n "$SCRIPT_DIR" ] || exit 1
PLAN_DIR="$SCRIPT_DIR/${TUI_PLANS_DIRNAME}"
mkdir -p "$PLAN_DIR" 2>/dev/null || true
chmod 700 "$PLAN_DIR" 2>/dev/null || true

PLAN=""
MARKER=""
SETTLE_SENTINEL=""
SETTLE_PID=""
CORRELATE_PID=""
SLEEP_PID=""

cleanup() {
  if [ -n "$SLEEP_PID" ]; then
    kill "$SLEEP_PID" 2>/dev/null || true
    wait "$SLEEP_PID" 2>/dev/null || true
    SLEEP_PID=""
  fi
  if [ -n "$SETTLE_SENTINEL" ]; then
    rm -f "$SETTLE_SENTINEL" 2>/dev/null || true
    SETTLE_SENTINEL=""
  fi
  if [ -n "$SETTLE_PID" ]; then
    wait "$SETTLE_PID" 2>/dev/null || true
    SETTLE_PID=""
  fi
  if [ -n "$MARKER" ]; then
    if [ ! -s "$MARKER" ]; then
      printf '1\\n' > "$MARKER" 2>/dev/null || true
    fi
  fi
  if [ -n "$CORRELATE_PID" ]; then
    wait "$CORRELATE_PID" 2>/dev/null || true
    CORRELATE_PID=""
  fi
  if [ -n "$MARKER" ]; then
    rm -f "$MARKER" 2>/dev/null || true
    MARKER=""
  fi
  if [ -n "$PLAN" ]; then
    rm -f "$PLAN" 2>/dev/null || true
    PLAN=""
  fi
}

# Do NOT trap INT: a foreground agent that catches Ctrl-C must not trigger deferred supervisor exit.
trap 'cleanup; exit 0' TERM HUP
trap 'cleanup' EXIT

BACKOFF=2
FAST_FAILS=0
FORK_NEXT=0
LOADED_STAMP=""
EXPECTED_AGENT=""
FIRST_ITER=1

while :; do
  PLAN="$PLAN_DIR/plan.$$.$FIRST_ITER.sh"
  rm -f "$PLAN" 2>/dev/null || true

  if [ -n "$BOOTSTRAP_GEN" ]; then
    "$@" _tui-bootstrap-prepare "$BOOTSTRAP_GEN" "$PLAN" "$LOADED_STAMP"
    PREP_RC=$?
  else
    "$@" _tui-prepare "$NAME" "$PLAN" "$FORK_NEXT" "$LOADED_STAMP" "$FIRST_ITER" "$EXPECTED_AGENT"
    PREP_RC=$?
  fi
  FIRST_ITER=0

  if [ "$PREP_RC" -eq 10 ]; then
    rm -f "$PLAN" 2>/dev/null || true
    PLAN=""
    exit 0
  fi
  if [ "$PREP_RC" -ne 0 ]; then
    rm -f "$PLAN" 2>/dev/null || true
    PLAN=""
    exit 1
  fi

  STITCHMUX_NEEDS_SETTLE=0
  STITCHMUX_CWD=""
  STITCHMUX_AGENT=""
  # shellcheck disable=SC1090
  . "$PLAN"
  rm -f "$PLAN" 2>/dev/null || true
  PLAN=""

  if [ -n "\${STITCHMUX_LOADED_STAMP:-}" ] && [ -z "$LOADED_STAMP" ]; then
    LOADED_STAMP="$STITCHMUX_LOADED_STAMP"
  fi
  if [ -n "\${STITCHMUX_AGENT:-}" ] && [ -z "$EXPECTED_AGENT" ]; then
    EXPECTED_AGENT="$STITCHMUX_AGENT"
  fi
  FORK_NEXT=0

  STARTED=$(date +%s)

  if [ -n "$BOOTSTRAP_GEN" ]; then
    MARKER="$PLAN_DIR/bootstrap.$$.rc"
    rm -f "$MARKER" 2>/dev/null || true
    "$@" _tui-bootstrap-correlate "$BOOTSTRAP_GEN" "$$" "$MARKER" >/dev/null 2>&1 &
    CORRELATE_PID=$!

    STITCHMUX_RUN_AGENT
    AGENT_RC=$?

    printf '%s\\n' "$AGENT_RC" > "$MARKER"
    wait "$CORRELATE_PID" 2>/dev/null
    CORR_RC=$?
    CORRELATE_PID=""
    rm -f "$MARKER" 2>/dev/null || true
    MARKER=""

    if [ "$CORR_RC" -ne 0 ]; then
      exit 1
    fi
    BOOTSTRAP_GEN=""
    # Bootstrap promoted to a ready session; fall into the normal ready loop on next iteration.
    continue
  fi

  if [ "\${STITCHMUX_NEEDS_SETTLE:-0}" = "1" ]; then
    SETTLE_SENTINEL="$PLAN_DIR/settle.$$.alive"
    : > "$SETTLE_SENTINEL"
    "$@" _tui-settle "$NAME" "$$" "\${TMUX_PANE:-}" "$SETTLE_SENTINEL" >/dev/null 2>&1 &
    SETTLE_PID=$!
  fi

  STITCHMUX_RUN_AGENT
  AGENT_RC=$?

  if [ -n "$SETTLE_SENTINEL" ]; then
    rm -f "$SETTLE_SENTINEL" 2>/dev/null || true
    SETTLE_SENTINEL=""
  fi
  if [ -n "$SETTLE_PID" ]; then
    wait "$SETTLE_PID" 2>/dev/null || true
    SETTLE_PID=""
  fi

  NOW=$(date +%s)
  ELAPSED=$(( NOW - STARTED ))
  if [ "$ELAPSED" -lt 0 ]; then
    ELAPSED=0
  fi

  DECISION=$("$@" _tui-after-exit "$NAME" "$ELAPSED" "$AGENT_RC" "$FAST_FAILS" "$BACKOFF" "$LOADED_STAMP")
  AFTER_RC=$?
  if [ "$AFTER_RC" -ne 0 ]; then
    exit 1
  fi

  ACT=""
  A1=""
  A2=""
  A3=""
  read -r ACT A1 A2 A3 <<EOF
$DECISION
EOF
  if [ "$ACT" = "exit" ]; then
    exit "\${A1:-0}"
  fi
  if [ "$ACT" = "retry" ]; then
    BACKOFF="\${A1:-2}"
    FAST_FAILS="\${A2:-0}"
    FORK_NEXT="\${A3:-0}"
    sleep "$BACKOFF" &
    SLEEP_PID=$!
    wait "$SLEEP_PID" 2>/dev/null || true
    SLEEP_PID=""
    continue
  fi
  exit 1
done
`;

/** Ensure `<stateDir>/tui-supervisor.sh` exists with mode `0700` and matches the current script. */
export function ensureTuiWrapper(m: Pick<MachineConfig, 'stateDir'>): string {
  const path = tuiWrapperPath(m);
  mkdirSync(dirname(path), { recursive: true });
  const plansDir = tuiPlansDir(m);
  privateRuntimeDirectory(plansDir);
  sweepStaleTuiPlans(plansDir);
  if (existsSync(path)) {
    try {
      if (readFileSync(path, 'utf8') === TUI_SUPERVISOR_SCRIPT) {
        chmodSync(path, 0o700);
        return path;
      }
    } catch {
      // Rewrite below if unreadable or stale
    }
  }
  writeFileAtomicSync(path, TUI_SUPERVISOR_SCRIPT, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** Build the POSIX shell plan sourced once by `tui-supervisor.sh` and immediately deleted. */
export function buildTuiPlanScript(input: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly inheritedEnv: Readonly<Record<string, string | undefined>>;
  readonly argv: readonly string[];
  readonly loadedStamp: string | null;
  readonly needsSettle: boolean;
  readonly agent?: string;
}): string {
  const { cwd, env, inheritedEnv, argv, loadedStamp, needsSettle, agent } = input;
  const unsetKeys = Object.keys(inheritedEnv).filter(
    (key) => POSIX_ENV_KEY_RE.test(key) && !SHELL_READONLY_ENV_KEYS.has(key) && !(key in env),
  );
  const assignments: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!POSIX_ENV_KEY_RE.test(key) || SHELL_READONLY_ENV_KEYS.has(key)) continue;
    // Emit only variables that are new or changed relative to the supervisor's inherited env.
    if (inheritedEnv[key] === value) continue;
    assignments.push(`${key}=${shellQuote(value)}`);
  }
  const cmdParts: string[] = [];
  if (unsetKeys.length > 0) {
    cmdParts.push('/usr/bin/env');
    for (const key of unsetKeys) {
      cmdParts.push('-u', shellQuote(key));
    }
    cmdParts.push('--');
  }
  for (const arg of argv) {
    cmdParts.push(shellQuote(arg));
  }
  const execLine =
    assignments.length > 0 ? `${assignments.join(' ')} ${cmdParts.join(' ')}` : cmdParts.join(' ');

  return [
    `STITCHMUX_LOADED_STAMP=${shellQuote(loadedStamp ?? '')}`,
    `STITCHMUX_NEEDS_SETTLE=${needsSettle ? '1' : '0'}`,
    `STITCHMUX_CWD=${shellQuote(cwd)}`,
    `STITCHMUX_AGENT=${shellQuote(agent ?? '')}`,
    'STITCHMUX_RUN_AGENT() {',
    `  if [ ! -d ${shellQuote(cwd)} ]; then return 127; fi`,
    `  CDPATH= cd -- ${shellQuote(cwd)} || return 127`,
    `  ${execLine}`,
    '}',
    '',
  ].join('\n');
}

/** Command argv for launching a ready interactive TUI session inside a tmux pane. */
export function tuiWrapperArgv(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
  selfArgv: readonly string[] = SELF_ARGV_NO_ENV_FILE,
): string[] {
  return ['/bin/sh', ensureTuiWrapper(m), name, ...selfArgv];
}

/** Command argv for launching a fresh interactive Codex bootstrap inside a tmux pane. */
export function tuiBootstrapWrapperArgv(
  m: Pick<MachineConfig, 'stateDir'>,
  generation: string,
  name: string,
  selfArgv: readonly string[] = SELF_ARGV_NO_ENV_FILE,
): string[] {
  return ['/bin/sh', ensureTuiWrapper(m), '--bootstrap', generation, name, ...selfArgv];
}
