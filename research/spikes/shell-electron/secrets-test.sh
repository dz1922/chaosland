#!/usr/bin/env bash
# Run inside dbus-run-session. $1 = tag. With "keyring", start and unlock gnome-keyring first.
cd "$(dirname "$0")"
if [ "$1" = keyring ]; then
  echo -n spike-pw | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1
  export XDG_CURRENT_DESKTOP=GNOME
fi
[ "$1" = basic ] && EXTRA=--password-store=basic
SPIKE_TAG=$1 MODE=secrets ./run.sh $EXTRA 2>&1 | grep '^{'
if [ "$1" = keyring ]; then
  echo "--- libsecret items:"; secret-tool search --all application chaosland-shell-spike 2>&1 | head -12
  echo "--- all items with xdg:schema:"; secret-tool search --all xdg:schema chrome_libsecret_os_crypt_password_v2 2>&1 | head -12
fi
