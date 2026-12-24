#!/bin/bash
# The way of a person on a clean Linux: the installer, `stitchmux install`, a session. First as a user, then as root.
at() { echo "== $* · $(date +%T)"; }
. /etc/os-release; echo "$PRETTY_NAME, $(id -un), systemd $(systemctl is-system-running)"
R=$RUNNER_TEMP/release; mkdir -p "$R"
TO=$R KEY=$RUNNER_TEMP/lab.pem bun lab/release.ts 2>&1 | tail -1
sudo apt-get update -q > /dev/null 2>&1; sudo apt-get install -y -q tmux > /dev/null 2>&1; tmux -V
sudo npm i -g @anthropic-ai/claude-code 2>&1 | tail -1; ls -l $(which claude)
chmod -R a+rX "$RUNNER_TEMP"
CLEAN="LANG=C.UTF-8 TERM=xterm-256color"
P=":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
walk() { # <name> <command prefix…>
  local who=$1; shift
  at "$who: install.sh"; "$@" bash "$R/install.sh" --from "$R" --pubkey "$RUNNER_TEMP/lab.pem"; echo "exit $?"
  at "$who: stitchmux install"; "$@" stitchmux install lab; echo "exit $?"; sleep 5
  at "$who: doctor"; "$@" stitchmux doctor; echo "exit $?"
  at "$who: a session"; "$@" bash -c 'mkdir -p ~/code/demo; stitchmux new demo ~/code/demo'; echo "exit $?"
  "$@" stitchmux list
  at "$who: stop"; "$@" stitchmux stop demo; sleep 5; "$@" stitchmux list
  "$@" bash -c 'grep -E "\"level\":\"(warn|error)\"" ~/.local/state/stitchmux/stitchmux.log | cut -c1-300 | tail -12'
  at "$who: uninstall"; "$@" stitchmux uninstall; echo "exit $?"; systemctl status stitchmux.service --no-pager 2>&1 | head -4
}
walk user env -i HOME="$HOME" USER="$(id -un)" $CLEAN PATH="$HOME/.local/bin$P"
walk root sudo env -i HOME=/root USER=root $CLEAN PATH="/root/.local/bin$P"
at end
