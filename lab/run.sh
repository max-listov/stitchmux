#!/bin/bash
# The way of a person: the bundle of this tree, `stitchmux install`, `stitchmux app install`.
OUT=$1; mkdir -p "$OUT/pictures"
sw_vers -productVersion
D=$HOME/.local/share/stitchmux/app; rm -rf "$D"; mkdir -p "$D" ~/.local/bin
TO="$D/stitchmux.js" bun -e 'const { buildBundle } = await import(process.cwd() + "/scripts/bundle.ts"); process.exit((await buildBundle(process.env.TO)) ? 0 : 1)' 2>&1 | tail -3
ls -la "$D"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v bun)" "$D/stitchmux.js" > ~/.local/bin/stitchmux; chmod +x ~/.local/bin/stitchmux
export PATH=$HOME/.local/bin:$PATH
stitchmux --version
command -v tmux >/dev/null || brew install tmux 2>&1 | tail -1
echo "== install $(date +%T)"; stitchmux install labmac 2>&1 | tail -25
echo "== doctor"; stitchmux doctor 2>&1 | tail -12
echo "== app with the tools chosen on this Mac: $(xcode-select -p) $(date +%T)"; stitchmux app install 2>&1 | tail -6
if ! stitchmux app status --json | grep -q '"installed":true'; then
  sudo xcode-select -s "$(ls -d /Applications/Xcode_26*.app | sort -V | head -1)/Contents/Developer"
  echo "== app with $(xcode-select -p) $(date +%T)"; stitchmux app install 2>&1 | tail -6
fi
sleep 6; stitchmux app status --json; screencapture -x "$OUT/pictures/first.png"
mkdir -p ~/code/demo; cd ~/code/demo && git init -q . ; cd - >/dev/null
stitchmux new demo ~/code/demo 2>&1 | tail -3
sleep 8; stitchmux list | head; screencapture -x "$OUT/pictures/second.png"
ps -axo pid,ppid,pcpu,rss,etime,command | grep -iE "StitchMux|stitchmux" | grep -v grep | cut -c1-180
log show --last 5m --predicate 'process == "StitchMux Desktop" OR process == "StitchMuxDesktop"' --style compact 2>/dev/null | grep -iE "error|fault" | head -10
ls ~/Library/Logs/DiagnosticReports 2>/dev/null | head
echo "== again $(date +%T)"; stitchmux app install 2>&1 | tail -3; sleep 5; stitchmux app status --json
echo "== uninstall $(date +%T)"; stitchmux app uninstall 2>&1 | tail -3; stitchmux app status --json
echo "== end $(date +%T)"
