#!/bin/bash
OUT=$1
sw_vers -productVersion
case "$(sw_vers -productVersion)" in
  15*) export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | head -1)/Contents/Developer";;
esac
only() { # leaves one part in the run
  python3 - "$1" <<'P'
import re,sys
p='macos/StitchMuxDesktop/Checks/Checks.swift'; s=open(p).read()
a=s.index('    try await part("words")'); b=s.index('  private static let patience')
s=s[:a]+'    try await part("logs") { await logs() }\n  }\n\n'+s[b:]
open(p,'w').write(s)
P
}
only logs
echo "== logs, new $(date +%T)"; bun scripts/desktop/app.ts check 2>&1 | grep -v "^::error"
python3 - <<'P'
p='macos/StitchMuxDesktop/Sources/Session/Sheets.swift'; s=open(p).read()
a=s.index('      GeometryReader { room in'); b=s.index('      .background(Color(nsColor: .textBackgroundColor), in: .rect(cornerRadius: 8)).overlay', a)
s=s[:a]+'''      ScrollView([.vertical, .horizontal]) {
        Text(text.isEmpty ? "Nothing" : text).font(.system(size: 11.5, design: .monospaced)).textSelection(.enabled)
          .padding(12).frame(maxWidth: .infinity, alignment: .topLeading)
      }
      .defaultScrollAnchor(.bottomLeading).frame(height: 480)
'''+s[b:]
open(p,'w').write(s)
P
echo "== logs, old $(date +%T)"; bun scripts/desktop/app.ts check 2>&1 | grep -v "^::error"
git checkout -q -- macos; echo "== end $(date +%T)"
