#!/bin/bash
# The way of a person on a clean Mac that has the Command Line Tools and no Xcode, in a terminal.
at() { echo "== $* · $(date +%T)"; }
tty() { script -q /dev/null "$@" < /dev/null | tr -d '\r'; }
quiet() { grep -vE '^[ #=]*$|[0-9]%$'; }
OUT=$RUNNER_TEMP/pictures; mkdir -p "$OUT"; export SHELL=/bin/zsh
at the machine; sw_vers -productVersion; xcode-select -p; sudo xcode-select -s /Library/Developer/CommandLineTools; xcrun swiftc --version 2>&1 | head -1; ls /Library/Developer/CommandLineTools/SDKs | tr '\n' ' '; echo
brew install -q tmux > /dev/null 2>&1; npm i -g @anthropic-ai/claude-code 2>&1 | tail -1
R=$RUNNER_TEMP/release; mkdir -p "$R"; TO=$R KEY=$RUNNER_TEMP/lab.pem bun lab/release.ts 2>&1 | tail -1
at install.sh; tty bash "$R/install.sh" --from "$R" --pubkey "$RUNNER_TEMP/lab.pem" | quiet
at the second command; tty ~/.local/bin/stitchmux install | tee "$RUNNER_TEMP/said"; sleep 4
line=$(grep -A1 "does not find stitchmux" "$RUNNER_TEMP/said" | tail -1 | sed 's/^ *//'); echo "the line: ${line:-none}"
[ -n "$line" ] && zsh -ic "$line; command -v stitchmux"; echo "a new terminal finds: $(zsh -ic 'command -v stitchmux' 2>/dev/null)"
export PATH=$HOME/.local/bin:$PATH
at doctor; stitchmux doctor | tail -5
at a session; mkdir -p ~/code/demo; (cd ~/code/demo && git init -q .); stitchmux new demo ~/code/demo --timeout 15 2>&1 | grep -v '^{' | cut -c1-180; stitchmux list
at the app; tty stitchmux app install | tail -6 | cut -c1-300; sleep 8; stitchmux app status --json; screencapture -x "$OUT/first.png"
at the question answered in the terminal; tmux send-keys -t demo Enter; sleep 6; stitchmux list; screencapture -x "$OUT/second.png"
at what the log says; grep -E '"level":"(warn|error)"' ~/.local/state/stitchmux/stitchmux.log | cut -c1-260 | tail -8
at the app again; tty stitchmux app install | tail -2; sleep 5; stitchmux app status --json; tty stitchmux app uninstall | tail -1
at uninstall; stitchmux stop demo; tty stitchmux uninstall | tail -2; sleep 3; launchctl list | grep stitchmux
at every check of the app; bun scripts/desktop/app.ts check; echo "exit $?"
at end
