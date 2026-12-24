#!/bin/bash
# The probe of open descriptors beside tests that start sandboxed programs: as it was, and with the second look.
sudo apt-get update -q > /dev/null 2>&1; sudo apt-get install -y -q tmux bubblewrap > /dev/null 2>&1
sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
cp src/external/writableFds.ts /tmp/after.ts
beside() { # <file that suffers> <rounds>
  rm -f /tmp/stop; local loops=()
  for n in 1 2 3; do ( while [ ! -e /tmp/stop ]; do bun test --timeout 20000 test/antigravity-delegation.test.ts test/sandbox-probe-single-flight.test.ts > /dev/null 2>&1; done ) & loops+=($!); done
  local red=0; for n in $(seq 1 $2); do bun test --timeout 20000 test/$1.test.ts > /tmp/one.log 2>&1 || { red=$((red+1)); grep -E "^\(fail\)|Received|Expected" /tmp/one.log | head -3 | cut -c1-140; }; done
  touch /tmp/stop; wait "${loops[@]}"; echo "== $which: $1: $red of $2 red"
}
which=before; cp lab/writableFds.before.ts src/external/writableFds.ts; beside antigravity-adopt-edge-cases 40; beside antigravity-adopt-fds 15
which=after; cp /tmp/after.ts src/external/writableFds.ts; beside antigravity-adopt-edge-cases 40; beside antigravity-adopt-fds 15; beside antigravity-adopt-core 8; beside antigravity-adopt-takeover 8
