#!/bin/bash
OUT=$1
sw_vers -productVersion
if ! xcrun swiftc --version 2>/dev/null | grep -qE 'Swift version (6\.[2-9]|[7-9])'; then
  export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | tail -1)/Contents/Developer"
fi
mkdir -p "$OUT/shots"
( n=100; while :; do sleep 1; pgrep -qf 'Checks/Checks' || continue; n=$((n+1)); screencapture -x -t jpg "$OUT/shots/$n.jpg"; done ) & W=$!
echo "== check $(date +%T)"; bun scripts/desktop/app.ts check
echo "== end $(date +%T)"; kill $W; ls "$OUT/shots" | wc -l; du -sh "$OUT"
