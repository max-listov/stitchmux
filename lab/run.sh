#!/bin/bash
OUT=$1
sw_vers; xcrun swiftc --version 2>&1 | head -2; ls -d /Applications/Xcode*.app; system_profiler SPDisplaysDataType 2>/dev/null | head -30; pmset -g assertions | head -12
echo "== check $(date +%T)"; bun scripts/desktop/app.ts check
echo "== snapshot $(date +%T)"; bun scripts/desktop/app.ts snapshot "$OUT/pictures"
echo "== end $(date +%T)"
