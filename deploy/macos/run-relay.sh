#!/bin/sh
# Forced command of the loopback key: run-relay.sh NODE [CHROME_DIR [PORT]]. Under "restrict" the only disconnect signal is stdin EOF,
# and sshd keeps the session until every holder of stdout/stderr is gone.
set -u
node=$1
chrome=${2:-${KITETAB_CHROME_DIR:-$HOME/Library/Application Support/Google/Chrome}}
port=${3:-${KITETAB_PORT:-}}
dir=$(cd "$(dirname "$0")/../.." && pwd)
exec 3<&0
set -- --user-data-dir "$chrome"
[ -n "$port" ] && set -- "$@" --port "$port"
"$node" "$dir/relay.mjs" "$@" </dev/null 3<&- &
relay=$!
( cat <&3; kill "$relay" ) >/dev/null 2>&1 &
watcher=$!
exec 3<&-
trap 'kill "$relay" "$watcher" 2>/dev/null' INT TERM HUP
wait "$relay"
rc=$?
kill "$watcher" 2>/dev/null
exit "$rc"
