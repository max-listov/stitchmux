#!/bin/bash
OUT=$1
sw_vers -productVersion
export DEVELOPER_DIR=/Applications/Xcode_26.0.1.app/Contents/Developer
xcrun swiftc --version | head -1; xcrun --show-sdk-version
echo "== check with the oldest tools $(date +%T)"; bun scripts/desktop/app.ts check
echo "== control $(date +%T)"
# a press on the model it has asks for it again: the check must say so
sed -i '' 's/if inTerminal { if !current { set/if inTerminal { if true { set/' macos/StitchMuxDesktop/Sources/Conversation/ModelMenu.swift; git diff --stat
export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | tail -1)/Contents/Developer"
bun scripts/desktop/app.ts check 2>&1 | grep -E "FAIL|checks"
git checkout -q -- macos; echo "== end $(date +%T)"
