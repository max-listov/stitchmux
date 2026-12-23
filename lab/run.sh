#!/bin/bash
OUT=$1
sw_vers -productVersion
case "$(sw_vers -productVersion)" in
  15*) export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | head -1)/Contents/Developer";;
esac
echo "== pictures $(date +%T)"
bun scripts/desktop/app.ts snapshot "$OUT/pictures" 2>&1 | grep -v "^::error" | tail -30
git checkout -q -- macos; echo "== end $(date +%T)"; ls "$OUT/pictures" | wc -l
