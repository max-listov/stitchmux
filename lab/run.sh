#!/bin/bash
OUT=$1
sw_vers
if ! xcrun swiftc --version 2>/dev/null | grep -qE 'Swift version (6\.[2-9]|[7-9])'; then
  export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | tail -1)/Contents/Developer"
fi
echo "$DEVELOPER_DIR"; xcrun swiftc --version 2>&1 | head -2; ls -d /Applications/Xcode*.app; system_profiler SPDisplaysDataType 2>/dev/null | head -30; pmset -g assertions | head -12
echo "== check $(date +%T)"; bun scripts/desktop/app.ts check
echo "== snapshot $(date +%T)"; env -u CI bun scripts/desktop/app.ts snapshot "$OUT/pictures"
echo "== end $(date +%T)"
