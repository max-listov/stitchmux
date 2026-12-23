#!/bin/bash
OUT=$1
sw_vers -productVersion
case "$(sw_vers -productVersion)" in
  15*) export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | head -1)/Contents/Developer";;
esac
xcrun swiftc --version | head -1
echo "== check $(date +%T)"; bun scripts/desktop/app.ts check 2>&1 | grep -v "^::error"
echo "== pictures $(date +%T)"
sed -i '' 's/1420 : 1900/1000 : 1000/' macos/StitchMuxDesktop/Snapshots/Snapshot.swift
bun scripts/desktop/app.ts snapshot "$OUT/pictures" 2>&1 | grep -v "^::error" | tail -12
git checkout -q -- macos; echo "== end $(date +%T)"; ls "$OUT/pictures" | wc -l
