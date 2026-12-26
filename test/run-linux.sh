#!/bin/bash
# Private Xvfb (+ window manager if WM=path/to/openbox) so the live proof never touches a real desktop.
set -eu
cd "$(dirname "$0")"
export DISPLAY=:77
Xvfb :77 -screen 0 1280x900x24 >/dev/null 2>&1 & x=$!
trap 'kill $x ${w:-} 2>/dev/null' EXIT
sleep 1
if [ -x "${WM:-}" ]; then r=$(dirname "$WM")/..; LD_LIBRARY_PATH="$r/lib/x86_64-linux-gnu" XDG_CONFIG_DIRS="$r/../etc/xdg" XDG_DATA_DIRS="$r/share:/usr/share" "$WM" >wm.log 2>&1 & w=$!; sleep 1; fi
node verify-live.mjs
