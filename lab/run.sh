#!/bin/bash
export LAB_OUT=$1
sw_vers -productVersion
if ! xcrun swiftc --version 2>/dev/null | grep -qE 'Swift version (6\.[2-9]|[7-9])'; then
  export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | tail -1)/Contents/Developer"
fi
perl -0pi -e 's/(private static func run\(\) async throws \{\n)/$1    if getpid() != 0 { try await probe(); return }\n/' macos/StitchMuxDesktop/Checks/Checks.swift
echo "== probe $(date +%T)"; bun scripts/desktop/app.ts check 2>&1 | grep -v "^::error"
echo "== end $(date +%T)"
