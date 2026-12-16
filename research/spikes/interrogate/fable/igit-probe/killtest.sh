#!/usr/bin/env bash
# kill -9 the saving process at a random moment, N times; after each kill check the repo with real git.
N=${1:-150}; rm -rf notes2 kill.log; node save.mjs notes2 3 || exit 1
bad=0; first=""
for i in $(seq 1 $N); do
  node save.mjs notes2 100000 & pid=$!
  sleep 0.$(printf '%03d' $((150 + RANDOM % 600)))
  kill -9 $pid 2>/dev/null; wait $pid 2>/dev/null
  out=$(git -C notes2 fsck --full 2>&1; git -C notes2 status --porcelain 2>&1 >/dev/null; git -C notes2 log --oneline -1 2>&1 >/dev/null)
  if echo "$out" | grep -qiE 'error|fatal|corrupt|missing|invalid|bad '; then
    bad=$((bad+1)); echo "kill #$i: $(echo "$out" | grep -iE 'error|fatal|corrupt|missing|invalid|bad ' | head -3 | tr '\n' ' ')" >> kill.log
    [ -z "$first" ] && first=$i && cp -r notes2 notes2-broken-$i
    rm -rf notes2; node save.mjs notes2 3      # start over with a clean repo
  fi
done
echo "kills=$N  repos left broken=$bad  first at kill #${first:-none}"
