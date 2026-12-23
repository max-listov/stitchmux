#!/usr/bin/env bash
# Drive the real TUI inside a throwaway tmux pane (a real pty) and dump frames after each
# keypress — the only way to e2e-test an interactive terminal UI headlessly. Safe keys only
# (moving, grouping, search, inspector, help, external, q); never s/r/R/z/D, so live sessions are
# untouched.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SESS="tuismoke-$$"
TMUX_CMD="${TMUX_BIN:-tmux}"
ERR="$(mktemp -t "$SESS.XXXXXX")"

finish() { "$TMUX_CMD" kill-session -t "$SESS" 2>/dev/null; rm -f "$ERR"; }
trap finish EXIT

screen() { "$TMUX_CMD" capture-pane -t "$SESS" -p 2>/dev/null; }
wait_for() { # $1=pattern $2=tries
  for _ in $(seq 1 "${2:-30}"); do
    screen | grep -qE "$1" && return 0
    sleep 0.2
  done
  return 1
}
fail()  { echo "FAIL: $1"; screen; cat "$ERR"; exit 1; }
frame() { echo "── $1 ──"; screen | sed '/^[[:space:]]*$/d'; echo; }
key()   { "$TMUX_CMD" send-keys -t "$SESS" "$@"; sleep 0.5; }

"$TMUX_CMD" new-session -d -s "$SESS" -x 150 -y 34 "cd '$ROOT' && exec bun run src/cli.ts 2>'$ERR'"

wait_for "q quit" 50 || fail "the TUI never rendered"
wait_for "[0-9]+ sessions?" 50 || fail "the sessions were never read"
frame "initial"
key Down;  frame "after ↓"
key 2;     frame "grouped by profile"
key 4;     frame "grouped by state"
key 1
key /; key -l "sleeping"
wait_for "/sleeping .*[0-9]+ of [0-9]+ sessions" 10 || fail "the search did not narrow the list"
frame "searching"
key Escape
key '?';   wait_for "FIND" 10 || fail "the help did not open"
key '?'
# `x` toggles the external inventory; it starts off unless the machine says otherwise.
key x;     wait_for "[0-9]+ external|external off" 100 || echo "NOTE: scan did not settle within the window"
frame "external inventory toggled"
key x
key i;     frame "inspector toggled"
key i
key q
for _ in $(seq 1 20); do
  "$TMUX_CMD" has-session -t "$SESS" 2>/dev/null || { echo "smoke done"; exit 0; }
  sleep 0.2
done
fail "q did not end the TUI"
