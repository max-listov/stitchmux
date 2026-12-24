#!/bin/bash
# Runs `lab/run.sh` of every new commit of the work branch and pushes what it wrote to a branch of its own.
serve() {
  local last="" sha out="$RUNNER_TEMP/out" index="$RUNNER_TEMP/index" end=$((SECONDS + 9600)) tree commit
  git config user.name lab; git config user.email lab@users.noreply.github.com
  while [ $SECONDS -lt $end ]; do
    git fetch -q --depth 1 origin release-candidate/lab-work 2>/dev/null || { sleep 5; continue; }
    sha=$(git rev-parse FETCH_HEAD)
    if [ "$sha" = "$last" ]; then sleep 4; continue; fi
    last=$sha
    git checkout -q -f --detach "$sha" || continue
    [ -e lab/stop ] && return 0
    rm -rf "$out"; mkdir -p "$out"
    perl -e 'alarm shift; exec @ARGV' "$(cat lab/seconds 2>/dev/null || echo 900)" bash lab/run.sh "$out" > "$out/log.txt" 2>&1
    echo "exit $?" >> "$out/log.txt"
    tail -40 "$out/log.txt"
    rm -f "$index"
    tree=$(export GIT_INDEX_FILE="$index"; git --work-tree="$out" add -A -f . && git write-tree)
    commit=$(git commit-tree "$tree" -m "lab $sha")
    git push -q origin "$commit:refs/heads/release-candidate/lab-out-${sha:0:12}$LAB"
  done
}
serve
exit 0
