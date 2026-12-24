#!/bin/bash
# The way of a person on a clean Mac: the installer, `stitchmux install`, `stitchmux app install`.
OUT=$1; mkdir -p "$OUT/pictures"
at() { echo "== $* · $(date +%T)"; }
sw_vers -productVersion
at a clean Mac
for l in com.stitchmux.daemon com.stitchmux.tmux; do launchctl bootout "gui/$(id -u)/$l" 2>/dev/null; done
pkill -f "StitchMux Desktop" ; pkill tmux; sleep 1
rm -rf ~/.config/stitchmux ~/.local/state/stitchmux ~/.local/share/stitchmux ~/.cache/stitchmux ~/.local/bin/stitchmux ~/Applications/stitchmux.app ~/Applications/StitchMux\ Desktop.app ~/Library/LaunchAgents/com.stitchmux.*
R=$RUNNER_TEMP/release; rm -rf "$R"; mkdir -p "$R"
TO=$R KEY=$RUNNER_TEMP/lab.pem bun lab/release.ts 2>&1 | tail -3
ls -la "$R"
at tmux and Claude Code
command -v tmux >/dev/null || brew install tmux 2>&1 | tail -1
command -v claude >/dev/null || npm install -g @anthropic-ai/claude-code 2>&1 | tail -2
command -v tmux claude; claude --version
at install.sh; bash "$R/install.sh" --from "$R" --pubkey "$RUNNER_TEMP/lab.pem"; echo "exit $?"
export PATH=$HOME/.local/bin:$PATH
ls ~/.local/share/stitchmux ~/.local/share/stitchmux/*
at stitchmux install; stitchmux install; echo "exit $?"; sleep 4
at doctor; stitchmux doctor; echo "exit $?"
codesign -dvv ~/Applications/stitchmux.app 2>&1 | grep -E "Identifier|Signature|Authority|Team"
launchctl list | grep stitchmux
at stitchmux install once more; stitchmux install; echo "exit $?"
at a session
mkdir -p ~/code/demo; (cd ~/code/demo && git init -q . 2>/dev/null)
stitchmux new demo ~/code/demo; echo "exit $?"; sleep 12; stitchmux list
at "stitchmux app install with $(xcode-select -p)"; stitchmux app install 2>&1 | tail -4
if ! stitchmux app status --json | grep -q '"installed":true'; then
  sudo xcode-select -s "$(ls -d /Applications/Xcode_26*.app | sort -V | head -1)/Contents/Developer"
  at "stitchmux app install with $(xcode-select -p)"; stitchmux app install 2>&1 | tail -4
fi
sleep 8; stitchmux app status --json; screencapture -x "$OUT/pictures/first.png"
at stitchmux app install while it is open; stitchmux app install 2>&1 | tail -3; sleep 6; stitchmux app status --json; screencapture -x "$OUT/pictures/second.png"
at an app install that cannot replace the app; mv ~/.local/share/stitchmux/native ~/.local/share/stitchmux/native-away
stitchmux app install 2>&1 | tail -2 | cut -c1-300; sleep 6; stitchmux app status --json; mv ~/.local/share/stitchmux/native-away ~/.local/share/stitchmux/native
at doctor; stitchmux doctor | tail -8
ls ~/Library/Logs/DiagnosticReports 2>/dev/null | head
at stitchmux app uninstall; stitchmux app uninstall 2>&1 | tail -2
at stitchmux uninstall; stitchmux uninstall 2>&1 | tail -4; launchctl list | grep stitchmux; tmux ls 2>&1 | head -3
at end
