#!/bin/sh
# Install the relay as a systemd --user service. Run as the desktop user from a cloned repo.
# KITETAB_CHROME_DIR overrides the Chrome user data directory, KITETAB_PORT the port (default 9223).
set -eu
port=${KITETAB_PORT:-9223}
case $port in *[!0123456789]*|??????*) echo "bad KITETAB_PORT: $port" >&2; exit 1 ;; esac
[ "$port" -le 65535 ] || { echo "bad KITETAB_PORT: $port" >&2; exit 1; }
dir=$(cd "$(dirname "$0")/../.." && pwd)
node=$(command -v node) || { echo "node not found on PATH" >&2; exit 1; }
chrome=${KITETAB_CHROME_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/google-chrome}
nl='
'
case "$dir$node$chrome" in *[\"\\\|\&%]*|*"$nl"*) echo "unsupported character in path: $dir, $node or $chrome" >&2; exit 1 ;; esac
unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$unit"
sed -e "s|__NODE__|$node|g" -e "s|__DIR__|$dir|g" -e "s|__CHROME__|$chrome|g" -e "s|__PORT__|$port|g" "$dir/deploy/linux/kitetab.service" > "$unit/kitetab.service"
systemctl --user daemon-reload
systemctl --user enable kitetab
systemctl --user restart kitetab
echo "installed (Chrome data: $chrome; port: $port)"
echo "status: systemctl --user status kitetab; log: journalctl --user -u kitetab"
