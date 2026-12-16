#!/usr/bin/env bash
# Run inside dbus-run-session with DISPLAY set. Uses the packaged binary from electron-builder --dir.
# coldstart: launch -> renderer first-paint (PerformanceObserver 'first-paint', epoch ms), 5 page-cache-cold + 5 warm, alternating.
# rss: idle app, window shown at 30 s, then closed to tray at 60 s; sums VmRSS and Pss over the whole process tree.
cd "$(dirname "$0")"
BIN=$PWD/dist/linux-unpacked/chaosland-shell-spike
export SPIKE_EVIDENCE=$PWD/evidence
E=evidence
if [ "$1" = coldstart ]; then
  rm -f $E/coldstart.jsonl $E/coldstart.runs.txt
  for i in 1 2 3 4 5; do
    for kind in diskcold warm; do
      [ $kind = diskcold ] && { sync; echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null; }
      sleep 1
      T0=$(date +%s%3N); SPIKE_T0=$T0 MODE=coldstart $BIN >/dev/null 2>&1; T1=$(date +%s%3N)
      fp=$(tail -1 $E/coldstart.jsonl | node -pe 'JSON.parse(require("fs").readFileSync(0)).firstPaintMs')
      echo "$kind run=$i firstPaintMs=$fp processWallMs=$((T1-T0))" | tee -a $E/coldstart.runs.txt
    done
  done
fi
if [ "$1" = rss ]; then
  node fake-tray-host.mjs & H=$!
  sleep 1
  MODE=tray SPIKE_CLOSE_AFTER_MS=45000 $BIN >/dev/null 2>&1 & A=$!
  tree() { local p=$1; echo $p; for c in $(cat /proc/$p/task/*/children 2>/dev/null); do tree $c; done; }
  sample() {
    local label=$1 rss=0 pss=0
    echo "== $label" >> $E/rss.txt
    for p in $(tree $A); do
      r=$(awk '/VmRSS/{print $2}' /proc/$p/status); s=$(awk '/^Pss:/{print $2}' /proc/$p/smaps_rollup)
      sc=$(awk '/^Seccomp:/{print $2}' /proc/$p/status); typ=$(tr '\0' ' ' < /proc/$p/cmdline | grep -o -- '--type=[a-z-]*' || echo '--type=browser(main)')
      echo "pid=$p $typ rssKB=$r pssKB=$s seccomp=$sc" >> $E/rss.txt
      rss=$((rss+r)); pss=$((pss+s))
    done
    echo "TOTAL $label rssMB=$((rss/1024)) pssMB=$((pss/1024))" | tee -a $E/rss.txt
  }
  rm -f $E/rss.txt
  sleep 30; sample "window-open-idle-30s"
  sleep 45; sample "closed-to-tray-idle-75s"
  kill $A; sleep 2; kill $H
fi
