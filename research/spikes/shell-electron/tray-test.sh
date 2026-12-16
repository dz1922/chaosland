#!/usr/bin/env bash
# Run inside dbus-run-session with DISPLAY set. Closes the window, lets the 60 s job tick while hidden,
# then clicks the tray icon through StatusNotifierItem.Activate (what a desktop panel does).
cd "$(dirname "$0")"
E=evidence; rm -f $E/job.log $E/tray.jsonl $E/tray-host.jsonl $E/tray-test.out
say() { echo "$(date -u +%H:%M:%S) $*" | tee -a $E/tray-test.out; }
node fake-tray-host.mjs & H=$!
sleep 1
MODE=tray ./run.sh >/dev/null 2>&1 & A=$!
sleep 5; import -window root $E/tray.1-open.png; say "app pid $A alive=$(kill -0 $A && echo y)"
sleep 7; import -window root $E/tray.2-closed.png
say "after close: app alive=$(kill -0 $A && echo y); electron procs=$(pgrep -c -f shell-electron/node_modules/electron/dist/electron)"
say "registered tray items: $(grep -c registered $E/tray-host.jsonl)"
for i in $(seq 1 50); do
  n=$(grep -c 'windowVisible=false' $E/job.log 2>/dev/null); [ "${n:-0}" -ge 3 ] && break; sleep 5
done
say "hidden ticks: $(grep -c 'windowVisible=false' $E/job.log); app alive=$(kill -0 $A && echo y)"
node fake-tray-host.mjs activate | tee -a $E/tray-test.out
sleep 3; import -window root $E/tray.3-restored.png
for i in $(seq 1 14); do grep -q 'windowVisible=true' $E/job.log && break; sleep 5; done
say "job.log:"; cat $E/job.log | tee -a $E/tray-test.out
say "tray.jsonl:"; cat $E/tray.jsonl | tee -a $E/tray-test.out
kill $A; sleep 2; kill $H
