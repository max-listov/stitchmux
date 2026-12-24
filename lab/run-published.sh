#!/bin/bash
# The README of the published release, word for word, on a clean machine.
at() { echo "== $* · $(date +%T)"; }
quiet() { grep -vE '^[ #=]*$|[0-9]%$' | tr -d '\r'; }
OUT=$RUNNER_TEMP/pictures; mkdir -p "$OUT"
MAC=; [ "$(uname)" = Darwin ] && MAC=1
at "the machine"; uname -srm; [ $MAC ] && sw_vers -productVersion; id -un
[ $MAC ] && { export SHELL=/bin/zsh; sudo xcode-select -s /Library/Developer/CommandLineTools; xcrun swiftc --version 2>&1 | head -1; }
for t in bun tmux claude stitchwire stitchmux; do printf '%s: ' $t; command -v $t || echo none; done
if [ $MAC ]; then brew install -q tmux > /dev/null 2>&1; else sudo apt-get update -q > /dev/null 2>&1; sudo apt-get install -y -q tmux > /dev/null 2>&1; fi
npm i -g @anthropic-ai/claude-code 2>&1 | tail -1
at "the README on main, its install commands"
curl -fsSL https://raw.githubusercontent.com/max-listov/stitchmux/main/README.md > "$RUNNER_TEMP/README.md"
awk '/^## Install/{p=1} p&&/^```bash/{c=1;next} c&&/^```/{exit} c' "$RUNNER_TEMP/README.md" > "$RUNNER_TEMP/two.sh"; cat "$RUNNER_TEMP/two.sh"
at "they run"; bash -e "$RUNNER_TEMP/two.sh" 2>&1 | quiet | tee "$RUNNER_TEMP/said"; echo "exit ${PIPESTATUS[0]}"
line=$(grep -A1 "does not find stitchmux" "$RUNNER_TEMP/said" | tail -1 | sed 's/^ *//'); echo "the line for PATH: ${line:-none}"
[ -n "$line" ] && eval "$line"; command -v stitchmux || { echo "stitchmux is not found"; exit 1; }
at "doctor"; stitchmux doctor | tail -8
at "a session"; mkdir -p ~/code/demo; (cd ~/code/demo && git init -q .); stitchmux new demo ~/code/demo --timeout 15 2>&1 | grep -v '^{' | cut -c1-180; stitchmux list
at "the same again"; stitchmux update --check; stitchmux install 2>&1 | cut -c1-200; bash -c "$(head -1 "$RUNNER_TEMP/two.sh")" 2>&1 | quiet
stitchmux list; stitchmux status --brief --json
at "the release as files, into another home"
mkdir -p "$RUNNER_TEMP/files" "$RUNNER_TEMP/home"; gh release download --repo max-listov/stitchmux -D "$RUNNER_TEMP/files"; ls "$RUNNER_TEMP/files" | tr '\n' ' '; echo
[ -e "$RUNNER_TEMP/files/release.json" ] && echo "THERE IS A release.json" || echo "no release.json"
env -i HOME="$RUNNER_TEMP/home" PATH="$HOME/.bun/bin:/usr/bin:/bin:/usr/sbin" bash "$RUNNER_TEMP/files/install.sh" --from "$RUNNER_TEMP/files" --json 2>&1 | tail -2
sum() { if [ $MAC ]; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -c1-64; }
a=$(sum ~/.local/share/stitchmux/app/stitchmux.js); b=$(sum "$RUNNER_TEMP/home/.local/share/stitchmux/app/stitchmux.js"); [ "$a" = "$b" ] && echo "the same bundle $a" || echo "DIFFERENT: $a $b"
if [ $MAC ]; then
  at "the app"; stitchmux app install 2>&1 | tail -6 | cut -c1-200; echo "exit ${PIPESTATUS[0]}"; sleep 10; stitchmux app status --json; screencapture -x "$OUT/app.png"; ls -l "$OUT" | tail -1
fi
at "what the log says"; grep -E '"level":"(warn|error)"' ~/.local/state/stitchmux/stitchmux.log | cut -c1-260 | tail -12
at end
