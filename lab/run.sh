#!/bin/bash
OUT=$1
sw_vers -productVersion
if ! xcrun swiftc --version 2>/dev/null | grep -qE 'Swift version (6\.[2-9]|[7-9])'; then
  export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | tail -1)/Contents/Developer"
fi
xcrun swiftc --version | head -1
echo "== check $(date +%T)"; bun scripts/desktop/app.ts check 2>&1 | grep -v "^::error"
echo "== control $(date +%T)"
# a press on the model it has asks for it again: the check must say so
sed -i '' 's/if inTerminal { if !current { set/if inTerminal { if true { set/' macos/StitchMuxDesktop/Sources/Conversation/ModelMenu.swift; git diff --stat
bun scripts/desktop/app.ts check 2>&1 | grep -E "FAIL|checks"
git checkout -q -- macos
echo "== pictures $(date +%T)"
sed -i '' 's/1420 : 1900/1000 : 1000/' macos/StitchMuxDesktop/Snapshots/Snapshot.swift
bun scripts/desktop/app.ts snapshot "$OUT/pictures" 2>&1 | grep -v "^::error" | tail -12
git checkout -q -- macos; echo "== end $(date +%T)"; ls "$OUT/pictures" | wc -l
