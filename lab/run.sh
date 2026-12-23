#!/bin/bash
OUT=$1
sw_vers -productVersion
case "$(sw_vers -productVersion)" in
  15*) export DEVELOPER_DIR="$(ls -d /Applications/Xcode_26*.app | sort -V | head -1)/Contents/Developer";;
esac
xcrun swiftc --version | head -1
echo "== check $(date +%T)"; bun scripts/desktop/app.ts check 2>&1 | grep -v "^::error" | head -40
echo "== pictures $(date +%T)"
sed -i '' 's/1420 : 1900/1000 : 1000/' macos/StitchMuxDesktop/Snapshots/Snapshot.swift
bun scripts/desktop/app.ts snapshot "$OUT/pictures" 2>&1 | grep -v "^::error" | tail -12
git checkout -q -- macos; echo "== end $(date +%T)"; ls "$OUT/pictures" | wc -l
case "$(sw_vers -productVersion)" in 15*) ;; *) exit 0;; esac
python3 - <<'P'
p='macos/StitchMuxDesktop/Checks/Checks.swift'; s=open(p).read()
a=s.index('    try await part("words")'); b=s.index('  private static let patience')
s=s[:a]+'    try await part("logs") { await logs() }\n  }\n\n'+s[b:]
open(p,'w').write(s)
p='macos/StitchMuxDesktop/Sources/Session/Sheets.swift'; s=open(p).read()
a=s.index('      PlainText(text: text.isEmpty'); b=s.index('        .background(Color(nsColor: .textBackgroundColor), in: .rect(cornerRadius: 8)).overlay', a)
s=s[:a]+'''      ScrollView([.vertical, .horizontal]) {
        Text(text.isEmpty ? "Nothing" : text).font(.system(size: 11.5, design: .monospaced)).textSelection(.enabled)
          .padding(12).frame(maxWidth: .infinity, alignment: .topLeading)
      }
      .defaultScrollAnchor(.bottomLeading).frame(height: 480)
'''+s[b:]
open(p,'w').write(s)
P
echo "== logs, old code $(date +%T)"; bun scripts/desktop/app.ts check 2>&1 | grep -E "FAIL|passed|failed"
git checkout -q -- macos
