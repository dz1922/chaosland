cd ~/chaosland-spikes/shell-electron
E=/tmp/claude-1002/-home-dachao-chaosland/128d7f59-928a-487d-9de9-d71b08a3d603/scratchpad
export SPIKE_EVIDENCE=$E/ev3
MODE=tray SPIKE_CLOSE_AFTER_MS=5000 ./node_modules/electron/dist/electron . >/dev/null 2>&1 & A=$!
sleep 4; echo "-- before close"; xwininfo -root -children | grep -i chaosland; for w in $(xwininfo -root -children | grep -i 'chaosland' | awk '{print $1}'); do xwininfo -id $w | grep 'Map State'; done
import -window root $E/before.png
sleep 4; echo "-- after close"; for w in $(xwininfo -root -children | grep -i 'chaosland' | awk '{print $1}'); do xwininfo -id $w | grep 'Map State'; done
import -window root $E/after.png
kill $A
