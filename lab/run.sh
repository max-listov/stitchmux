#!/bin/bash
OUT=$1
sw_vers -productVersion
if ! xcrun swiftc --version 2>/dev/null | grep -qE 'Swift version (6\.[2-9]|[7-9])'; then
  export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | tail -1)/Contents/Developer"
fi
case "$(sw_vers -productVersion)" in 26*) echo "only for macOS 15"; exit 0;; esac
echo "== pictures $(date +%T)"
bun scripts/desktop/app.ts snapshot "$OUT/pictures" 2>&1 | grep -v "^::error" | tail -12
echo "== end $(date +%T)"; ls "$OUT/pictures" | wc -l
