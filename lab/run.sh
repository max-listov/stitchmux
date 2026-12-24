#!/bin/bash
# The way of a person on a clean Mac, in a terminal: the installer, `stitchmux install`, sessions, the app.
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
at stitchmux install; tty stitchmux install lab; sleep 5
at doctor with no session; tty stitchmux doctor | grep -vE "^(self|agent cli|config|state|code|cache|boot label)"
at list with no session; tty stitchmux list
grep -c "observation unavailable" $L
at a session
mkdir -p ~/code/demo; (cd ~/code/demo && git init -q . 2>/dev/null)
tty stitchmux new demo ~/code/demo; stitchmux list
echo "-- its screen"; tmux capture-pane -p -t demo | grep -v '^ *$' | head -40
at the only session stopped; tty stitchmux stop demo; sleep 6; tty stitchmux list; stitchmux status --brief --json | head -c 700; echo
grep -c "observation unavailable" $L
at control: the same with the old list of answers of tmux
B=~/.local/share/stitchmux/app/stitchmux.js; cp $B $RUNNER_TEMP/keep.js; perl -pi -e 's/no sessions\|no current target\|/no sessions|/' $B; cmp $B $RUNNER_TEMP/keep.js | head -1
launchctl kickstart -k "gui/$(id -u)/com.stitchmux.daemon"; sleep 8; stitchmux list; stitchmux status --brief --json | head -c 700; echo; grep "observation unavailable" $L | tail -2 | cut -c1-300
cp $RUNNER_TEMP/keep.js $B; launchctl kickstart -k "gui/$(id -u)/com.stitchmux.daemon"; sleep 6; stitchmux list
at stitchmux uninstall; tty stitchmux uninstall; for i in 1 2 3 4 5 6 7 8; do launchctl list | grep stitchmux || break; sleep 2; done; echo "gone after $((i*2)) s"
ls ~/Library/LaunchAgents
at a command that fails; tty stitchmux app open
at end
