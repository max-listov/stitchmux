#!/bin/bash
# The way of a person on a clean Mac, in a terminal: the installer, `stitchmux install`, a session, the app.
OUT=$1; mkdir -p "$OUT/pictures"
at() { echo "== $* · $(date +%T)"; }
tty() { script -q /dev/null "$@" < /dev/null | tr -d '\r'; }
L=~/.local/state/stitchmux/stitchmux.log
sw_vers -productVersion
for l in com.stitchmux.daemon com.stitchmux.tmux; do launchctl bootout "gui/$(id -u)/$l" 2>/dev/null; done
pkill -f "StitchMux Desktop" ; pkill tmux; sleep 1
rm -rf ~/.config/stitchmux ~/.local/state/stitchmux ~/.local/share/stitchmux ~/.cache/stitchmux ~/.local/bin/stitchmux ~/Applications/stitchmux.app ~/Applications/StitchMux\ Desktop.app ~/Library/LaunchAgents/com.stitchmux.* ~/.claude ~/.claude.json
R=$RUNNER_TEMP/release; rm -rf "$R"; mkdir -p "$R"
TO=$R KEY=$RUNNER_TEMP/lab.pem bun lab/release.ts 2>&1 | tail -1
export PATH=$HOME/.local/bin:$PATH
at install.sh; tty bash "$R/install.sh" --from "$R" --pubkey "$RUNNER_TEMP/lab.pem"
at stitchmux install; tty stitchmux install lab; sleep 4
at doctor with no session; tty stitchmux doctor | grep -vE "^(self|agent cli|config|state|code|cache|boot label)"
at a session
mkdir -p ~/code/demo; (cd ~/code/demo && git init -q . 2>/dev/null)
tty stitchmux new demo ~/code/demo; stitchmux list
at the app; tty stitchmux app install; sleep 8; screencapture -x "$OUT/pictures/first.png"
stitchmux app status --json
at the question answered in the terminal; tmux send-keys -t demo Enter; sleep 5; tmux capture-pane -p -t demo | grep -v '^ *$' | head -14; stitchmux list; screencapture -x "$OUT/pictures/second.png"
at the only session stopped; tty stitchmux stop demo; sleep 6; tty stitchmux list; screencapture -x "$OUT/pictures/third.png"
grep -c "observation unavailable" $L; grep -E '"level":"(warn|error)"' $L | cut -c1-300 | tail -12
at the app again; tty stitchmux app install; sleep 6; stitchmux app status --json; tty stitchmux app uninstall
at stitchmux uninstall; tty stitchmux uninstall; sleep 5; launchctl list | grep stitchmux
at end
