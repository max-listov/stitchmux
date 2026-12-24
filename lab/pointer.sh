#!/bin/bash
cd "$(dirname "$0")"; T=$RUNNER_TEMP; sw_vers -productVersion
xcrun swiftc pointer.swift -o $T/pointer || exit 1
xcrun clang -w -fobjc-arc -framework AppKit host-old.m -o $T/old && xcrun clang -w -fobjc-arc -framework AppKit ../scripts/hidden-screen/host.m -o $T/new || exit 1
for v in old new; do
  echo "== $v"; mkfifo $T/in-$v; $T/$v 1200 1000 < $T/in-$v > $T/out-$v 2> $T/err-$v & exec 3> $T/in-$v
  for i in $(seq 1 60); do n=$(grep -E '^[1-9]' $T/out-$v | head -1); [ -n "$n" ] && break; sleep 0.5; done
  cat $T/out-$v $T/err-$v; [ -n "$n" ] && $T/pointer $n
  exec 3>&-; sleep 3
done
