#!/bin/bash
cd "$(dirname "$0")"; T=$RUNNER_TEMP; sw_vers -productVersion
xcrun swiftc pointer.swift -o $T/pointer || exit 1
# The only screen of this machine is virtual too, and macOS changes it when another comes. A person's does not
# change, so that one guard is left out here, in both versions alike.
for v in old new; do
  f=host-old.m; [ $v = new ] && f=../scripts/hidden-screen/host.m
  grep -v 'The hidden screen moved another one' $f | sed 's/^    for (int index = 0; index < known; index++)$//' > $T/$v.m
  xcrun clang -w -fobjc-arc -framework AppKit $T/$v.m -o $T/$v || exit 1
done
bad=0
for v in old new; do
  echo "== $v"; mkfifo $T/in-$v; $T/$v 1200 1000 < $T/in-$v > $T/out-$v 2> $T/err-$v & exec 3> $T/in-$v
  for i in $(seq 1 60); do n=$(grep -E '^[1-9]' $T/out-$v | head -1); [ -n "$n" ] && break; sleep 0.5; done
  cat $T/out-$v $T/err-$v; if [ -n "$n" ]; then $T/pointer $n | tee $T/said-$v; else bad=1; fi
  exec 3>&-; sleep 3
done
# The old one has to lose the pointer and the new one to bring it back every time, or this proves nothing.
grep -q 'stayed on the hidden screen 20 of 20' $T/said-old && grep -q 'stayed on the hidden screen 0 of 20' $T/said-new && [ $bad = 0 ]
