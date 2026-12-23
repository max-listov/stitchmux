#!/bin/bash
OUT=$1
sw_vers -productVersion
if ! xcrun swiftc --version 2>/dev/null | grep -qE 'Swift version (6\.[2-9]|[7-9])'; then
  export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | tail -1)/Contents/Developer"
fi
xcrun swiftc lab/modes.swift -o /tmp/modes && /tmp/modes
screencapture -x "$OUT/screen.png"; ls -la "$OUT"
