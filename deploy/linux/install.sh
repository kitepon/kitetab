#!/bin/sh
# Install the relay as a systemd --user service. Run as the desktop user from a cloned repo.
set -eu
dir=$(cd "$(dirname "$0")/../.." && pwd)
node=$(command -v node) || { echo "node not found on PATH" >&2; exit 1; }
nl='
'
case "$dir$node" in *[\"\\\|\&%]*|*"$nl"*) echo "unsupported character in path: $dir or $node" >&2; exit 1 ;; esac
unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$unit"
sed -e "s|__NODE__|$node|g" -e "s|__DIR__|$dir|g" "$dir/deploy/linux/kitetab.service" > "$unit/kitetab.service"
systemctl --user daemon-reload
systemctl --user enable kitetab
systemctl --user restart kitetab
