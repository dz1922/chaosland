#!/usr/bin/env bash
# Usage: MODE=<chat|chat-broken|sandbox|secrets|tray|idle|coldstart> ./run.sh [extra electron args]
# Needs DISPLAY with an X server (see xvfb.sh). Never passes --no-sandbox.
cd "$(dirname "$0")"
export SPIKE_T0=$(date +%s%3N)
exec ./node_modules/.bin/electron . "$@"
