#!/bin/bash
# The macOS tests of the job `darwin-native`, with the tools CI has.
sw_vers -productVersion; X=$(ls -d /Applications/Xcode_26*.app | sort -V | head -1); export DEVELOPER_DIR=$X/Contents/Developer; echo "$X"
bun test test/bundle-selfcontained.test.ts test/desktop-app.test.ts test/macos-bundle-signature.test.ts test/tmux-empty-server.test.ts test/log.test.ts --timeout 20000 2>&1 | tail -40
