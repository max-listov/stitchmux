#!/bin/bash
# Who makes the probe of open descriptors answer `unknown` beside the other tests.
sudo apt-get update -q > /dev/null 2>&1; sudo apt-get install -y -q tmux bubblewrap > /dev/null 2>&1
sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
for f in antigravity-delegation sandbox-probe-single-flight process-sandbox opencode-sandbox-home-isolation opencode-observer-sandbox codex-owned-sandbox app-grant-session-environment attachments-runtime-limits; do
  echo "== beside $f"; bun lab/who.ts 14 & w=$!
  (for n in 1 2 3; do bun test --timeout 20000 test/$f.test.ts > /tmp/$f.log 2>&1; echo "  $f: exit $?"; done) & t=$!
  wait $w; wait $t
done
beside() { # <file that suffers> <file that disturbs>
  ( while [ ! -e /tmp/stop ]; do bun test --timeout 20000 test/$2.test.ts > /dev/null 2>&1; done ) & l=$!
  local red=0; for n in $(seq 1 12); do bun test --timeout 20000 test/$1.test.ts > /tmp/one.log 2>&1 || { red=$((red+1)); grep -E "^\(fail\)|Received" /tmp/one.log | head -2 | cut -c1-140; }; done
  touch /tmp/stop; wait $l; rm -f /tmp/stop; echo "== $1 beside $2: $red of 12 red"
}
for d in antigravity-delegation sandbox-probe-single-flight; do for s in antigravity-adopt-edge-cases antigravity-adopt-fds antigravity-adopt-core antigravity-adopt-takeover; do beside $s $d; done; done
